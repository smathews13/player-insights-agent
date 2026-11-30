import type { Request } from 'express';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { fakeMemoryDb, fakeMemoryStore } from '../lib/__fixtures__/fake-memory';
import type { ExecutionCredential } from '../lib/execution-credential';
import { MemoryStoreError, type MemoryRequest } from '../lib/managed-memory';
import { forgetMemoryBoundary, memoryRuntime, type MemoryRuntimeDeps } from '../lib/memory-runtime';
import { MEMORY_UNAVAILABLE, setupMemoryRoutes } from './memory-routes';
import type { InsightsAppKit } from './insights-routes';

const credentials = new WeakMap<object, ExecutionCredential>();
vi.mock('../lib/execution-credential', () => ({
  attachedExecution: (req: object) => credentials.get(req),
}));

type Handler = (req: unknown, res: unknown) => Promise<void> | void;
const APP = { userId: '42', applicationId: 'app-client-id' };
const PERSONA = { id: 'persona-1', displayName: 'Label analyst', clientId: 'persona-client' };

function harness(options: { enabled?: boolean; storeExists?: boolean; foreignOwner?: boolean } = {}) {
  const db = fakeMemoryDb();
  const store = fakeMemoryStore('player-insights-agent-memory');
  const state = { enabled: options.enabled ?? true, exists: options.storeExists ?? false };
  const calls: string[] = [];
  const request: MemoryRequest = ({ method, path }) => {
    calls.push(`${method} ${path}`);
    if (method === 'POST' && path === '/api/2.0/agents/memory-stores') {
      state.exists = true;
      return Promise.resolve({ owner_user_id: APP.userId });
    }
    if (path.endsWith('/permissions')) return Promise.resolve({ memory_store_permissions: [] });
    if (method === 'GET' && state.exists) {
      return Promise.resolve({ owner_user_id: options.foreignOwner ? '7' : APP.userId });
    }
    return Promise.reject(new MemoryStoreError('not found', 404));
  };
  const deps: MemoryRuntimeDeps = {
    request,
    env: { DATABRICKS_APP_NAME: 'player-insights-agent' },
    appPrincipal: () => Promise.resolve(APP),
    enabled: () => Promise.resolve(state.enabled),
    client: () => store,
  };
  const handlers = new Map<string, Handler>();
  const app = {
    get: (path: string, handler: Handler) => handlers.set(`GET ${path}`, handler),
    post: (path: string, handler: Handler) => handlers.set(`POST ${path}`, handler),
    put: (path: string, handler: Handler) => handlers.set(`PUT ${path}`, handler),
    delete: (path: string, handler: Handler) => handlers.set(`DELETE ${path}`, handler),
  };
  const appkit = { lakebase: db, server: { extend: (register: (target: typeof app) => void) => register(app) } };
  setupMemoryRoutes(appkit as unknown as InsightsAppKit, { ...deps, applied: () => Promise.resolve(true) });

  async function call(
    method: string,
    path: string,
    req: { email?: string; persona?: boolean; body?: unknown; params?: Record<string, string>; site?: string } = {}
  ) {
    const handler = handlers.get(`${method} ${path}`);
    if (!handler) throw new Error(`no handler for ${method} ${path}`);
    const headers: Record<string, string> = {};
    if (req.email !== undefined) headers['x-forwarded-email'] = req.email;
    if (req.site) headers['sec-fetch-site'] = req.site;
    const request = {
      body: req.body,
      params: req.params ?? {},
      header: (name: string) => headers[name.toLowerCase()],
    };
    if (req.persona) credentials.set(request, { kind: 'assigned_service_principal', token: 't', persona: PERSONA });
    let status = 200;
    let body: unknown;
    const res = {
      status(code: number) {
        status = code;
        return res;
      },
      json(value: unknown) {
        body = value;
        return res;
      },
    };
    await handler(request as unknown as Request, res);
    return { status, body: body as Record<string, unknown> };
  }

  return { db, store, state, calls, call, deps, appkit };
}

const ANA = 'ana@example.test';
const BEN = 'ben@example.test';

beforeEach(() => {
  forgetMemoryBoundary();
  vi.stubEnv('DATABRICKS_APP_NAME', 'player-insights-agent');
});

describe('memory routes', () => {
  it('never creates or reads the store while Memory is off', async () => {
    const h = harness({ enabled: false });
    const listed = await h.call('GET', '/api/memory', { email: ANA });
    expect(listed.body).toMatchObject({ status: 'off', memories: [] });
    expect((await h.call('POST', '/api/memory', { email: ANA, body: { text: 'Prefer bar charts.' } })).status).toBe(
      409
    );
    expect(h.calls).toEqual([]);
  });

  it('creates the store on first use once Memory is on, and saves for the caller only', async () => {
    const h = harness();
    const saved = await h.call('POST', '/api/memory', { email: ANA, body: { text: 'Prefer bar charts.' } });
    expect(saved.status).toBe(201);
    expect(h.calls).toContain('POST /api/2.0/agents/memory-stores');

    const own = await h.call('GET', '/api/memory', { email: ANA });
    expect((own.body.memories as { text: string }[]).map((m) => m.text)).toEqual(['Prefer bar charts.']);
    expect(own.body.scope).toBe('When you ask as yourself');
    expect((await h.call('GET', '/api/memory', { email: BEN })).body.memories).toEqual([]);
    expect((await h.call('GET', '/api/memory', { email: ANA, persona: true })).body).toMatchObject({
      scope: 'While you ask as Label analyst',
      memories: [],
    });
  });

  it('refuses a request that tries to name an actor, and cross-site writes', async () => {
    const h = harness();
    const named = await h.call('POST', '/api/memory', {
      email: ANA,
      body: { text: 'Prefer bar charts.', actor_id: `user:${BEN}|self` },
    });
    expect(named.status).toBe(400);
    const crossSite = await h.call('POST', '/api/memory', { email: ANA, site: 'cross-site', body: { text: 'x y z' } });
    expect(crossSite.status).toBe(403);
    expect(h.store.entries.size).toBe(0);
  });

  it("returns not found for someone else's memory", async () => {
    const h = harness();
    const saved = await h.call('POST', '/api/memory', { email: ANA, body: { text: 'Prefer bar charts.' } });
    const id = saved.body.id as string;
    expect((await h.call('DELETE', '/api/memory/:memoryId', { email: BEN, params: { memoryId: id } })).status).toBe(
      404
    );
    expect((await h.call('DELETE', '/api/memory/:memoryId', { email: ANA, params: { memoryId: id } })).status).toBe(
      200
    );
    expect(h.store.entries.size).toBe(0);
  });

  it('tells the caller a removal is still pending when the store has not confirmed it', async () => {
    const h = harness();
    await h.call('POST', '/api/memory', { email: ANA, body: { text: 'Prefer bar charts.' } });
    h.store.failures.remove = true;
    const cleared = await h.call('DELETE', '/api/memory', { email: ANA });
    expect(cleared).toEqual({ status: 202, body: { removed: 0, pending: 1 } });
  });

  it('lets people remove what they saved after Memory is turned off', async () => {
    const h = harness();
    const saved = await h.call('POST', '/api/memory', { email: ANA, body: { text: 'Prefer bar charts.' } });
    h.state.enabled = false;
    const listed = await h.call('GET', '/api/memory', { email: ANA });
    expect(listed.body.status).toBe('off');
    expect(listed.body.memories).toHaveLength(1);
    const id = saved.body.id as string;
    expect((await h.call('DELETE', '/api/memory/:memoryId', { email: ANA, params: { memoryId: id } })).status).toBe(
      200
    );
  });

  it('turns Memory unavailable when the store belongs to another principal', async () => {
    const h = harness({ storeExists: true, foreignOwner: true });
    const listed = await h.call('GET', '/api/memory', { email: ANA });
    expect(listed.body.status).toBe('unavailable');
    // The reason is logged, not shown: it can carry raw store and identity errors.
    expect(listed.body.detail).toBe(MEMORY_UNAVAILABLE);
    expect((await h.call('POST', '/api/memory', { email: ANA, body: { text: 'Prefer bar charts.' } })).status).toBe(
      409
    );
    expect(h.store.entries.size).toBe(0);
  });

  it('caches a passing store check', async () => {
    const h = harness({ storeExists: true });
    await memoryRuntime(h.appkit as never, h.deps);
    await memoryRuntime(h.appkit as never, h.deps);
    expect(h.calls.filter((c) => c.startsWith('GET')).length).toBe(2);
  });

  it('records recall on or off for the caller', async () => {
    const h = harness();
    expect((await h.call('PUT', '/api/memory/preferences', { email: ANA, body: { recall: false } })).status).toBe(200);
    expect(h.db.preferences.get(ANA)).toBe(false);
    expect((await h.call('GET', '/api/memory', { email: ANA })).body.recall).toBe(false);
    expect((await h.call('GET', '/api/memory', { email: BEN })).body.recall).toBe(true);
  });
});
