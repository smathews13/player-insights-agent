import { describe, expect, it, vi } from 'vitest';
import type { InsightsAppKit } from './insights-routes';
import { setupSearchRoutes } from './search-routes';

const { readSearchStatus, runSearchMaintenance } = vi.hoisted(() => ({
  readSearchStatus: vi.fn<(...args: unknown[]) => Promise<unknown>>(),
  runSearchMaintenance: vi.fn<(...args: unknown[]) => Promise<unknown>>(),
}));
vi.mock('../lib/search-runtime', () => ({ readSearchStatus, runSearchMaintenance }));

type Handler = (req: unknown, res: unknown) => Promise<void> | void;
const STATUS = { state: 'ready', engine: 'standard', entries: 3, unreadable: 0, detail: '', builtAt: null };

function harness(accepts: () => Promise<boolean>) {
  const handlers = new Map<string, Handler>();
  const app = {
    get: (path: string, handler: Handler) => handlers.set(`GET ${path}`, handler),
    post: (path: string, handler: Handler) => handlers.set(`POST ${path}`, handler),
  };
  const appkit = { lakebase: {}, server: { extend: (register: (target: typeof app) => void) => register(app) } };
  setupSearchRoutes(appkit as unknown as InsightsAppKit, { accepts });
  return async (method: string, path: string) => {
    let status = 200;
    let body: unknown;
    const res = {
      status: (code: number) => {
        status = code;
        return res;
      },
      json: (value: unknown) => {
        body = value;
        return res;
      },
    };
    await handlers.get(`${method} ${path}`)?.({}, res);
    return { status, body };
  };
}

describe('reference search admin routes', () => {
  it('reports the status and whether the served agent uses references yet', async () => {
    readSearchStatus.mockResolvedValue(STATUS);
    const call = harness(() => Promise.reject(new Error('serving unreachable')));
    expect(await call('GET', '/api/admin/search')).toEqual({ status: 200, body: { ...STATUS, applied: false } });
  });

  it('rebuilds on request and reports a failure as unavailable', async () => {
    runSearchMaintenance.mockResolvedValueOnce(STATUS).mockRejectedValueOnce(new Error('database restarting'));
    const call = harness(() => Promise.resolve(true));
    expect(await call('POST', '/api/admin/search/refresh')).toEqual({
      status: 200,
      body: { ...STATUS, applied: true },
    });
    expect(await call('POST', '/api/admin/search/refresh')).toEqual({
      status: 503,
      body: { error: 'search_unavailable', detail: 'database restarting' },
    });
  });
});
