import { beforeEach, describe, expect, it, vi } from 'vitest';
import type { MemoryRequest } from './managed-memory';
import {
  RESULT_PREFIX,
  UPDATE_PERMISSION_MISSING,
  needsUpdate,
  parseResult,
  refreshModelUpdate,
  runSubmission,
  startModelUpdate,
  type SourceFile,
} from './model-update';

vi.mock('./baked-model-config', () => ({
  forgetBakedModelConfig: vi.fn(),
  servedModelAcceptsContext: () => Promise.resolve(false),
}));

const SHA = 'a'.repeat(40);
const ENV = { DATABRICKS_SERVING_ENDPOINT_NAME: 'agent-endpoint', PLAYER_INSIGHTS_BUILD_SHA: SHA };
const SOURCES: SourceFile[] = [
  { relative: 'agent/model_update.py', content: Buffer.from('print(1)') },
  { relative: 'agent/knowledge/guide.md', content: Buffer.from('# guide') },
  { relative: 'update-requirements.txt', content: Buffer.from('mlflow\n') },
];

/** A Lakebase double for the model_updates table: one row list, and the statements this module issues. */
function updatesDb() {
  const rows: Record<string, unknown>[] = [];
  const db = {
    query(sql: string, params: unknown[] = []) {
      if (/^CREATE TABLE/.test(sql)) return Promise.resolve({ rows: [] });
      if (/^INSERT INTO/.test(sql)) {
        if (rows.some((row) => row.status === 'starting' || row.status === 'running'))
          return Promise.resolve({ rows: [] });
        const row = {
          id: String(rows.length + 1),
          status: 'starting',
          requested_by: params[0],
          kinds: params[1],
          detail: '',
          started_at: new Date('2026-11-30T20:00:00Z'),
        };
        rows.push(row);
        return Promise.resolve({ rows: [row] });
      }
      if (/^SELECT \* FROM/.test(sql)) return Promise.resolve({ rows: rows.length ? [rows[rows.length - 1]] : [] });
      const row = rows.find((candidate) => candidate.id === params[0]);
      if (row && /SET status = 'running'/.test(sql)) {
        Object.assign(row, { status: 'running', run_id: params[1], run_url: params[2], from_version: params[3] });
      } else if (row && /SET status = \$2/.test(sql)) {
        Object.assign(row, {
          status: params[1],
          ...(params[2] !== null ? { detail: params[2] } : {}),
          ...(params[3] !== null ? { to_version: params[3] } : {}),
          finished_at: new Date('2026-11-30T20:30:00Z'),
        });
      }
      return Promise.resolve({ rows: [] });
    },
  };
  return { client: { lakebase: db } as never, rows };
}

function workspace(permission = 'CAN_MANAGE') {
  const calls: { method: string; path: string; body?: Record<string, unknown> }[] = [];
  const request: MemoryRequest = ({ method, path, body }) => {
    calls.push({ method, path, body });
    if (path.startsWith('/api/2.0/serving-endpoints/')) {
      return Promise.resolve({
        permission_level: permission,
        config: {
          served_entities: [{ name: 'live', entity_version: '60' }],
          traffic_config: { routes: [{ served_entity_name: 'live', traffic_percentage: 100 }] },
        },
      });
    }
    if (path === '/api/2.1/jobs/runs/submit') return Promise.resolve({ run_id: 42 });
    if (path === '/api/2.1/jobs/runs/get') return Promise.resolve({ run_page_url: 'https://run/42' });
    return Promise.resolve({});
  };
  return { request, calls };
}

const deps = (request: MemoryRequest) => ({
  request,
  env: ENV,
  sources: () => Promise.resolve(SOURCES),
  appPrincipal: () => Promise.resolve({ applicationId: 'app-sp' }),
});

describe('starting a model update', () => {
  let db: ReturnType<typeof updatesDb>;
  beforeEach(() => {
    db = updatesDb();
  });

  it("uploads this build's sources to the app's own folder and starts one serverless run as the app", async () => {
    const { request, calls } = workspace();
    const update = await startModelUpdate(
      db.client,
      { requestedBy: 'admin@example.com', kinds: ['memory'] },
      deps(request)
    );
    expect(update).toMatchObject({ status: 'running', runId: '42', runUrl: 'https://run/42', fromVersion: '60' });
    const folder = `/Users/app-sp/player-insights-agent/model-update/${SHA.slice(0, 12)}`;
    const imports = calls.filter((call) => call.path === '/api/2.0/workspace/import');
    expect(imports.map((call) => call.body?.path).sort()).toEqual(
      [
        `${folder}/agent/knowledge/guide.md`,
        `${folder}/agent/model_update.py`,
        `${folder}/update-requirements.txt`,
      ].sort()
    );
    expect(imports.every((call) => call.body?.format === 'RAW' && call.body.overwrite === true)).toBe(true);
    expect(calls.find((call) => call.path === '/api/2.1/jobs/runs/submit')?.body).toEqual(
      runSubmission(folder, 'agent-endpoint', SHA, '1')
    );
  });

  it('runs one update at a time', async () => {
    const { request, calls } = workspace();
    await startModelUpdate(db.client, { requestedBy: 'a', kinds: ['memory'] }, deps(request));
    const second = await startModelUpdate(db.client, { requestedBy: 'b', kinds: ['search'] }, deps(request));
    expect(second.requestedBy).toBe('a');
    expect(calls.filter((call) => call.path === '/api/2.1/jobs/runs/submit')).toHaveLength(1);
  });

  it('says what to do when the app may not update its endpoint, and changes nothing', async () => {
    const { request, calls } = workspace('CAN_QUERY');
    const update = await startModelUpdate(db.client, { requestedBy: 'a', kinds: ['memory'] }, deps(request));
    expect(update).toMatchObject({ status: 'blocked', detail: UPDATE_PERMISSION_MISSING });
    expect(calls.some((call) => call.method === 'POST')).toBe(false);
  });

  it('refuses a build that cannot name the commit its agent code came from', async () => {
    const { request } = workspace();
    const update = await startModelUpdate(
      db.client,
      { requestedBy: 'a', kinds: ['memory'] },
      {
        ...deps(request),
        env: { ...ENV, PLAYER_INSIGHTS_BUILD_SHA: `${SHA}+dirty` },
      }
    );
    expect(update.status).toBe('blocked');
    expect(update.detail).toMatch(/Deploy it from Git/);
  });

  it('records a failure to start in words', async () => {
    const { request } = workspace();
    const update = await startModelUpdate(
      db.client,
      { requestedBy: 'a', kinds: ['memory'] },
      {
        ...deps(request),
        sources: () => Promise.resolve([]),
      }
    );
    expect(update.status).toBe('failed');
    expect(update.detail).toMatch(/does not carry the model update sources/);
  });
});

describe('following a model update', () => {
  it('reads the result line the run printed', async () => {
    const db = updatesDb();
    const { request: base } = workspace();
    await startModelUpdate(db.client, { requestedBy: 'a', kinds: ['memory'] }, deps(base));
    const request: MemoryRequest = ({ path }) => {
      if (path === '/api/2.1/jobs/runs/get') {
        return Promise.resolve({
          state: { life_cycle_state: 'TERMINATED', result_state: 'SUCCESS' },
          tasks: [{ run_id: 43 }],
        });
      }
      if (path === '/api/2.1/jobs/runs/get-output') {
        return Promise.resolve({
          logs: `noise\n${RESULT_PREFIX}{"status":"succeeded","to_version":"61","detail":""}\n`,
        });
      }
      return Promise.resolve({});
    };
    expect(await refreshModelUpdate(db.client, { request })).toMatchObject({ status: 'succeeded', toVersion: '61' });
  });

  it('leaves a run that is still going alone, and reports a run that ended without a result', async () => {
    const db = updatesDb();
    const { request: base } = workspace();
    await startModelUpdate(db.client, { requestedBy: 'a', kinds: ['memory'] }, deps(base));
    const running: MemoryRequest = () => Promise.resolve({ state: { life_cycle_state: 'RUNNING' } });
    expect((await refreshModelUpdate(db.client, { request: running }))?.status).toBe('running');
    const crashed: MemoryRequest = ({ path }) =>
      Promise.resolve(
        path.endsWith('get-output')
          ? { error: 'ModuleNotFoundError: mlflow' }
          : { state: { life_cycle_state: 'INTERNAL_ERROR', result_state: 'FAILED' }, tasks: [{ run_id: 43 }] }
      );
    expect(await refreshModelUpdate(db.client, { request: crashed })).toMatchObject({
      status: 'failed',
      detail: expect.stringContaining('ModuleNotFoundError: mlflow') as string,
    });
  });

  it('parses only a well-formed result line', () => {
    expect(parseResult(`${RESULT_PREFIX}{"status":"rolled_back","to_version":"61","detail":"x"}`)).toEqual({
      status: 'rolled_back',
      toVersion: '61',
      detail: 'x',
    });
    expect(parseResult(`${RESULT_PREFIX}{"status":"weird"}`)).toBeNull();
    expect(parseResult('nothing here')).toBeNull();
  });

  it('gives up on an update whose process died, or whose run cannot be read past its limit', async () => {
    const db = updatesDb();
    const { request: base } = workspace();
    db.rows.push({ id: '1', status: 'starting', requested_by: 'a', kinds: [], detail: '', started_at: new Date(0) });
    const later = { now: () => 20 * 60_000 };
    expect(await refreshModelUpdate(db.client, { request: base, ...later })).toMatchObject({ status: 'failed' });

    await startModelUpdate(db.client, { requestedBy: 'a', kinds: ['memory'] }, deps(base));
    const unreadable: MemoryRequest = () => Promise.reject(new Error('403 not allowed'));
    const started = Date.parse('2026-11-30T20:00:00Z');
    expect((await refreshModelUpdate(db.client, { request: unreadable, now: () => started + 60_000 }))?.status).toBe(
      'running'
    );
    expect(
      await refreshModelUpdate(db.client, { request: unreadable, now: () => started + 6 * 60 * 60_000 })
    ).toMatchObject({ status: 'failed', detail: expect.stringContaining('403 not allowed') as string });
  });

  it('submits with a token tied to the update, so a retried submit cannot start a second run', () => {
    expect(runSubmission('/Users/sp/x', 'ep', SHA, '7')).toMatchObject({
      idempotency_token: 'pia-model-update-7',
      timeout_seconds: 4 * 60 * 60,
    });
  });

  it('starts nothing when it cannot tell whether the served model reads the context', () => {
    expect(needsUpdate({ accepts: null, update: null })).toBe(false);
  });

  it('asks for acceptance only when the model needs an update and none is running', () => {
    expect(needsUpdate({ accepts: false, update: null })).toBe(true);
    expect(needsUpdate({ accepts: true, update: null })).toBe(false);
    expect(needsUpdate({ accepts: false, update: { status: 'running' } as never })).toBe(false);
    expect(needsUpdate({ accepts: false, update: { status: 'failed' } as never })).toBe(true);
  });
});
