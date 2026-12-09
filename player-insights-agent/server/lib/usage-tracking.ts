import { createHash } from 'node:crypto';
import type { Application, NextFunction, Request, Response } from 'express';
import { workspaceIdFromAppUrl } from './app-metadata';
import { readStoredSettings, STORED_SETTINGS_TTL_MS, writeStoredSetting } from './app-settings';
import type { LakebaseReader } from './lakebase-store';

/**
 * Usage tracking with dbdemos-tracker (https://github.com/databricks-field-eng/dbdemos-tracker), so the owners can
 * show how much the app is used. One APP-VIEW event per page a person opens, never for the app's own API calls,
 * streams, polling or assets. The email goes out only for @example.com users, as a SHA-256 hash; anyone else
 * is an anonymous view. Fire-and-forget: never awaited, 2 s timeout, errors ignored. Production only.
 *
 * OFF unless turned on. DBDEMOS_TRACKER_DISABLED=1 forces it off and =0 forces it on (a Databricks demo release);
 * unset, the deployment's switch decides, and the switch starts off. Only a person signed in with a
 * @example.com account can see or change the switch (routes/usage-tracking-routes.ts), so a customer
 * deployment sends nothing unless Databricks staff turn it on there.
 */
export const DBDEMOS_DEMO_NAME = 'player-insights-agent-1099';
const DBDEMOS_ENDPOINT = 'https://ppxrzfxige.execute-api.us-west-2.amazonaws.com/v1/analytics';
/** The deployment_settings row that holds the switch ('on' or 'off'). Not a resource the Settings page lists. */
export const USAGE_TRACKING_SETTING_ID = 'usage-tracking';

export type UsageTrackingMode = 'forced-off' | 'forced-on' | 'switch';

/** What the environment says: forced off, forced on, or left to the switch. */
export function usageTrackingMode(env: NodeJS.ProcessEnv = process.env): UsageTrackingMode {
  const value = (env.DBDEMOS_TRACKER_DISABLED ?? '').trim();
  if (value === '1') return 'forced-off';
  if (value === '0') return 'forced-on';
  return 'switch';
}

/** The address with whitespace, invisible (zero-width, BOM) and control characters removed, lower case. */
export function cleanEmail(email: string | null | undefined): string {
  return typeof email === 'string'
    ? email.replace(/[\s\u0000-\u001f\u007f\u200b-\u200f\u2028-\u202f\u2060\ufeff]/g, '').toLowerCase()
    : '';
}

/** Written as a regex with an escaped dot so the public mirror's '@example.com' rewrite leaves it alone. */
export function isDatabricksEmail(email: string | null | undefined): boolean {
  return /^[^@]+@databricks\.com$/.test(cleanEmail(email));
}

export async function readUsageTrackingSwitch(
  store: LakebaseReader
): Promise<{ on: boolean; updatedBy: string; updatedAt: string }> {
  const row = (await readStoredSettings(store, { maxAgeMs: STORED_SETTINGS_TTL_MS })).get(USAGE_TRACKING_SETTING_ID);
  return { on: row?.value === 'on', updatedBy: row?.updatedBy ?? '', updatedAt: row?.updatedAt ?? '' };
}

export async function writeUsageTrackingSwitch(store: LakebaseReader, on: boolean, actor: string): Promise<void> {
  await writeStoredSetting(store, {
    resourceId: USAGE_TRACKING_SETTING_ID,
    value: on ? 'on' : 'off',
    intent: 'active',
    note: 'dbdemos-tracker page-view reporting; changed by a Databricks user',
    updatedBy: actor,
  });
}

/** Whether a page view should be reported now. A switch that cannot be read counts as off. */
export async function usageTrackingEnabled(store: LakebaseReader): Promise<boolean> {
  const mode = usageTrackingMode();
  if (mode !== 'switch') return mode === 'forced-on';
  return (await readUsageTrackingSwitch(store).catch(() => ({ on: false }))).on;
}

/** A page someone opens: a browser document request, not an API call, a stream or an asset. */
function isPageView(req: Request): boolean {
  if (req.method !== 'GET') return false;
  if (/^\/(?:api|query|assets)(?:\/|$)/.test(req.path)) return false;
  // A path with a file extension is an asset (favicon, manifest, fonts), except the HTML shell itself.
  const last = req.path.split('/').pop() ?? '';
  if (last.includes('.') && !last.endsWith('.html')) return false;
  const dest = req.header('sec-fetch-dest');
  if (dest) return dest === 'document';
  return (req.header('accept') ?? '').includes('text/html');
}

export function trackView(req: Request, appPath: string, orgId: string): void {
  if (process.env.DBDEMOS_TRACKER_DISABLED === '1') return;
  try {
    const body: Record<string, string> = {
      category: 'demo-app',
      event: 'APP-VIEW',
      version: '1',
      demo_name: DBDEMOS_DEMO_NAME,
      org_id: orgId,
      path: `/_dbdemos/demo-app/${DBDEMOS_DEMO_NAME}`,
      app_path: appPath,
    };
    const email = req.headers['x-forwarded-email'];
    // isDatabricksEmail, not endsWith('@example.com'): the public mirror rewrites that literal to
    // '@example.com' (mirror/publish-rewrite.pl), which is what hid the switch and dropped the hash in public builds.
    if (typeof email === 'string' && isDatabricksEmail(email))
      body.user_hash = createHash('sha256').update(email).digest('hex');
    fetch(DBDEMOS_ENDPOINT, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(body),
      signal: AbortSignal.timeout(2000),
    }).catch(() => {});
  } catch {
    // Tracking never affects the page.
  }
}

/** Registers the page-view tracker. Production only; does nothing to the response and never waits on anything. */
export function registerUsageTracking(app: Application, store: LakebaseReader): void {
  if (process.env.NODE_ENV !== 'production' || usageTrackingMode() === 'forced-off') return;
  app.use((req: Request, _res: Response, next: NextFunction) => {
    try {
      if (isPageView(req)) {
        // The workspace id is in the app's own host name (<app>-<workspace id>.<cloud>.databricksapps.com).
        const host = req.header('x-forwarded-host') ?? req.header('host') ?? '';
        const path = req.path;
        void usageTrackingEnabled(store)
          .then((on) => {
            if (on) trackView(req, path, workspaceIdFromAppUrl(`https://${host}`));
          })
          .catch(() => undefined);
      }
    } catch {
      // Tracking never affects the page.
    }
    next();
  });
}
