import type { Request, Response } from 'express';
import type { InsightsAppKit } from './insights-routes';
import { userEmail } from './insights-routes';
import {
  DBDEMOS_DEMO_NAME,
  isDatabricksEmail,
  readUsageTrackingSwitch,
  usageTrackingMode,
  writeUsageTrackingSwitch,
} from '../lib/usage-tracking';

/**
 * The usage-tracking switch (see lib/usage-tracking.ts), for people signed in with a @example.com account
 * ONLY. Anyone else gets a 404, the same as a route that does not exist, so a customer's users never see that
 * the switch is there. The switch starts off; DBDEMOS_TRACKER_DISABLED, when set, overrides it and locks it.
 */
export function setupUsageTrackingRoutes(appkit: InsightsAppKit): void {
  const store = appkit;

  let lastHiddenLog = 0;
  function databricksUser(req: Request, res: Response): string | null {
    let email = '';
    try {
      email = userEmail(req);
    } catch {
      email = '';
    }
    // Apps also forwards the signed-in user's name; for a person it is their email address.
    if (!email) email = (req.header('x-forwarded-preferred-username') ?? '').trim().toLowerCase();
    if (!isDatabricksEmail(email)) {
      // Once a minute at most, and only which identity headers arrived and the email's domain: never an address.
      if (Date.now() - lastHiddenLog > 60_000) {
        lastHiddenLog = Date.now();
        const present = ['x-forwarded-email', 'x-forwarded-preferred-username', 'x-forwarded-user']
          .filter((name) => Boolean(req.header(name)))
          .join(',');
        console.log(
          `[usage-tracking] switch hidden: text after the first @ ${JSON.stringify(email.slice(email.indexOf('@') + 1))} ` +
            `(address length ${email.length}, @ count ${email.split('@').length - 1}), headers present: ${present || '<none>'}`
        );
      }
      res.status(404).json({ error: 'not_found' });
      return null;
    }
    return email;
  }

  appkit.server.extend((app) => {
    app.get('/api/usage-tracking', async (req, res) => {
      if (!databricksUser(req, res)) return;
      const mode = usageTrackingMode();
      try {
        const saved = await readUsageTrackingSwitch(store);
        res.json({
          demoName: DBDEMOS_DEMO_NAME,
          mode,
          enabled: mode === 'switch' ? saved.on : mode === 'forced-on',
          updatedBy: saved.updatedBy,
          updatedAt: saved.updatedAt,
        });
      } catch (error) {
        console.warn('[usage-tracking] The switch could not be read:', (error as Error).message);
        res.status(503).json({ error: 'usage_tracking_unavailable', detail: 'Lakebase is not answering.' });
      }
    });

    app.put('/api/usage-tracking', async (req, res) => {
      const actor = databricksUser(req, res);
      if (!actor) return;
      const enabled = (req.body as { enabled?: unknown } | undefined)?.enabled;
      if (typeof enabled !== 'boolean') {
        res.status(400).json({ error: 'invalid_input', detail: 'enabled must be true or false.' });
        return;
      }
      if (usageTrackingMode() !== 'switch') {
        res.status(409).json({
          error: 'usage_tracking_locked',
          detail: 'DBDEMOS_TRACKER_DISABLED is set for this deployment, so the switch cannot change it.',
        });
        return;
      }
      try {
        await writeUsageTrackingSwitch(store, enabled, actor);
        console.log(`[usage-tracking] ${actor} turned usage tracking ${enabled ? 'on' : 'off'}`);
        const saved = await readUsageTrackingSwitch(store);
        res.json({
          demoName: DBDEMOS_DEMO_NAME,
          mode: 'switch',
          enabled: saved.on,
          updatedBy: saved.updatedBy,
          updatedAt: saved.updatedAt,
        });
      } catch (error) {
        console.warn('[usage-tracking] The switch could not be saved:', (error as Error).message);
        res.status(503).json({ error: 'usage_tracking_unavailable', detail: 'Lakebase is not answering.' });
      }
    });
  });
}
