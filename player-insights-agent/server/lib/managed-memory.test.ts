import { describe, expect, it } from 'vitest';
import {
  MemoryStoreError,
  memoryStoreClient,
  memoryStoreId,
  verifyMemoryStoreBoundary,
  type MemoryRequest,
} from './managed-memory';

const APP = { userId: '42', applicationId: '5b1f0c2e-8d47-4a9b-9e63-2c7a1f04d8b5' };

function api(routes: Record<string, (body?: Record<string, unknown>) => unknown>) {
  const calls: string[] = [];
  const request: MemoryRequest = ({ method, path, body }) => {
    const key = `${method} ${path}`;
    calls.push(key);
    const handler = routes[key];
    if (!handler) return Promise.reject(new MemoryStoreError(`not found: ${key}`, 404));
    try {
      return Promise.resolve(handler(body));
    } catch (error) {
      return Promise.reject(error as Error);
    }
  };
  return { request, calls };
}

const STORE = '/api/2.0/agents/memory-stores/player-insights-agent-memory';

describe('which store a deployment uses', () => {
  it('uses an explicit valid id, or derives one from the app name', () => {
    expect(memoryStoreId({ PLAYER_INSIGHTS_MEMORY_STORE: 'pia-prod-memory' })).toBe('pia-prod-memory');
    expect(memoryStoreId({ PLAYER_INSIGHTS_MEMORY_STORE: 'Bad Store!' })).toBeNull();
    expect(memoryStoreId({ DATABRICKS_APP_NAME: 'player-insights-agent' })).toBe('player-insights-agent-memory');
    expect(memoryStoreId({})).toBeNull();
  });
});

describe('the store boundary', () => {
  const env = { DATABRICKS_APP_NAME: 'player-insights-agent' };

  it('creates a missing store as the app, only when allowed to', async () => {
    const { request, calls } = api({
      [`POST /api/2.0/agents/memory-stores`]: () => ({ owner_user_id: APP.userId }),
      [`GET ${STORE}/permissions`]: () => ({ memory_store_permissions: [] }),
    });
    expect(
      await verifyMemoryStoreBoundary({ request, env, appPrincipal: () => Promise.resolve(APP), create: false })
    ).toMatchObject({
      ok: false,
    });
    expect(calls).not.toContain('POST /api/2.0/agents/memory-stores');
    expect(await verifyMemoryStoreBoundary({ request, env, appPrincipal: () => Promise.resolve(APP) })).toEqual({
      ok: true,
      storeId: 'player-insights-agent-memory',
      created: true,
    });
  });

  it('refuses a store another principal owns', async () => {
    const { request } = api({ [`GET ${STORE}`]: () => ({ owner_user_id: '7' }) });
    const verdict = await verifyMemoryStoreBoundary({ request, env, appPrincipal: () => Promise.resolve(APP) });
    expect(verdict).toMatchObject({ ok: false });
    expect(verdict.ok ? '' : verdict.reason).toContain('belongs to another principal');
  });

  it('refuses a store shared with anybody else, and accepts one only the app holds', async () => {
    const grants: unknown[] = [{ principal: { name: APP.applicationId }, permission: 'WRITE' }];
    const { request } = api({
      [`GET ${STORE}`]: () => ({ owner_user_id: APP.userId }),
      [`GET ${STORE}/permissions`]: () => ({ memory_store_permissions: grants }),
    });
    expect(await verifyMemoryStoreBoundary({ request, env, appPrincipal: () => Promise.resolve(APP) })).toMatchObject({
      ok: true,
    });
    grants.push({ principal: { name: 'someone@example.test' }, permission: 'READ' });
    const verdict = await verifyMemoryStoreBoundary({ request, env, appPrincipal: () => Promise.resolve(APP) });
    expect(verdict.ok ? '' : verdict.reason).toContain('shared with 1 other principal');
  });

  it('fails closed when it cannot confirm who owns the store or who holds grants', async () => {
    const check = async (store: unknown, grants: unknown) => {
      const { request } = api({ [`GET ${STORE}`]: () => store, [`GET ${STORE}/permissions`]: () => grants });
      return verifyMemoryStoreBoundary({ request, env, appPrincipal: () => Promise.resolve(APP) });
    };
    const reason = (verdict: Awaited<ReturnType<typeof check>>) => (verdict.ok ? '' : verdict.reason);
    expect(reason(await check({}, {}))).toContain('does not say who owns it');
    expect(await check({ owner_user_id: Number(APP.userId) }, {})).toMatchObject({ ok: true });
    expect(reason(await check({ owner_user_id: APP.userId }, { access_control_list: [] }))).toContain('unknown shape');
    expect(
      reason(await check({ owner_user_id: APP.userId }, { memory_store_permissions: [{ principal: {} }] }))
    ).toContain('shared with 1 other principal');
    expect(reason(await check({ owner_user_id: APP.userId }, { next_page_token: 'p2' }))).toContain('more grants');
  });
});

describe('the store client', () => {
  const entry = (actor: string, extra: Record<string, unknown> = {}) => ({
    name: `memory-stores/s/entries/${actor}-1`,
    actor_id: actor,
    path: '/preferences/a.md',
    content: `${actor} note`,
    ...extra,
  });

  it('drops search hits for any other actor and any session entry', async () => {
    const { request } = api({
      [`POST ${STORE}/entries:search`]: () => ({
        results: [
          { managed_memory_entry: entry('ana'), score: 0.9 },
          { managed_memory_entry: entry('ben'), score: 0.8 },
          { managed_memory_entry: entry('ana', { session_id: 's1' }), score: 0.7 },
        ],
      }),
    });
    const hits = await memoryStoreClient('player-insights-agent-memory', request).search('ana', 'q', 10, 1000);
    expect(hits.map((hit) => hit.content)).toEqual(['ana note']);
  });

  it('treats removing an already-removed entry as done', async () => {
    const { request } = api({});
    await expect(memoryStoreClient('player-insights-agent-memory', request).remove('gone')).resolves.toBeUndefined();
  });
});
