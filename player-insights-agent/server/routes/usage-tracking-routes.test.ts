import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { InsightsAppKit } from './insights-routes';
import { setupUsageTrackingRoutes } from './usage-tracking-routes';
import { isDatabricksEmail, usageTrackingMode } from '../lib/usage-tracking';

// No network here: the routes only read and write the switch. The page-view sender is never registered in tests.
const { who, rows } = vi.hoisted(() => ({ who: { email: '' }, rows: new Map<string, string>() }));
vi.mock('./insights-routes', () => ({ userEmail: () => who.email }));
vi.mock('../lib/app-settings', () => ({
  STORED_SETTINGS_TTL_MS: 0,
  readStoredSettings: () =>
    Promise.resolve(
      new Map(
        [...rows].map(([id, value]) => [
          id,
          { resourceId: id, value, intent: 'active', note: '', updatedAt: 'now', updatedBy: 'x@example.com' },
        ])
      )
    ),
  writeStoredSetting: (_store: unknown, setting: { resourceId: string; value: string }) => {
    rows.set(setting.resourceId, setting.value);
    return Promise.resolve(setting);
  },
}));

type Handler = (req: unknown, res: unknown) => Promise<void> | void;

function mount() {
  const handlers = new Map<string, Handler>();
  const app = {
    get: (path: string, handler: Handler) => handlers.set(`GET ${path}`, handler),
    put: (path: string, handler: Handler) => handlers.set(`PUT ${path}`, handler),
  };
  const appkit = { lakebase: {}, server: { extend: (register: (target: typeof app) => void) => register(app) } };
  setupUsageTrackingRoutes(appkit as unknown as InsightsAppKit);
  return async (method: string, body?: unknown, headers: Record<string, string> = {}) => {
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
    await handlers.get(`${method} /api/usage-tracking`)!(
      { body, header: (name: string) => headers[name.toLowerCase()] },
      res
    );
    return { status, body: json as Record<string, unknown> };
  };
}

describe('usage-tracking switch', () => {
  const saved = process.env.DBDEMOS_TRACKER_DISABLED;
  beforeEach(() => {
    rows.clear();
    delete process.env.DBDEMOS_TRACKER_DISABLED;
  });
  afterEach(() => {
    if (saved === undefined) delete process.env.DBDEMOS_TRACKER_DISABLED;
    else process.env.DBDEMOS_TRACKER_DISABLED = saved;
  });

  it('does not exist for anyone without a @example.com account', async () => {
    const call = mount();
    for (const email of ['analyst@fabrikam.example', 'someone@example.com.example.org', '']) {
      who.email = email;
      expect((await call('GET')).status).toBe(404);
      expect((await call('PUT', { enabled: true })).status).toBe(404);
    }
    expect(rows.size).toBe(0);
  });

  it('falls back to the forwarded username when the email header is missing', async () => {
    who.email = '';
    const call = mount();
    expect(
      (await call('GET', undefined, { 'x-forwarded-preferred-username': '<your-username>' })).status
    ).toBe(200);
    expect((await call('GET', undefined, { 'x-forwarded-preferred-username': 'analyst@fabrikam.example' })).status).toBe(
      404
    );
  });

  it('starts off, and a Databricks user can turn it on and off', async () => {
    who.email = '<your-username>';
    const call = mount();
    expect((await call('GET')).body).toMatchObject({
      mode: 'switch',
      enabled: false,
      demoName: 'player-insights-agent-1099',
    });
    expect((await call('PUT', { enabled: true })).body).toMatchObject({ enabled: true });
    expect(rows.get('usage-tracking')).toBe('on');
    expect((await call('PUT', { enabled: false })).body).toMatchObject({ enabled: false });
    expect((await call('PUT', { enabled: 'yes' })).status).toBe(400);
  });

  it('is locked when the deployment sets DBDEMOS_TRACKER_DISABLED', async () => {
    who.email = '<your-username>';
    const call = mount();
    process.env.DBDEMOS_TRACKER_DISABLED = '1';
    expect((await call('GET')).body).toMatchObject({ mode: 'forced-off', enabled: false });
    expect((await call('PUT', { enabled: true })).status).toBe(409);
    process.env.DBDEMOS_TRACKER_DISABLED = '0';
    expect((await call('GET')).body).toMatchObject({ mode: 'forced-on', enabled: true });
    expect(rows.size).toBe(0);
  });

  it('reads the environment and the email strictly', () => {
    expect(usageTrackingMode({})).toBe('switch');
    expect(usageTrackingMode({ DBDEMOS_TRACKER_DISABLED: '1' })).toBe('forced-off');
    expect(usageTrackingMode({ DBDEMOS_TRACKER_DISABLED: '0' })).toBe('forced-on');
    expect(isDatabricksEmail('A.B@example.com')).toBe(true);
    expect(isDatabricksEmail('a@databricks.co')).toBe(false);
    expect(isDatabricksEmail(null)).toBe(false);
    expect(isDatabricksEmail('<your-username>\u200b')).toBe(true);
    expect(isDatabricksEmail(' Example User@example.com\r\n')).toBe(true);
    expect(isDatabricksEmail('a@example.com@evil.example')).toBe(false);
  });
});
