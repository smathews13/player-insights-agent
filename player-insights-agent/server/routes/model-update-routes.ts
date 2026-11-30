/**
 * The agent model update behind Agent Memory and Agent Search, for administrators.
 *
 * Under /api/admin, so the role middleware decides who may call them. Starting
 * an update again requires the same explicit acceptance as turning a feature on.
 */
import { z } from 'zod';
import { needsUpdate, readModelUpdateOverview, startModelUpdate, type ModelUpdateDeps } from '../lib/model-update';
import { userEmail, type InsightsAppKit } from './insights-routes';

const StartBody = z.strictObject({ accepted: z.literal(true) });

export function setupModelUpdateRoutes(appkit: InsightsAppKit, deps: ModelUpdateDeps = {}): void {
  appkit.server.extend((app) => {
    app.get('/api/admin/model-update', async (_req, res) => {
      try {
        res.json(await readModelUpdateOverview(appkit, deps));
      } catch (error) {
        res.status(503).json({ error: 'model_update_unavailable', detail: (error as Error).message });
      }
    });

    app.post('/api/admin/model-update', async (req, res) => {
      if (!StartBody.safeParse(req.body).success) {
        res.status(400).json({
          error: 'model_update_not_accepted',
          detail: 'Starting a model update needs { "accepted": true }.',
        });
        return;
      }
      try {
        const overview = await readModelUpdateOverview(appkit, deps);
        if (!needsUpdate(overview)) {
          res.json(overview);
          return;
        }
        const update = await startModelUpdate(
          appkit,
          { requestedBy: userEmail(req), kinds: ['memory', 'search'] },
          deps
        );
        res.json({ accepts: overview.accepts, update });
      } catch (error) {
        res.status(503).json({ error: 'model_update_unavailable', detail: (error as Error).message });
      }
    });
  });
}
