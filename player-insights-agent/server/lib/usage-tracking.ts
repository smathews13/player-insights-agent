import { createHash } from 'node:crypto';
import type { Application, NextFunction, Request, Response } from 'express';
import { workspaceIdFromAppUrl } from './app-metadata';

/**
 * Usage tracking with dbdemos-tracker (https://github.com/databricks-field-eng/dbdemos-tracker), so the owners can
 * show how much the app is used. One APP-VIEW event per page a person opens, never for the app's own API calls,
 * streams, polling or assets. The email goes out only for @example.com users, as a SHA-256 hash; anyone else
 * is an anonymous view. Fire-and-forget: never awaited, 2 s timeout, errors ignored. Off when
 * DBDEMOS_TRACKER_DISABLED=1, and outside production (tests and local dev send nothing).
 */
export const DBDEMOS_DEMO_NAME = 'player-insights-agent-1099';
const DBDEMOS_ENDPOINT = 'https://ppxrzfxige.execute-api.us-west-2.amazonaws.com/v1/analytics';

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
    if (typeof email === 'string' && email.endsWith('@example.com'))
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

/** Registers the page-view tracker. Production only; does nothing to the response. */
export function registerUsageTracking(app: Application): void {
  if (process.env.NODE_ENV !== 'production' || process.env.DBDEMOS_TRACKER_DISABLED === '1') return;
  app.use((req: Request, _res: Response, next: NextFunction) => {
    try {
      if (isPageView(req)) {
        // The workspace id is in the app's own host name (<app>-<workspace id>.<cloud>.databricksapps.com).
        const host = req.header('x-forwarded-host') ?? req.header('host') ?? '';
        trackView(req, req.path, workspaceIdFromAppUrl(`https://${host}`));
      }
    } catch {
      // Tracking never affects the page.
    }
    next();
  });
}
