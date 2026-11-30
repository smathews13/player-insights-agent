import { describe, expect, it, vi } from 'vitest';
import { isAdminRoute } from '../lib/admin-roles';
import type { InsightsAppKit } from './insights-routes';
import { setupModelUpdateRoutes } from './model-update-routes';

const { overview, start } = vi.hoisted(() => ({
  overview: vi.fn<(...args: unknown[]) => Promise<unknown>>(),
  start: vi.fn<(...args: unknown[]) => Promise<unknown>>(),
}));
vi.mock('../lib/model-update', () => ({
  readModelUpdateOverview: overview,
  startModelUpdate: start,
  needsUpdate: (value: { accepts: boolean; update: { status: string } | null }) =>
    !value.accepts && value.update?.status !== 'running',
}));
vi.mock('./insights-routes', () => ({ userEmail: () => 'admin@example.com' }));

type Handler = (req: unknown, res: unknown) => Promise<void>;

function call(method: 'GET' | 'POST', body?: unknown) {
  const handlers = new Map<string, Handler>();
  const app = {
    get: (path: string, handler: Handler) => handlers.set(`GET ${path}`, handler),
    post: (path: string, handler: Handler) => handlers.set(`POST ${path}`, handler),
  };
  const appkit = { lakebase: {}, server: { extend: (register: (target: typeof app) => void) => register(app) } };
  setupModelUpdateRoutes(appkit as unknown as InsightsAppKit);
  let status = 200;
  let json: unknown;
  const res = {
    status: (code: number) => {
      status = code;
      return res;
    },
    json: (value: unknown) => {
      json = value;
      return res;
    },
  };
  return handlers.get(`${method} /api/admin/model-update`)!({ body }, res).then(() => ({ status, json }));
}

describe('model update routes', () => {
  it('are administrator routes', () => {
    expect(isAdminRoute('/api/admin/model-update')).toBe(true);
  });

  it('start again only with explicit acceptance, and only when the model still needs it', async () => {
    overview.mockResolvedValue({ accepts: false, update: { status: 'failed' } });
    start.mockResolvedValue({ status: 'running' });
    expect((await call('POST', {})).status).toBe(400);
    expect(start).not.toHaveBeenCalled();
    expect(await call('POST', { accepted: true })).toEqual({
      status: 200,
      json: { accepts: false, update: { status: 'running' } },
    });
    expect(start).toHaveBeenCalledWith(
      expect.anything(),
      { requestedBy: 'admin@example.com', kinds: ['memory', 'search'] },
      {}
    );

    start.mockClear();
    overview.mockResolvedValue({ accepts: true, update: null });
    expect((await call('POST', { accepted: true })).json).toEqual({ accepts: true, update: null });
    expect(start).not.toHaveBeenCalled();
  });
});
