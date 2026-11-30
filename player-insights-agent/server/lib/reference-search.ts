/**
 * Reference search over this deployment's table descriptions, in Lakebase.
 *
 * A question reaches the agent with the few table descriptions it most likely
 * needs, found by meaning (vector distance) and by wording (keyword rank) and
 * fused by reciprocal rank. A description says what a column MEANS, never what
 * it holds, so nothing retrieved here can support a figure; the agent fences it
 * as reference text.
 *
 * NO SETUP STEP FOR ANYONE. The app installs what it needs into its own
 * database at start and repairs it on every maintenance pass:
 *
 *   - `vector` (pgvector) is a trusted extension the app's role may create.
 *     With Postgres's built-in text search it gives the standard engine, which
 *     works on any Lakebase project.
 *   - When a project manager has turned on Lakebase Search in the project's
 *     settings, `lakebase_text` installs as well and keyword ranking moves to
 *     BM25. The app notices on its next pass; nothing is redeployed.
 *
 * Extensions go into a shared schema every role may use, because an extension
 * exists once per database and a second app on the same database would
 * otherwise find it inside a schema it cannot read.
 *
 * The corpus is small (one entry per declared table, split when wide), so the
 * vector side scans exactly rather than through an approximate index.
 */
import { appSchema, appTable } from '../../shared/app-schema';
import type { LakebaseReader } from './lakebase-store';

type Db = LakebaseReader['lakebase'];

export const SEARCH_EXTENSION_SCHEMA = 'lakebase_search';
export const REFERENCE_DOCUMENTS = 'reference_documents';
export const REFERENCE_STATE = 'reference_search_state';
export const EMBEDDING_DIMENSIONS = 1024;
export const BM25_INDEX = 'reference_documents_bm25';
const TSV_INDEX = 'reference_documents_tsv';
/** Candidates each ranking contributes before fusion, and the fusion constant. */
export const CANDIDATES_PER_RANKING = 40;
export const RRF_K = 60;

export const PROJECT_SWITCH_OFF =
  'Lakebase Search is not turned on for this database project, so keyword ranking uses Postgres text search. ' +
  'Optional: a project manager can turn it on under the Lakebase project’s Settings for BM25 ranking. ' +
  'It restarts the database once and cannot be undone; the app switches over by itself afterwards.';

export type SearchEngine = 'lakebase' | 'standard';

export interface SearchSetup {
  ok: true;
  engine: SearchEngine;
  /** Where the `vector` type and its distance operators live. */
  vectorSchema: string;
  /** Where `lakebase_text`'s BM25 operator lives, for the lakebase engine. */
  textSchema: string | null;
  /** Why the engine is standard when Lakebase Search was available, if it was. */
  note: string;
}

export type SetupResult = SearchSetup | { ok: false; state: 'unsupported' | 'setup_failed'; detail: string };

export function quoteIdent(identifier: string): string {
  return `"${identifier.replace(/"/g, '""')}"`;
}

function message(error: unknown): string {
  return (error as Error)?.message ?? String(error);
}

/** A Lakebase Search extension refusing to load because the project switch is off. */
export function projectSwitchOff(error: unknown): boolean {
  return /shared_preload_libraries/i.test(message(error));
}

async function installedExtensions(db: Db): Promise<Map<string, string>> {
  const { rows } = await db.query(
    `SELECT extname, nspname FROM pg_extension e JOIN pg_namespace n ON n.oid = e.extnamespace
      WHERE extname IN ('vector', 'lakebase_vector', 'lakebase_text')`
  );
  return new Map(rows.map((row) => [String(row.extname), String(row.nspname)]));
}

async function availableExtensions(db: Db): Promise<Set<string>> {
  const { rows } = await db.query(
    `SELECT name FROM pg_available_extensions WHERE name IN ('vector', 'lakebase_vector', 'lakebase_text')`
  );
  return new Set(rows.map((row) => String(row.name)));
}

/** The shared extension schema, or the app's own when the shared one cannot be prepared. */
async function extensionHome(db: Db): Promise<string> {
  try {
    await db.query(`CREATE SCHEMA IF NOT EXISTS ${quoteIdent(SEARCH_EXTENSION_SCHEMA)}`);
    await db.query(`GRANT USAGE ON SCHEMA ${quoteIdent(SEARCH_EXTENSION_SCHEMA)} TO PUBLIC`);
    return SEARCH_EXTENSION_SCHEMA;
  } catch (error) {
    console.warn(`[search] The shared extension schema could not be prepared; using the app schema: ${message(error)}`);
    return appSchema();
  }
}

async function usable(db: Db, schema: string): Promise<boolean> {
  const { rows } = await db.query(`SELECT has_schema_privilege($1, 'USAGE') AS usable`, [schema]);
  return rows[0]?.usable === true;
}

/**
 * Install or adopt the extensions, then create the search tables. Idempotent:
 * every maintenance pass calls it, which is what moves a deployment onto BM25
 * once the project switch is turned on.
 */
export async function prepareSearch(db: Db): Promise<SetupResult> {
  let installed = await installedExtensions(db);
  const available = await availableExtensions(db);
  if (!installed.has('vector') && !available.has('vector')) {
    return {
      ok: false,
      state: 'unsupported',
      detail: 'This Lakebase database does not offer the vector extension, so reference search cannot run here.',
    };
  }
  let note = '';
  const wanted = ['vector', 'lakebase_text'].filter((name) => !installed.has(name) && available.has(name));
  if (wanted.length > 0) {
    const home = await extensionHome(db);
    if (wanted.includes('lakebase_text')) {
      try {
        // lakebase_text stands alone; lakebase_vector is not needed for an
        // exact scan, and installing it would only add a project-switch failure.
        await db.query(`CREATE EXTENSION IF NOT EXISTS lakebase_text SCHEMA ${quoteIdent(home)}`);
      } catch (error) {
        note = projectSwitchOff(error)
          ? PROJECT_SWITCH_OFF
          : `Lakebase Search keyword ranking could not be installed, so Postgres text search is used: ${message(error)}`;
      }
    }
    if (wanted.includes('vector')) {
      try {
        await db.query(`CREATE EXTENSION IF NOT EXISTS vector SCHEMA ${quoteIdent(home)}`);
      } catch (error) {
        return {
          ok: false,
          state: 'setup_failed',
          detail: `The vector extension could not be installed: ${message(error)}`,
        };
      }
    }
    installed = await installedExtensions(db);
  } else if (!installed.has('lakebase_text') && available.has('lakebase_text')) {
    note = PROJECT_SWITCH_OFF;
  }
  const vectorSchema = installed.get('vector');
  if (!vectorSchema) {
    return { ok: false, state: 'setup_failed', detail: 'The vector extension is not installed in this database.' };
  }
  for (const schema of new Set([vectorSchema, installed.get('lakebase_text')].filter(Boolean) as string[])) {
    if (!(await usable(db, schema))) {
      return {
        ok: false,
        state: 'setup_failed',
        detail: `The search extensions are installed in schema ${schema}, which this app's database role cannot use. Grant it USAGE on that schema.`,
      };
    }
  }
  const textSchema = installed.get('lakebase_text') ?? null;
  try {
    for (const statement of searchTableStatements(vectorSchema)) await db.query(statement);
  } catch (error) {
    return { ok: false, state: 'setup_failed', detail: `The search tables could not be created: ${message(error)}` };
  }
  return { ok: true, engine: textSchema ? 'lakebase' : 'standard', vectorSchema, textSchema, note };
}

export function searchTableStatements(vectorSchema: string): string[] {
  const documents = appTable(REFERENCE_DOCUMENTS);
  return [
    `CREATE TABLE IF NOT EXISTS ${documents} (
      doc_id TEXT PRIMARY KEY,
      asset TEXT NOT NULL,
      title TEXT NOT NULL,
      body TEXT NOT NULL,
      source_hash TEXT NOT NULL,
      embedding ${quoteIdent(vectorSchema)}.vector(${EMBEDDING_DIMENSIONS}) NOT NULL,
      tsv TSVECTOR GENERATED ALWAYS AS (to_tsvector('english'::regconfig, title || ' ' || body)) STORED,
      updated_at TIMESTAMPTZ NOT NULL DEFAULT now()
    )`,
    `CREATE INDEX IF NOT EXISTS ${TSV_INDEX} ON ${documents} USING gin (tsv)`,
    `CREATE TABLE IF NOT EXISTS ${appTable(REFERENCE_STATE)} (
      id TEXT PRIMARY KEY,
      status TEXT NOT NULL DEFAULT 'preparing',
      engine TEXT NOT NULL DEFAULT 'standard',
      entries INTEGER NOT NULL DEFAULT 0,
      unreadable INTEGER NOT NULL DEFAULT 0,
      detail TEXT NOT NULL DEFAULT '',
      built_at TIMESTAMPTZ,
      lease_until TIMESTAMPTZ,
      updated_at TIMESTAMPTZ NOT NULL DEFAULT now()
    )`,
  ];
}

const BM25_NEXT = `${BM25_INDEX}_next`;

/**
 * BM25 keeps corpus statistics from build time, so it is rebuilt after a load.
 * Built under a second name and swapped in, so a failed build leaves the
 * working index in place.
 */
export function bm25RebuildStatements(): string[] {
  return [
    `DROP INDEX IF EXISTS ${appTable(BM25_NEXT)}`,
    `CREATE INDEX ${BM25_NEXT} ON ${appTable(REFERENCE_DOCUMENTS)} USING lakebase_bm25 (tsv)`,
    `DROP INDEX IF EXISTS ${appTable(BM25_INDEX)}`,
    `ALTER INDEX ${appTable(BM25_NEXT)} RENAME TO ${BM25_INDEX}`,
  ];
}

export function vectorLiteral(embedding: readonly number[]): string {
  return `[${embedding.map((value) => (Number.isFinite(value) ? value : 0)).join(',')}]`;
}

/** Keyword candidates, best first, under either engine. Parameter $2 is the question. */
function keywordCandidates(setup: Pick<SearchSetup, 'engine' | 'textSchema'>): string {
  const documents = appTable(REFERENCE_DOCUMENTS);
  // Any word may match: a question is not a conjunction of its words.
  const anyWord = `NULLIF(replace(plainto_tsquery('english', $2)::text, ' & ', ' | '), '')::tsquery`;
  if (setup.engine === 'lakebase' && setup.textSchema) {
    const ts = quoteIdent(setup.textSchema);
    const bm25 = `tsv OPERATOR(${ts}.<@>) ${ts}.to_bm25query(to_tsvector('english', $2), '${appTable(BM25_INDEX)}')`;
    return `SELECT doc_id, ${bm25} AS score FROM ${documents}
             WHERE tsv @@ ${anyWord} ORDER BY score LIMIT ${CANDIDATES_PER_RANKING}`;
  }
  return `SELECT doc_id, -ts_rank_cd(tsv, ${anyWord}) AS score FROM ${documents}
           WHERE tsv @@ ${anyWord} ORDER BY score LIMIT ${CANDIDATES_PER_RANKING}`;
}

/**
 * The hybrid query. $1 the question's embedding, $2 the question, $3 the limit.
 * Both rankings sort ascending (distance, and negated or BM25 score), and only
 * ranks are fused, so the two scales never meet.
 */
export function hybridQuery(setup: Pick<SearchSetup, 'engine' | 'textSchema' | 'vectorSchema'>): string {
  const documents = appTable(REFERENCE_DOCUMENTS);
  const vs = quoteIdent(setup.vectorSchema);
  return `WITH vector_ranked AS (
      SELECT doc_id, RANK() OVER (ORDER BY dist) AS rank FROM (
        SELECT doc_id, embedding OPERATOR(${vs}.<=>) $1::${vs}.vector AS dist
          FROM ${documents} ORDER BY dist LIMIT ${CANDIDATES_PER_RANKING}
      ) v
    ), keyword_ranked AS (
      SELECT doc_id, RANK() OVER (ORDER BY score) AS rank FROM (${keywordCandidates(setup)}) k
    )
    SELECT d.doc_id, d.asset, d.title, d.body,
           COALESCE(1.0 / (${RRF_K} + v.rank), 0) + COALESCE(1.0 / (${RRF_K} + k.rank), 0) AS score
      FROM ${documents} d
      LEFT JOIN vector_ranked v ON v.doc_id = d.doc_id
      LEFT JOIN keyword_ranked k ON k.doc_id = d.doc_id
     WHERE v.doc_id IS NOT NULL OR k.doc_id IS NOT NULL
     ORDER BY score DESC, d.doc_id
     LIMIT $3`;
}

export interface ReferenceHit {
  docId: string;
  asset: string;
  title: string;
  body: string;
  score: number;
}

export async function queryReferences(
  db: Db,
  setup: Pick<SearchSetup, 'engine' | 'textSchema' | 'vectorSchema'>,
  question: string,
  embedding: readonly number[],
  limit: number
): Promise<ReferenceHit[]> {
  const run = async (engineSetup: typeof setup) =>
    (await db.query(hybridQuery(engineSetup), [vectorLiteral(embedding), question, limit])).rows.map((row) => ({
      docId: String(row.doc_id),
      asset: String(row.asset),
      title: String(row.title),
      body: String(row.body),
      score: Number(row.score),
    }));
  if (setup.engine !== 'lakebase') return run(setup);
  try {
    return await run(setup);
  } catch (error) {
    // A BM25 index mid-rebuild, or an extension upgrade, must not cost the
    // question its references: Postgres text search answers the same shape.
    console.warn(`[search] BM25 ranking failed for this question; using text search: ${message(error)}`);
    return run({ ...setup, engine: 'standard', textSchema: null });
  }
}
