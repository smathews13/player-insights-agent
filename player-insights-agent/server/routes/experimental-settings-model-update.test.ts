import { beforeEach, describe, expect, it, vi } from 'vitest';
import type { ModelUpdate, ModelUpdateOverview } from '../lib/model-update';
import { MODEL_UPDATE_REQUIRED, setupExperimentalSettingsRoutes } from './experimental-settings-routes';
import type { InsightsAppKit } from './insights-routes';

const { readSettings, writeSettings } = vi.hoisted(() => ({
  readSettings: vi.fn<(...args: unknown[]) => Promise<unknown>>(),
  writeSettings: vi.fn<(...args: unknown[]) => Promise<unknown>>(),
}));
vi.mock('../lib/experimental-settings-store', () => ({
  readExperimentalSettings: readSettings,
  writeExperimentalSettings: writeSettings,
}));
vi.mock('../lib/admin-roles', () => ({ recordAdminAction: () => Promise.resolve() }));
vi.mock('./insights-routes', () => ({ userEmail: () => 'admin@example.com' }));

type Handler = (req: unknown, res: unknown) => Promise<void>;
const OFF = { settings: { memory: false, search: false, aiGateway: true }, revision: 3 };
const RUNNING: ModelUpdate = {
  id: '1',
  status: 'running',
  requestedBy: 'admin@example.com',
  kinds: ['memory'],
  runId: '42',
  runUrl: null,
  fromVersion: '60',
  toVersion: null,
  detail: '',
  startedAt: '2026-11-30T20:00:00Z',
  finishedAt: null,
};

function harness(overview: ModelUpdateOverview) {
  const handlers = new Map<string, Handler>();
  const app = {
    get: (path: string, handler: Handler) => handlers.set(`GET ${path}`, handler),
    put: (path: string, handler: Handler) => handlers.set(`PUT ${path}`, handler),
  };
  const start = vi.fn(() => Promise.resolve(RUNNING));
  const buildSearch = vi.fn(() => Promise.resolve());
  const appkit = { lakebase: {}, server: { extend: (register: (target: typeof app) => void) => register(app) } };
  setupExperimentalSettingsRoutes(appkit as unknown as InsightsAppKit, {
    overview: () => Promise.resolve(overview),
    start,
    buildSearch,
  });
  const put = async (body: unknown) => {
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
    await handlers.get('PUT /api/admin/experimental-settings')?.({ body }, res);
    return { status, json };
  };
  return { put, start, buildSearch };
}

beforeEach(() => {
  readSettings.mockReset().mockResolvedValue(OFF);
  writeSettings
    .mockReset()
    .mockImplementation((_client, patch) =>
      Promise.resolve({ settings: { ...OFF.settings, ...(patch as object) }, revision: 4 })
    );
});

describe('turning on Agent Memory or Agent Search', () => {
  it('refuses until the administrator accepts the model update, and saves nothing', async () => {
    const { put, start } = harness({ accepts: false, update: null });
    const refused = await put({ revision: 3, patch: { memory: true } });
    expect(refused).toEqual({ status: 409, json: { error: 'model_update_required', detail: MODEL_UPDATE_REQUIRED } });
    expect(writeSettings).not.toHaveBeenCalled();
    expect(start).not.toHaveBeenCalled();
  });

  it('saves and starts the update once accepted, and starts building search', async () => {
    const { put, start, buildSearch } = harness({ accepts: false, update: null });
    const saved = await put({ revision: 3, patch: { memory: true, search: true }, modelUpdate: 'accepted' });
    expect(saved.status).toBe(200);
    expect(saved.json).toMatchObject({ revision: 4, modelUpdate: RUNNING });
    expect(start).toHaveBeenCalledWith(expect.anything(), {
      requestedBy: 'admin@example.com',
      kinds: ['memory', 'search'],
    });
    expect(buildSearch).toHaveBeenCalledTimes(1);
  });

  it('needs no acceptance when the served model already reads it, or an update is already running', async () => {
    for (const overview of [
      { accepts: true, update: null },
      { accepts: false, update: RUNNING },
    ]) {
      const { put, start } = harness(overview);
      const saved = await put({ revision: 3, patch: { search: true } });
      expect(saved.status).toBe(200);
      expect(saved.json).not.toHaveProperty('modelUpdate');
      expect(start).not.toHaveBeenCalled();
    }
  });

  it('turns either off, and changes other switches, without any update', async () => {
    readSettings.mockResolvedValue({ ...OFF, settings: { ...OFF.settings, memory: true } });
    const { put, start } = harness({ accepts: false, update: null });
    expect((await put({ revision: 3, patch: { memory: false, forecasting: true } })).status).toBe(200);
    expect(start).not.toHaveBeenCalled();
  });
});
