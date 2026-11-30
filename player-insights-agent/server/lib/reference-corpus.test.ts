import { describe, expect, it, vi } from 'vitest';
import {
  COLUMNS_PER_DOCUMENT,
  DEFAULT_EMBEDDING_ENDPOINT,
  declaredTables,
  embedTexts,
  embeddingEndpoint,
  refreshCorpus,
  tableDocuments,
} from './reference-corpus';
import type { MemoryRequest } from './managed-memory';

const vector = (seed: number) => Array.from({ length: 1024 }, (_, index) => (index === 0 ? seed : 0));

function table(name: string, comment: string, columns = 2) {
  return {
    full_name: name,
    comment,
    columns: Array.from({ length: columns }, (_, index) => ({
      name: `col_${index}`,
      type_text: 'string',
      comment: `Column ${index}`,
    })),
  };
}

describe('reference documents', () => {
  it('describes a table by its Unity Catalog comments only, and splits a wide table into labelled parts', () => {
    const [document] = tableDocuments(table('Cat.Sch.Players', 'One row per player.'), 'gte');
    expect(document).toMatchObject({
      docId: 'table:cat.sch.players#1',
      asset: 'cat.sch.players',
      title: 'cat.sch.players',
      body: 'Table cat.sch.players: One row per player.\nColumns: col_0 (string): Column 0; col_1 (string): Column 1',
    });
    const wide = tableDocuments(table('c.s.wide', '', COLUMNS_PER_DOCUMENT + 1), 'gte');
    expect(wide.map((part) => part.title)).toEqual(['c.s.wide (part 1 of 2)', 'c.s.wide (part 2 of 2)']);
    expect(tableDocuments({ full_name: 'not-a-table' }, 'gte')).toEqual([]);
  });

  it('changes the source hash when the embedding model changes, so the corpus re-embeds', () => {
    const [a] = tableDocuments(table('c.s.t', 'x'), 'gte');
    const [b] = tableDocuments(table('c.s.t', 'x'), 'other');
    expect(a.sourceHash).not.toBe(b.sourceHash);
  });

  it('keeps only three-part table names from the declared lists', () => {
    expect(declaredTables([['C.S.T', 'c.s.t', 'bad'], 'c.s.u', 7, ' a.b.c '])).toEqual(['a.b.c', 'c.s.t', 'c.s.u']);
  });

  it('uses the configured embedding endpoint, or gte by default', () => {
    expect(embeddingEndpoint({})).toBe(DEFAULT_EMBEDDING_ENDPOINT);
    expect(embeddingEndpoint({ PLAYER_INSIGHTS_EMBEDDING_ENDPOINT: ' my-embedder ' })).toBe('my-embedder');
  });
});

describe('embedding', () => {
  it('batches requests and restores input order', async () => {
    const request = vi.fn<MemoryRequest>((call) => {
      const input = (call.body as { input: string[] }).input;
      return Promise.resolve({
        data: input.map((_, index) => ({ index, embedding: vector(index) })).reverse(),
      });
    });
    const texts = Array.from({ length: 17 }, (_, index) => `t${index}`);
    const vectors = await embedTexts(request, 'gte', texts);
    expect(request).toHaveBeenCalledTimes(2);
    expect(request.mock.calls[0][0]).toMatchObject({ method: 'POST', path: '/serving-endpoints/gte/invocations' });
    expect(vectors.slice(0, 3).map((value) => value[0])).toEqual([0, 1, 2]);
  });

  it('refuses vectors of the wrong size rather than storing them', async () => {
    const request: MemoryRequest = () => Promise.resolve({ data: [{ index: 0, embedding: [1, 2, 3] }] });
    await expect(embedTexts(request, 'small', ['x'])).rejects.toThrow(
      /returned 3 dimensions; reference search needs 1024/
    );
  });
});

function corpusDb(stored: { doc_id: string; asset: string; source_hash: string }[]) {
  const statements: { sql: string; params: unknown[] }[] = [];
  const db = {
    query(sql: string, params: unknown[] = []) {
      statements.push({ sql, params });
      if (/SELECT doc_id, asset, source_hash/.test(sql)) return Promise.resolve({ rows: stored });
      if (/to_regclass/.test(sql)) return Promise.resolve({ rows: [{ present: true }] });
      return Promise.resolve({ rows: [] });
    },
  };
  return { db: db as never, statements };
}

describe('corpus refresh', () => {
  const setup = {
    ok: true as const,
    engine: 'standard' as const,
    vectorSchema: 'lakebase_search',
    textSchema: null,
    note: '',
  };

  it('embeds only changed documents, removes dropped tables, and keeps tables it could not read this time', async () => {
    const [unchanged] = tableDocuments(table('c.s.same', 'same'), 'gte');
    const { db, statements } = corpusDb([
      { doc_id: unchanged.docId, asset: unchanged.asset, source_hash: unchanged.sourceHash },
      { doc_id: 'table:c.s.dropped#1', asset: 'c.s.dropped', source_hash: 'h' },
      { doc_id: 'table:c.s.flaky#1', asset: 'c.s.flaky', source_hash: 'h' },
    ]);
    const embedded: string[][] = [];
    const request: MemoryRequest = (call) => {
      if (call.method === 'GET') {
        if (call.path.includes('c.s.flaky')) return Promise.reject(new Error('403'));
        const name = decodeURIComponent(call.path.split('/').pop() ?? '');
        return Promise.resolve(table(name, name === 'c.s.same' ? 'same' : 'new'));
      }
      const input = (call.body as { input: string[] }).input;
      embedded.push(input);
      return Promise.resolve({ data: input.map((_, index) => ({ index, embedding: vector(index) })) });
    };
    const result = await refreshCorpus(db, setup, {
      request,
      tables: ['c.s.same', 'c.s.new', 'c.s.flaky'],
      endpoint: 'gte',
    });
    expect(result).toEqual({ entries: 3, embedded: 1, removed: 1, unreadable: ['c.s.flaky'] });
    expect(embedded.flat()).toHaveLength(1);
    expect(embedded[0][0]).toContain('c.s.new');
    const deleted = statements.find((statement) => statement.sql.startsWith('DELETE'));
    expect(deleted?.params).toEqual([['table:c.s.dropped#1']]);
    expect(statements.some((statement) => /lakebase_bm25/.test(statement.sql))).toBe(false);
  });

  it('drops a table that no longer exists, but keeps one it merely could not read', async () => {
    const { db, statements } = corpusDb([
      { doc_id: 'table:c.s.gone#1', asset: 'c.s.gone', source_hash: 'h' },
      { doc_id: 'table:c.s.locked#1', asset: 'c.s.locked', source_hash: 'h' },
    ]);
    const request: MemoryRequest = (call) =>
      call.path.includes('c.s.gone')
        ? Promise.reject(Object.assign(new Error('TABLE_DOES_NOT_EXIST'), { status: 404 }))
        : Promise.reject(Object.assign(new Error('PERMISSION_DENIED'), { status: 403 }));
    const result = await refreshCorpus(db, setup, { request, tables: ['c.s.gone', 'c.s.locked'], endpoint: 'gte' });
    expect(result.unreadable).toEqual(['c.s.locked']);
    expect(statements.find((statement) => statement.sql.startsWith('DELETE'))?.params).toEqual([['table:c.s.gone#1']]);
  });

  it('rebuilds the BM25 index after a change under Lakebase Search', async () => {
    const { db, statements } = corpusDb([]);
    const request: MemoryRequest = (call) =>
      call.method === 'GET'
        ? Promise.resolve(table('c.s.t', 'x'))
        : Promise.resolve({ data: [{ index: 0, embedding: vector(1) }] });
    await refreshCorpus(
      db,
      { ...setup, engine: 'lakebase', textSchema: 'lakebase_search' },
      {
        request,
        tables: ['c.s.t'],
        endpoint: 'gte',
      }
    );
    const rebuild = statements.map((statement) => statement.sql).filter((sql) => /bm25/.test(sql));
    expect(
      rebuild.some((sql) => /CREATE INDEX reference_documents_bm25_next .* USING lakebase_bm25 \(tsv\)/.test(sql))
    ).toBe(true);
    expect(rebuild[rebuild.length - 1]).toMatch(
      /ALTER INDEX .*reference_documents_bm25_next RENAME TO reference_documents_bm25$/
    );
  });
});
