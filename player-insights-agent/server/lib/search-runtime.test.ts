import { afterEach, describe, expect, it, vi } from 'vitest';
import type { MemoryRequest } from './managed-memory';
import { PROJECT_SWITCH_OFF } from './reference-search';
import {
  QUESTION_EMBED_TIMEOUT_MS,
  REFERENCE_LIMIT,
  SEARCH_OFF_DETAIL,
  forgetSearchSetup,
  readSearchStatus,
  retrieveReferences,
  runSearchMaintenance,
} from './search-runtime';

const vector = () => Array.from({ length: 1024 }, () => 0.01);

interface Hit {
  doc_id: string;
  asset: string;
  title: string;
  body: string;
  score: number;
}

/** A Lakebase double for the whole search path: extensions, state row, corpus and hybrid query. */
function searchDb(options: { switchOn?: boolean; leaseHeld?: boolean; hits?: Hit[]; bm25Fails?: boolean } = {}) {
  const installed = new Map<string, string>();
  let state: Record<string, unknown> | null = null;
  const documents = new Map<string, { asset: string; source_hash: string }>();
  const db = {
    query(sql: string, params: unknown[] = []) {
      if (/FROM pg_extension/.test(sql)) {
        return Promise.resolve({ rows: [...installed].map(([extname, nspname]) => ({ extname, nspname })) });
      }
      if (/FROM pg_available_extensions/.test(sql)) {
        return Promise.resolve({ rows: [{ name: 'vector' }, { name: 'lakebase_text' }] });
      }
      const extension = /CREATE EXTENSION IF NOT EXISTS (\w+) SCHEMA "([^"]+)"/.exec(sql);
      if (extension) {
        if (extension[1] === 'lakebase_text' && !options.switchOn) {
          return Promise.reject(new Error('must be loaded via shared_preload_libraries'));
        }
        installed.set(extension[1], extension[2]);
        return Promise.resolve({ rows: [] });
      }
      if (/has_schema_privilege/.test(sql)) return Promise.resolve({ rows: [{ usable: true }] });
      if (/INSERT INTO .*reference_search_state.*\(id\) VALUES/s.test(sql)) {
        state ??= { status: 'preparing', engine: 'standard', entries: 0, unreadable: 0, detail: '', built_at: null };
        return Promise.resolve({ rows: [] });
      }
      if (/SET lease_until = now\(\)/.test(sql)) {
        return Promise.resolve({ rows: options.leaseHeld ? [] : [{ id: 'corpus' }] });
      }
      if (/INSERT INTO .*reference_search_state/s.test(sql)) {
        state = {
          status: params[1],
          engine: params[2],
          entries: params[3],
          unreadable: params[4],
          detail: params[5],
          built_at: params[6] ? new Date('2026-11-30T00:00:00Z') : (state?.built_at ?? null),
        };
        return Promise.resolve({ rows: [] });
      }
      if (/SELECT status, engine/.test(sql)) return Promise.resolve({ rows: state ? [state] : [] });
      if (/SELECT doc_id, asset, source_hash/.test(sql)) {
        return Promise.resolve({
          rows: [...documents].map(([doc_id, row]) => ({ doc_id, asset: row.asset, source_hash: row.source_hash })),
        });
      }
      if (/INSERT INTO .*reference_documents/s.test(sql)) {
        documents.set(String(params[0]), { asset: String(params[1]), source_hash: String(params[4]) });
        return Promise.resolve({ rows: [] });
      }
      if (/to_regclass/.test(sql)) return Promise.resolve({ rows: [{ present: false }] });
      if (/USING lakebase_bm25/.test(sql) && options.bm25Fails) {
        return Promise.reject(new Error('access method "lakebase_bm25" does not exist'));
      }
      if (/^DELETE FROM \S*reference_documents$/.test(sql.trim())) {
        documents.clear();
        return Promise.resolve({ rows: [] });
      }
      if (/WITH vector_ranked/.test(sql)) return Promise.resolve({ rows: options.hits ?? [] });
      return Promise.resolve({ rows: [] });
    },
  };
  return { lakebase: db } as never;
}

const ucAndEmbeddings: MemoryRequest = (call) => {
  if (call.method === 'GET') {
    if (call.path.includes('locked')) return Promise.reject(new Error('PERMISSION_DENIED'));
    return Promise.resolve({ full_name: decodeURIComponent(call.path.split('/').pop() ?? ''), comment: 'Described.' });
  }
  const input = (call.body as { input: string[] }).input;
  return Promise.resolve({ data: input.map((_, index) => ({ index, embedding: vector() })) });
};

const on = () => Promise.resolve(true);

afterEach(() => {
  forgetSearchSetup();
  vi.useRealTimers();
});

describe('search maintenance', () => {
  it('builds the corpus without a project switch and tells an administrator what is optional and what to grant', async () => {
    const client = searchDb();
    const status = await runSearchMaintenance(client, {
      enabled: on,
      request: ucAndEmbeddings,
      endpoint: 'gte',
      tables: () => Promise.resolve(['c.s.players', 'c.s.locked']),
    });
    expect(status).toMatchObject({ state: 'ready', engine: 'standard', entries: 1, unreadable: 1 });
    expect(status.detail).toContain('c.s.locked');
    expect(status.detail).toContain('BROWSE');
    expect(status.detail).toContain(PROJECT_SWITCH_OFF);
    expect(status.builtAt).toBe('2026-11-30T00:00:00.000Z');
  });

  it('moves to BM25 by itself once the project has Lakebase Search', async () => {
    const status = await runSearchMaintenance(searchDb({ switchOn: true }), {
      enabled: on,
      request: ucAndEmbeddings,
      endpoint: 'gte',
      tables: () => Promise.resolve(['c.s.players']),
    });
    expect(status).toMatchObject({ state: 'ready', engine: 'lakebase', detail: '' });
  });

  it('keeps answering with text search when the BM25 index cannot be built', async () => {
    const status = await runSearchMaintenance(searchDb({ switchOn: true, bm25Fails: true }), {
      enabled: on,
      request: ucAndEmbeddings,
      endpoint: 'gte',
      tables: () => Promise.resolve(['c.s.players']),
    });
    expect(status).toMatchObject({ state: 'ready', engine: 'standard', entries: 1 });
    expect(status.detail).toMatch(/BM25 index could not be built/);
  });

  it('empties the corpus when the served model declares no tables', async () => {
    const client = searchDb();
    await runSearchMaintenance(client, {
      enabled: on,
      request: ucAndEmbeddings,
      endpoint: 'gte',
      tables: () => Promise.resolve(['c.s.players']),
    });
    const status = await runSearchMaintenance(client, {
      enabled: on,
      request: ucAndEmbeddings,
      tables: () => Promise.resolve([]),
    });
    expect(status).toMatchObject({ state: 'empty', entries: 0 });
  });

  it('waits for the declared tables instead of failing', async () => {
    const status = await runSearchMaintenance(searchDb(), {
      enabled: on,
      request: ucAndEmbeddings,
      tables: () => Promise.resolve([]),
    });
    expect(status.state).toBe('empty');
    expect(status.detail).toMatch(/declares no tables yet/);
  });

  it('leaves the build to the instance holding the lease', async () => {
    const tables = vi.fn(() => Promise.resolve(['c.s.players']));
    await runSearchMaintenance(searchDb({ leaseHeld: true }), { enabled: on, request: ucAndEmbeddings, tables });
    expect(tables).not.toHaveBeenCalled();
  });

  it('keeps the last good corpus when a refresh fails', async () => {
    const client = searchDb();
    await runSearchMaintenance(client, {
      enabled: on,
      request: ucAndEmbeddings,
      endpoint: 'gte',
      tables: () => Promise.resolve(['c.s.players']),
    });
    const failing: MemoryRequest = (call) =>
      call.method === 'GET'
        ? Promise.resolve({ full_name: 'c.s.other', comment: 'New.' })
        : Promise.reject(new Error('endpoint scaled to zero'));
    const status = await runSearchMaintenance(client, {
      enabled: on,
      request: failing,
      endpoint: 'gte',
      tables: () => Promise.resolve(['c.s.other']),
    });
    expect(status).toMatchObject({ state: 'ready', entries: 1 });
    expect(status.detail).toContain('endpoint scaled to zero');
  });

  it('reports off when an administrator turned it off', async () => {
    expect(await readSearchStatus(searchDb(), { enabled: () => Promise.resolve(false) })).toMatchObject({
      state: 'off',
      detail: SEARCH_OFF_DETAIL,
    });
  });
});

describe('reference retrieval', () => {
  const hits: Hit[] = [
    { doc_id: 'table:c.s.secret#1', asset: 'c.s.secret', title: 'c.s.secret', body: 'Hidden table.', score: 0.04 },
    { doc_id: 'table:c.s.players#1', asset: 'c.s.players', title: 'c.s.players', body: 'Players.', score: 0.03 },
    ...Array.from({ length: 6 }, (_, index) => ({
      doc_id: `table:c.s.t${index}#1`,
      asset: `c.s.t${index}`,
      title: `c.s.t${index}`,
      body: 'x'.repeat(2_000),
      score: 0.01,
    })),
  ];

  async function ready(client: never) {
    await runSearchMaintenance(client, {
      enabled: on,
      request: ucAndEmbeddings,
      endpoint: 'gte',
      tables: () => Promise.resolve(['c.s.players']),
    });
  }

  it('drops every table the caller cannot see before anything reaches the model, and bounds the rest', async () => {
    const client = searchDb({ hits });
    await ready(client);
    const visible = vi.fn((asset: string) => Promise.resolve(asset !== 'c.s.secret'));
    const result = await retrieveReferences(client, 'players by region', visible, {
      enabled: on,
      request: ucAndEmbeddings,
      endpoint: 'gte',
    });
    expect(result.status).toBe('used');
    expect(result.references.map((reference) => reference.asset)).not.toContain('c.s.secret');
    expect(result.references[0]).toEqual({ asset: 'c.s.players', title: 'c.s.players', text: 'Players.' });
    expect(result.references.length).toBeLessThanOrEqual(REFERENCE_LIMIT);
    expect(result.references.every((reference) => reference.text.length <= 1_200)).toBe(true);
    expect(new Set(visible.mock.calls.map(([asset]) => asset)).size).toBe(visible.mock.calls.length);
  });

  it('treats a failed visibility check as not visible', async () => {
    const client = searchDb({ hits: hits.slice(0, 2) });
    await ready(client);
    const result = await retrieveReferences(client, 'players', () => Promise.reject(new Error('timeout')), {
      enabled: on,
      request: ucAndEmbeddings,
      endpoint: 'gte',
    });
    expect(result).toEqual({ status: 'none', references: [] });
  });

  it('gives up quickly rather than delay an answer', async () => {
    const client = searchDb({ hits });
    await ready(client);
    vi.useFakeTimers();
    const pending = retrieveReferences(client, 'players', on, {
      enabled: on,
      request: () => new Promise(() => undefined),
      endpoint: 'gte',
    });
    await vi.advanceTimersByTimeAsync(QUESTION_EMBED_TIMEOUT_MS + 1);
    await expect(pending).resolves.toEqual({ status: 'unavailable', references: [] });
  });

  it('returns nothing before the first maintenance pass or when turned off', async () => {
    const client = searchDb({ hits });
    expect(await retrieveReferences(client, 'players', on, { enabled: on })).toEqual({
      status: 'unavailable',
      references: [],
    });
    expect(await retrieveReferences(client, 'players', on, { enabled: () => Promise.resolve(false) })).toEqual({
      status: 'off',
      references: [],
    });
  });
});
