import { describe, expect, it } from 'vitest';
import {
  PROJECT_SWITCH_OFF,
  SEARCH_EXTENSION_SCHEMA,
  hybridQuery,
  prepareSearch,
  queryReferences,
  vectorLiteral,
} from './reference-search';

interface FakeOptions {
  installed?: Record<string, string>;
  available?: string[];
  lakebaseTextError?: string;
  vectorError?: string;
  sharedSchemaError?: string;
  unusable?: string[];
}

function fakeDb(options: FakeOptions = {}) {
  const installed = new Map(Object.entries(options.installed ?? {}));
  const available = new Set(options.available ?? ['vector', 'lakebase_vector', 'lakebase_text']);
  const statements: string[] = [];
  const db = {
    query(sql: string, params: unknown[] = []) {
      statements.push(sql);
      if (/FROM pg_extension/.test(sql)) {
        return Promise.resolve({ rows: [...installed].map(([extname, nspname]) => ({ extname, nspname })) });
      }
      if (/FROM pg_available_extensions/.test(sql)) {
        return Promise.resolve({ rows: [...available].map((name) => ({ name })) });
      }
      if (/^CREATE SCHEMA/.test(sql) && options.sharedSchemaError) {
        return Promise.reject(new Error(options.sharedSchemaError));
      }
      const extension = /CREATE EXTENSION IF NOT EXISTS (\w+) SCHEMA "([^"]+)"/.exec(sql);
      if (extension) {
        const [, name, schema] = extension;
        if (name === 'lakebase_text' && options.lakebaseTextError) {
          return Promise.reject(new Error(options.lakebaseTextError));
        }
        if (name === 'vector' && options.vectorError) return Promise.reject(new Error(options.vectorError));
        installed.set(name, schema);
        return Promise.resolve({ rows: [] });
      }
      if (/has_schema_privilege/.test(sql)) {
        return Promise.resolve({ rows: [{ usable: !(options.unusable ?? []).includes(String(params[0])) }] });
      }
      return Promise.resolve({ rows: [] });
    },
  };
  return { db: db as never, statements, installed };
}

describe('reference search setup', () => {
  it('installs pgvector into the shared schema and stays on Postgres text search while the project switch is off', async () => {
    const { db, statements, installed } = fakeDb({
      lakebaseTextError: 'extension "lakebase_text" must be loaded via shared_preload_libraries',
    });
    const setup = await prepareSearch(db);
    expect(setup).toEqual({
      ok: true,
      engine: 'standard',
      vectorSchema: SEARCH_EXTENSION_SCHEMA,
      textSchema: null,
      note: PROJECT_SWITCH_OFF,
    });
    expect(installed.get('vector')).toBe(SEARCH_EXTENSION_SCHEMA);
    expect(statements).toContain(`GRANT USAGE ON SCHEMA "${SEARCH_EXTENSION_SCHEMA}" TO PUBLIC`);
    expect(statements.some((sql) => /CREATE TABLE IF NOT EXISTS .*reference_documents/.test(sql))).toBe(true);
    expect(statements.some((sql) => /lakebase_vector/.test(sql) && /CREATE EXTENSION/.test(sql))).toBe(false);
  });

  it('moves to BM25 once Lakebase Search installs, with no note', async () => {
    const setup = await prepareSearch(fakeDb().db);
    expect(setup).toMatchObject({ ok: true, engine: 'lakebase', textSchema: SEARCH_EXTENSION_SCHEMA, note: '' });
  });

  it('adopts an extension already installed elsewhere instead of installing it again', async () => {
    const { db, statements } = fakeDb({ installed: { vector: 'public' } });
    const setup = await prepareSearch(db);
    expect(setup).toMatchObject({ ok: true, engine: 'lakebase', vectorSchema: 'public' });
    expect(statements.filter((sql) => /CREATE EXTENSION IF NOT EXISTS vector/.test(sql))).toHaveLength(0);
  });

  it('keeps reporting the project switch on later passes while it stays off', async () => {
    const setup = await prepareSearch(
      fakeDb({
        installed: { vector: 'lakebase_search' },
        lakebaseTextError: 'must be loaded via shared_preload_libraries',
      }).db
    );
    expect(setup).toMatchObject({ ok: true, engine: 'standard', note: PROJECT_SWITCH_OFF });
  });

  it('falls back to the app schema when the shared schema cannot be created', async () => {
    const setup = await prepareSearch(fakeDb({ sharedSchemaError: 'permission denied for database' }).db);
    expect(setup).toMatchObject({ ok: true });
    expect((setup as { vectorSchema: string }).vectorSchema).not.toBe(SEARCH_EXTENSION_SCHEMA);
  });

  it('says plainly when the database cannot run reference search', async () => {
    expect(await prepareSearch(fakeDb({ available: [] }).db)).toMatchObject({ ok: false, state: 'unsupported' });
    expect(await prepareSearch(fakeDb({ vectorError: 'permission denied to create extension' }).db)).toMatchObject({
      ok: false,
      state: 'setup_failed',
      detail: expect.stringContaining('permission denied to create extension') as string,
    });
    expect(
      await prepareSearch(
        fakeDb({ installed: { vector: 'other_app' }, available: ['vector'], unusable: ['other_app'] }).db
      )
    ).toMatchObject({
      ok: false,
      state: 'setup_failed',
      detail: expect.stringContaining('Grant it USAGE on that schema') as string,
    });
  });
});

describe('hybrid query', () => {
  const standard = { engine: 'standard' as const, textSchema: null, vectorSchema: 'lakebase_search' };
  const lakebase = { engine: 'lakebase' as const, textSchema: 'lakebase_search', vectorSchema: 'lakebase_search' };

  it('fuses vector distance and keyword rank by reciprocal rank, matching any word of the question', () => {
    const sql = hybridQuery(standard);
    expect(sql).toContain('OPERATOR("lakebase_search".<=>) $1::"lakebase_search".vector');
    expect(sql).toContain("replace(plainto_tsquery('english', $2)::text, ' & ', ' | ')");
    expect(sql).toContain('ts_rank_cd');
    expect(sql).toContain('1.0 / (60 + v.rank)');
    expect(sql).toContain('LIMIT $3');
    expect(sql).not.toContain('to_bm25query');
  });

  it('ranks keywords with BM25 under Lakebase Search', () => {
    const sql = hybridQuery(lakebase);
    expect(sql).toContain('OPERATOR("lakebase_search".<@>) "lakebase_search".to_bm25query');
    expect(sql).not.toContain('ts_rank_cd');
  });

  it('answers with text search when BM25 fails mid-rebuild', async () => {
    const seen: string[] = [];
    const db = {
      query(sql: string) {
        seen.push(sql);
        if (sql.includes('to_bm25query'))
          return Promise.reject(new Error('index "reference_documents_bm25" does not exist'));
        return Promise.resolve({
          rows: [{ doc_id: 'table:a.b.c#1', asset: 'a.b.c', title: 'a.b.c', body: 'Table', score: 0.03 }],
        });
      },
    };
    const hits = await queryReferences(db as never, lakebase, 'revenue by title', [0.1, 0.2], 8);
    expect(hits).toEqual([{ docId: 'table:a.b.c#1', asset: 'a.b.c', title: 'a.b.c', body: 'Table', score: 0.03 }]);
    expect(seen).toHaveLength(2);
    expect(seen[1]).toContain('ts_rank_cd');
  });

  it('writes a pgvector literal and never a non-number', () => {
    expect(vectorLiteral([0.5, Number.NaN, -1])).toBe('[0.5,0,-1]');
  });
});
