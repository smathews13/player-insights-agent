/**
 * The reference corpus: one document per declared table, split when wide.
 *
 * Built as the app's own service principal from Unity Catalog descriptions of
 * the tables the served model declares, and nothing else: never a live catalog
 * listing, never row values. Because one corpus serves every reader, whether a
 * particular reader may see a document is decided at question time, as that
 * reader (see ask-context.ts), not here.
 *
 * A refresh embeds only documents whose text changed, so a steady deployment
 * costs one Unity Catalog read per table and no embedding calls.
 */
import { createHash } from 'node:crypto';
import { appTable } from '../../shared/app-schema';
import type { LakebaseReader } from './lakebase-store';
import type { MemoryRequest } from './managed-memory';
import {
  BM25_INDEX,
  EMBEDDING_DIMENSIONS,
  REFERENCE_DOCUMENTS,
  bm25RebuildStatements,
  quoteIdent,
  vectorLiteral,
  type SearchSetup,
} from './reference-search';

type Db = LakebaseReader['lakebase'];

export const EMBEDDING_ENDPOINT_ENV = 'PLAYER_INSIGHTS_EMBEDDING_ENDPOINT';
export const DEFAULT_EMBEDDING_ENDPOINT = 'databricks-gte-large-en';
export const COLUMNS_PER_DOCUMENT = 60;
const MAX_COMMENT_CHARS = 400;
const EMBED_BATCH = 16;
const TABLE_NAME = /^[^.\s]+\.[^.\s]+\.[^.\s]+$/;

export interface ReferenceDocument {
  docId: string;
  asset: string;
  title: string;
  body: string;
  sourceHash: string;
}

export function embeddingEndpoint(env: NodeJS.ProcessEnv = process.env): string {
  return (env[EMBEDDING_ENDPOINT_ENV] ?? '').trim() || DEFAULT_EMBEDDING_ENDPOINT;
}

function text(value: unknown): string {
  return typeof value === 'string' ? value.replace(/\s+/g, ' ').trim() : '';
}

function clip(value: string, max: number): string {
  return value.length > max ? `${value.slice(0, max - 1)}…` : value;
}

function hash(...parts: string[]): string {
  return createHash('sha256').update(parts.join('\u0000')).digest('hex');
}

/** The documents for one Unity Catalog table record. A wide table is split, and every part says so. */
export function tableDocuments(table: Record<string, unknown>, model: string): ReferenceDocument[] {
  const asset = text(table.full_name).toLowerCase();
  if (!TABLE_NAME.test(asset)) return [];
  const columns = (Array.isArray(table.columns) ? table.columns : [])
    .map((column) => column as Record<string, unknown>)
    .filter((column) => text(column.name))
    .map((column) => {
      const comment = clip(text(column.comment), MAX_COMMENT_CHARS);
      const type = text(column.type_text) || text(column.type_name).toLowerCase();
      return `${text(column.name)}${type ? ` (${type})` : ''}${comment ? `: ${comment}` : ''}`;
    });
  const description = clip(text(table.comment), MAX_COMMENT_CHARS * 2);
  const parts = Math.max(1, Math.ceil(columns.length / COLUMNS_PER_DOCUMENT));
  const documents: ReferenceDocument[] = [];
  for (let part = 0; part < parts; part += 1) {
    const slice = columns.slice(part * COLUMNS_PER_DOCUMENT, (part + 1) * COLUMNS_PER_DOCUMENT);
    const title = parts > 1 ? `${asset} (part ${part + 1} of ${parts})` : asset;
    const body = [
      description ? `Table ${asset}: ${description}` : `Table ${asset}.`,
      slice.length > 0 ? `Columns: ${slice.join('; ')}` : '',
    ]
      .filter(Boolean)
      .join('\n');
    documents.push({ docId: `table:${asset}#${part + 1}`, asset, title, body, sourceHash: hash(model, title, body) });
  }
  return documents;
}

/** Declared table names, normalized, deduplicated and limited to three-part names. */
export function declaredTables(values: readonly unknown[]): string[] {
  const names = new Set<string>();
  for (const value of values) {
    const list = Array.isArray(value) ? value : [value];
    for (const item of list) {
      const name = text(item).toLowerCase();
      if (TABLE_NAME.test(name)) names.add(name);
    }
  }
  return [...names].sort();
}

export async function readTableDocuments(
  request: MemoryRequest,
  tables: readonly string[],
  model: string,
  progress: () => Promise<void> = () => Promise.resolve()
): Promise<{ documents: ReferenceDocument[]; unreadable: string[] }> {
  const documents: ReferenceDocument[] = [];
  const unreadable: string[] = [];
  for (const [index, table] of tables.entries()) {
    if (index > 0 && index % 10 === 0) await progress();
    try {
      const record = (await request({
        method: 'GET',
        path: `/api/2.1/unity-catalog/tables/${encodeURIComponent(table)}`,
      })) as Record<string, unknown>;
      documents.push(...tableDocuments(record, model));
    } catch (error) {
      // A table that no longer exists is gone, not unreadable: its documents are pruned.
      if ((error as { status?: unknown }).status === 404) continue;
      unreadable.push(table);
    }
  }
  return { documents, unreadable };
}

export async function embedTexts(
  request: MemoryRequest,
  endpoint: string,
  texts: readonly string[],
  timeoutMs = 60_000
): Promise<number[][]> {
  const vectors: number[][] = [];
  for (let start = 0; start < texts.length; start += EMBED_BATCH) {
    const batch = texts.slice(start, start + EMBED_BATCH);
    const body = (await request({
      method: 'POST',
      path: `/serving-endpoints/${encodeURIComponent(endpoint)}/invocations`,
      body: { input: batch },
      timeoutMs,
    })) as { data?: { embedding?: unknown; index?: unknown }[] };
    const data = Array.isArray(body?.data) ? body.data : [];
    if (data.length !== batch.length) {
      throw new Error(`the embedding endpoint ${endpoint} returned ${data.length} vectors for ${batch.length} texts`);
    }
    const ordered = [...data].sort((a, b) => Number(a.index ?? 0) - Number(b.index ?? 0));
    for (const item of ordered) {
      const vector = Array.isArray(item.embedding) ? item.embedding.map(Number) : [];
      if (vector.length !== EMBEDDING_DIMENSIONS) {
        throw new Error(
          `the embedding endpoint ${endpoint} returned ${vector.length} dimensions; reference search needs ${EMBEDDING_DIMENSIONS}`
        );
      }
      vectors.push(vector);
    }
  }
  return vectors;
}

export interface CorpusRefresh {
  entries: number;
  embedded: number;
  removed: number;
  unreadable: string[];
  /** Why BM25 could not be rebuilt, when it could not; questions then use Postgres text search. */
  bm25Error?: string;
}

/** Bring the stored corpus in line with the declared tables, embedding only what changed. */
export async function refreshCorpus(
  db: Db,
  setup: SearchSetup,
  input: { request: MemoryRequest; tables: readonly string[]; endpoint?: string; progress?: () => Promise<void> }
): Promise<CorpusRefresh> {
  const endpoint = input.endpoint ?? embeddingEndpoint();
  const { documents, unreadable } = await readTableDocuments(input.request, input.tables, endpoint, input.progress);
  const documentsTable = appTable(REFERENCE_DOCUMENTS);
  const stored = new Map(
    (await db.query(`SELECT doc_id, asset, source_hash FROM ${documentsTable}`)).rows.map((row) => [
      String(row.doc_id),
      { asset: String(row.asset), hash: String(row.source_hash) },
    ])
  );
  const changed = documents.filter((document) => stored.get(document.docId)?.hash !== document.sourceHash);
  const vectors = await embedTexts(
    input.request,
    endpoint,
    changed.map((document) => `${document.title}\n${document.body}`)
  );
  const vs = quoteIdent(setup.vectorSchema);
  for (const [index, document] of changed.entries()) {
    await db.query(
      `INSERT INTO ${documentsTable} (doc_id, asset, title, body, source_hash, embedding, updated_at)
       VALUES ($1, $2, $3, $4, $5, $6::${vs}.vector, now())
       ON CONFLICT (doc_id) DO UPDATE SET asset = EXCLUDED.asset, title = EXCLUDED.title, body = EXCLUDED.body,
         source_hash = EXCLUDED.source_hash, embedding = EXCLUDED.embedding, updated_at = now()`,
      [
        document.docId,
        document.asset,
        document.title,
        document.body,
        document.sourceHash,
        vectorLiteral(vectors[index]),
      ]
    );
  }
  // A table that could not be read this pass keeps its documents: a transient
  // permission or network failure must not empty the corpus.
  const kept = new Set(documents.map((document) => document.docId));
  const keepAssets = new Set(unreadable);
  const removed = [...stored.entries()]
    .filter(([docId, row]) => !kept.has(docId) && !keepAssets.has(row.asset))
    .map(([docId]) => docId);
  if (removed.length > 0) {
    await db.query(`DELETE FROM ${documentsTable} WHERE doc_id = ANY($1::text[])`, [removed]);
  }
  const entries = stored.size + changed.filter((document) => !stored.has(document.docId)).length - removed.length;
  let bm25Error: string | undefined;
  if (setup.engine === 'lakebase' && entries > 0) {
    try {
      const index = await db.query(`SELECT to_regclass($1) IS NOT NULL AS present`, [appTable(BM25_INDEX)]);
      if (changed.length > 0 || removed.length > 0 || index.rows[0]?.present !== true) {
        await input.progress?.();
        for (const statement of bm25RebuildStatements()) await db.query(statement);
      }
    } catch (error) {
      bm25Error = (error as Error)?.message ?? String(error);
    }
  }
  return {
    entries,
    embedded: changed.length,
    removed: removed.length,
    unreadable,
    ...(bm25Error ? { bm25Error } : {}),
  };
}
