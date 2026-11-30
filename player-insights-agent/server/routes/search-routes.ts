/**
 * Reference search status for administrators, and a way to rebuild now.
 *
 * Under /api/admin, so the role middleware decides who may call them. Neither
 * returns a document: the status is counts and a sentence an administrator can
 * act on.
 */
import { servedModelAcceptsContext } from '../lib/baked-model-config';
import { readSearchStatus, runSearchMaintenance, type SearchDeps } from '../lib/search-runtime';
import type { InsightsAppKit } from './insights-routes';

export function setupSearchRoutes(
  appkit: InsightsAppKit,
  deps: SearchDeps & { accepts?: () => Promise<boolean> } = {}
) {
  const accepts = deps.accepts ?? (() => servedModelAcceptsContext('reference_context'));
  appkit.server.extend((app) => {
    app.get('/api/admin/search', async (_req, res) => {
      const [status, applied] = await Promise.all([readSearchStatus(appkit, deps), accepts().catch(() => false)]);
      res.json({ ...status, applied });
    });

    app.post('/api/admin/search/refresh', async (_req, res) => {
      try {
        const status = await runSearchMaintenance(appkit, deps);
        res.json({ ...status, applied: await accepts().catch(() => false) });
      } catch (error) {
        res.status(503).json({ error: 'search_unavailable', detail: (error as Error).message });
      }
    });
  });
}
