/**
 * Keeps reference search working without anyone tending it.
 *
 * A maintenance pass runs shortly after start and then every six hours, or
 * every ten minutes while search is not ready: it installs or adopts the
 * extensions, creates the tables, and brings the corpus in line with the tables
 * the served model declares. A lease row keeps two app instances from building
 * at once. What it found is recorded for the Settings page, in words an
 * administrator can act on.
 *
 * Retrieval at question time never runs DDL and never waits long: it uses the
 * setup the last pass established, embeds the question under a short timeout,
 * and returns nothing rather than delay an answer.
 */
import { appTable } from '../../shared/app-schema';
import { readBakedModelConfig } from './baked-model-config';
import { readSearchEnabled } from './experimental-settings-store';
import type { LakebaseReader } from './lakebase-store';
import { appMemoryRequest, type MemoryRequest } from './managed-memory';
import { declaredTables, embedTexts, embeddingEndpoint, refreshCorpus } from './reference-corpus';
import {
  REFERENCE_DOCUMENTS,
  REFERENCE_STATE,
  prepareSearch,
  queryReferences,
  type SearchSetup,
} from './reference-search';

export const REFRESH_EVERY_MS = 6 * 60 * 60_000;
export const RETRY_EVERY_MS = 10 * 60_000;
export const FIRST_PASS_DELAY_MS = 5_000;
export const QUESTION_EMBED_TIMEOUT_MS = 1_500;
export const REFERENCE_LIMIT = 4;
export const REFERENCE_CANDIDATES = 8;
export const REFERENCE_TEXT_MAX = 1_200;
export const REFERENCE_TOTAL_MAX = 4_000;
const STATE_ID = 'corpus';

export type SearchState = 'off' | 'preparing' | 'ready' | 'empty' | 'unavailable';

export interface SearchStatus {
  state: SearchState;
  engine: 'lakebase' | 'standard';
  entries: number;
  unreadable: number;
  detail: string;
  builtAt: string | null;
}

export interface SearchDeps {
  request?: MemoryRequest;
  tables?: () => Promise<string[]>;
  endpoint?: string;
  enabled?: (client: LakebaseReader) => Promise<boolean>;
  now?: () => number;
}

export const SEARCH_OFF_DETAIL = 'An administrator has not turned on Agent Search for this app.';

let setupCache: SearchSetup | null = null;

/** Forget the established setup. Exported for tests. */
export function forgetSearchSetup(): void {
  setupCache = null;
}

function message(error: unknown): string {
  return (error as Error)?.message ?? String(error);
}

async function servedModelTables(): Promise<string[]> {
  const entries = await readBakedModelConfig();
  // Unreadable is not the same as "declares nothing": the corpus must not be emptied over it.
  if (entries.length === 0) throw new Error("the served model's configuration could not be read");
  return declaredTables(
    entries.filter((entry) => entry.key === 'declared_manifest' || entry.key === 'tables').map((entry) => entry.value)
  );
}

export async function readSearchStatus(client: LakebaseReader, deps: SearchDeps = {}): Promise<SearchStatus> {
  const base: SearchStatus = {
    state: 'preparing',
    engine: 'standard',
    entries: 0,
    unreadable: 0,
    detail: '',
    builtAt: null,
  };
  if (!(await (deps.enabled ?? readSearchEnabled)(client))) return { ...base, state: 'off', detail: SEARCH_OFF_DETAIL };
  try {
    const { rows } = await client.lakebase.query(
      `SELECT status, engine, entries, unreadable, detail, built_at FROM ${appTable(REFERENCE_STATE)} WHERE id = $1`,
      [STATE_ID]
    );
    const row = rows[0];
    if (!row)
      return { ...base, detail: 'Reference search is being prepared. The first build runs shortly after start.' };
    const state = String(row.status);
    return {
      state: (['preparing', 'ready', 'empty', 'unavailable'] as const).find((value) => value === state) ?? 'preparing',
      engine: row.engine === 'lakebase' ? 'lakebase' : 'standard',
      entries: Number(row.entries) || 0,
      unreadable: Number(row.unreadable) || 0,
      detail: typeof row.detail === 'string' ? row.detail : '',
      builtAt:
        row.built_at instanceof Date
          ? row.built_at.toISOString()
          : typeof row.built_at === 'string'
            ? row.built_at
            : null,
    };
  } catch {
    return { ...base, detail: 'Reference search is being prepared. The first build runs shortly after start.' };
  }
}

async function writeState(
  client: LakebaseReader,
  status: Omit<SearchStatus, 'builtAt'> & { built: boolean },
  releaseLease: boolean
): Promise<void> {
  await client.lakebase.query(
    `INSERT INTO ${appTable(REFERENCE_STATE)} (id, status, engine, entries, unreadable, detail, built_at, updated_at)
     VALUES ($1, $2, $3, $4, $5, $6, CASE WHEN $7 THEN now() END, now())
     ON CONFLICT (id) DO UPDATE SET status = EXCLUDED.status, engine = EXCLUDED.engine, entries = EXCLUDED.entries,
       unreadable = EXCLUDED.unreadable, detail = EXCLUDED.detail,
       built_at = COALESCE(EXCLUDED.built_at, ${appTable(REFERENCE_STATE)}.built_at),
       lease_until = CASE WHEN $8 THEN NULL ELSE ${appTable(REFERENCE_STATE)}.lease_until END,
       updated_at = now()`,
    [
      STATE_ID,
      status.state,
      status.engine,
      status.entries,
      status.unreadable,
      status.detail,
      status.built,
      releaseLease,
    ]
  );
}

async function renewLease(client: LakebaseReader): Promise<void> {
  await client.lakebase.query(
    `UPDATE ${appTable(REFERENCE_STATE)} SET lease_until = now() + interval '20 minutes' WHERE id = $1`,
    [STATE_ID]
  );
}

async function takeLease(client: LakebaseReader): Promise<boolean> {
  await client.lakebase.query(`INSERT INTO ${appTable(REFERENCE_STATE)} (id) VALUES ($1) ON CONFLICT (id) DO NOTHING`, [
    STATE_ID,
  ]);
  const { rows } = await client.lakebase.query(
    `UPDATE ${appTable(REFERENCE_STATE)} SET lease_until = now() + interval '20 minutes'
      WHERE id = $1 AND (lease_until IS NULL OR lease_until < now()) RETURNING id`,
    [STATE_ID]
  );
  return rows.length > 0;
}

function unreadableDetail(tables: readonly string[]): string {
  if (tables.length === 0) return '';
  const named = tables.slice(0, 3).join(', ') + (tables.length > 3 ? ` and ${tables.length - 3} more` : '');
  return (
    `The app could not read the description of ${tables.length} declared table${tables.length === 1 ? '' : 's'} ` +
    `(${named}). Grant the app's service principal BROWSE on their catalog; BROWSE shows descriptions, never data.`
  );
}

/** One maintenance pass. Safe to run at any time and from any instance. */
export async function runSearchMaintenance(client: LakebaseReader, deps: SearchDeps = {}): Promise<SearchStatus> {
  if (!(await (deps.enabled ?? readSearchEnabled)(client))) {
    return readSearchStatus(client, { ...deps, enabled: () => Promise.resolve(false) });
  }
  // Concurrent first starts can trip over each other's IF NOT EXISTS; one retry settles it.
  let setup = await prepareSearch(client.lakebase);
  if (!setup.ok) setup = await prepareSearch(client.lakebase);
  if (!setup.ok) {
    console.warn(`[search] Reference search setup failed: ${setup.detail}`);
    const before = await readSearchStatus(client, deps);
    // A failure here must not take down a corpus another pass built and is serving.
    if (before.state === 'ready' && setupCache) return before;
    setupCache = null;
    try {
      await writeState(
        client,
        { state: 'unavailable', engine: 'standard', entries: 0, unreadable: 0, detail: setup.detail, built: false },
        false
      );
    } catch {
      // The state table is part of what could not be set up.
    }
    return { state: 'unavailable', engine: 'standard', entries: 0, unreadable: 0, detail: setup.detail, builtAt: null };
  }
  setupCache = setup;
  if (!(await takeLease(client))) return readSearchStatus(client, deps);
  const previous = await readSearchStatus(client, deps);
  try {
    const tables = await (deps.tables ?? servedModelTables)();
    if (tables.length === 0) {
      // Nothing is declared, so nothing may be described: drop what an earlier manifest left.
      await client.lakebase.query(`DELETE FROM ${appTable(REFERENCE_DOCUMENTS)}`);
      const detail =
        'The served model declares no tables yet, so there is nothing to search. This fills in on its own.';
      await writeState(
        client,
        { state: 'empty', engine: setup.engine, entries: 0, unreadable: 0, detail, built: false },
        true
      );
      return readSearchStatus(client, deps);
    }
    const result = await refreshCorpus(client.lakebase, setup, {
      request: deps.request ?? appMemoryRequest,
      tables,
      endpoint: deps.endpoint,
      progress: () => renewLease(client),
    });
    let engine = setup.engine;
    let note = setup.note;
    if (result.bm25Error) {
      // BM25 could not be built; questions answer with Postgres text search until a pass can build it.
      engine = 'standard';
      note = `The BM25 index could not be built, so keyword ranking uses Postgres text search for now: ${result.bm25Error}`;
      setupCache = { ...setup, engine, textSchema: null, note };
    }
    const detail = [unreadableDetail(result.unreadable), note].filter(Boolean).join(' ');
    await writeState(
      client,
      {
        state: result.entries > 0 ? 'ready' : 'empty',
        engine,
        entries: result.entries,
        unreadable: result.unreadable.length,
        detail,
        built: true,
      },
      true
    );
    if (result.embedded > 0 || result.removed > 0) {
      console.log(
        `[search] Reference corpus: ${result.entries} entries, ${result.embedded} embedded, ${result.removed} removed (${setup.engine}).`
      );
    }
  } catch (error) {
    const detail = `Updating the reference corpus failed: ${message(error)}`;
    console.warn(`[search] ${detail}`);
    await writeState(
      client,
      {
        state: previous.entries > 0 ? 'ready' : 'unavailable',
        engine: setup.engine,
        entries: previous.entries,
        unreadable: previous.unreadable,
        detail,
        built: false,
      },
      true
    ).catch(() => undefined);
  }
  return readSearchStatus(client, deps);
}

/** Start the maintenance loop. Returns a stop function. */
export function startSearchMaintenance(client: LakebaseReader, deps: SearchDeps = {}): () => void {
  let timer: ReturnType<typeof setTimeout> | undefined;
  let stopped = false;
  const schedule = (delay: number) => {
    if (stopped) return;
    timer = setTimeout(() => void pass(), delay);
    timer.unref?.();
  };
  const pass = async () => {
    let next = REFRESH_EVERY_MS;
    try {
      const status = await runSearchMaintenance(client, deps);
      if (status.state !== 'ready') next = RETRY_EVERY_MS;
    } catch (error) {
      console.warn(`[search] Maintenance pass failed: ${message(error)}`);
      next = RETRY_EVERY_MS;
    }
    schedule(next);
  };
  schedule(FIRST_PASS_DELAY_MS);
  return () => {
    stopped = true;
    if (timer) clearTimeout(timer);
  };
}

function withTimeout<T>(promise: Promise<T>, ms: number, what: string): Promise<T> {
  return new Promise<T>((resolve, reject) => {
    const timer = setTimeout(() => reject(new Error(`${what} took longer than ${ms} ms`)), ms);
    promise.then(
      (value) => {
        clearTimeout(timer);
        resolve(value);
      },
      (error: unknown) => {
        clearTimeout(timer);
        reject(error instanceof Error ? error : new Error(String(error)));
      }
    );
  });
}

export interface RetrievedReference {
  asset: string;
  title: string;
  text: string;
}

export type ReferenceResult =
  | { status: 'off' | 'unavailable' | 'none'; references: [] }
  | { status: 'used'; references: RetrievedReference[] };

/**
 * The references for one question, limited to tables the caller can see.
 *
 * `visible` answers, as the caller, whether a table's description may reach
 * their answer. It runs before anything enters the model's context, so a
 * description of a table the caller cannot see never leaves this function.
 */
export async function retrieveReferences(
  client: LakebaseReader,
  question: string,
  visible: (asset: string) => Promise<boolean>,
  deps: SearchDeps = {}
): Promise<ReferenceResult> {
  if (!(await (deps.enabled ?? readSearchEnabled)(client))) return { status: 'off', references: [] };
  const setup = setupCache;
  if (!setup || !question.trim()) return { status: 'unavailable', references: [] };
  try {
    const [embedding] = await withTimeout(
      embedTexts(
        deps.request ?? appMemoryRequest,
        deps.endpoint ?? embeddingEndpoint(),
        [question.slice(0, 2_000)],
        QUESTION_EMBED_TIMEOUT_MS
      ),
      QUESTION_EMBED_TIMEOUT_MS,
      'Embedding the question'
    );
    const hits = await queryReferences(client.lakebase, setup, question, embedding, REFERENCE_CANDIDATES);
    const assets = [...new Set(hits.map((hit) => hit.asset))];
    const allowed = new Set<string>();
    await Promise.all(
      assets.map(async (asset) => {
        if (await visible(asset).catch(() => false)) allowed.add(asset);
      })
    );
    const references: RetrievedReference[] = [];
    let total = 0;
    for (const hit of hits) {
      if (!allowed.has(hit.asset) || references.length >= REFERENCE_LIMIT) continue;
      const text = hit.body.length > REFERENCE_TEXT_MAX ? `${hit.body.slice(0, REFERENCE_TEXT_MAX - 1)}…` : hit.body;
      if (total + text.length > REFERENCE_TOTAL_MAX) break;
      total += text.length;
      references.push({ asset: hit.asset, title: hit.title, text });
    }
    return references.length > 0 ? { status: 'used', references } : { status: 'none', references: [] };
  } catch (error) {
    console.warn(`[search] Retrieval skipped for this question: ${message(error)}`);
    return { status: 'unavailable', references: [] };
  }
}
