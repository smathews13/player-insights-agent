import { z } from 'zod';
import { ExperimentalSettingsPatchSchema } from '../../shared/experimental-settings';
import { recordAdminAction } from '../lib/admin-roles';
import { readExperimentalSettings, writeExperimentalSettings } from '../lib/experimental-settings-store';
import {
  needsUpdate,
  readModelUpdateOverview,
  startModelUpdate,
  type ModelUpdate,
  type ModelUpdateOverview,
} from '../lib/model-update';
import { runSearchMaintenance } from '../lib/search-runtime';
import { SettingsRevisionConflict } from '../lib/versioned-settings-store';
import { userEmail, type InsightsAppKit } from './insights-routes';

const ExperimentalSettingsWrite = z.strictObject({
  revision: z.number().int().nonnegative(),
  patch: ExperimentalSettingsPatchSchema,
  /** The administrator accepted the model update that turning on Agent Memory or Agent Search runs. */
  modelUpdate: z.literal('accepted').optional(),
});

const CONTEXT_FEATURES = ['memory', 'search'] as const;

export const MODEL_UPDATE_REQUIRED =
  'Turning on Agent Memory or Agent Search updates the agent model, and that update has to be accepted first.';

export interface ExperimentalSettingsRouteDeps {
  overview?: (appkit: InsightsAppKit) => Promise<ModelUpdateOverview>;
  start?: (appkit: InsightsAppKit, input: { requestedBy: string; kinds: string[] }) => Promise<ModelUpdate>;
  buildSearch?: (appkit: InsightsAppKit) => Promise<unknown>;
}

export function setupExperimentalSettingsRoutes(
  appkit: InsightsAppKit,
  deps: ExperimentalSettingsRouteDeps = {}
): void {
  const overview = deps.overview ?? ((target: InsightsAppKit) => readModelUpdateOverview(target));
  const start = deps.start ?? ((target: InsightsAppKit, input) => startModelUpdate(target, input));
  const buildSearch = deps.buildSearch ?? ((target: InsightsAppKit) => runSearchMaintenance(target));
  appkit.server.extend((app) => {
    app.get('/api/experimental-settings', async (_req, res) => {
      try {
        res.json(await readExperimentalSettings(appkit, { maxAgeMs: 0 }));
      } catch (error) {
        res.status(503).json({
          error: 'experimental_settings_store_unavailable',
          detail: `Experimental settings could not be read from Lakebase: ${(error as Error).message}`,
        });
      }
    });

    app.put('/api/admin/experimental-settings', async (req, res) => {
      const parsed = ExperimentalSettingsWrite.safeParse(req.body);
      if (!parsed.success) {
        res.status(400).json({ error: 'invalid_experimental_settings', detail: parsed.error.message });
        return;
      }
      const actor = userEmail(req);
      let turningOn: string[] = [];
      let update: ModelUpdateOverview | null = null;
      try {
        const before = await readExperimentalSettings(appkit, { maxAgeMs: 0 });
        turningOn = CONTEXT_FEATURES.filter((key) => parsed.data.patch[key] === true && !before.settings[key]);
        if (turningOn.length > 0) update = await overview(appkit);
      } catch (error) {
        res.status(503).json({
          error: 'experimental_settings_store_unavailable',
          detail: `The settings were not saved: ${(error as Error).message}`,
        });
        return;
      }
      const runsUpdate = update !== null && needsUpdate(update);
      if (runsUpdate && parsed.data.modelUpdate !== 'accepted') {
        res.status(409).json({ error: 'model_update_required', detail: MODEL_UPDATE_REQUIRED });
        return;
      }
      let document: Awaited<ReturnType<typeof writeExperimentalSettings>>;
      try {
        document = await writeExperimentalSettings(appkit, parsed.data.patch, parsed.data.revision, actor);
      } catch (error) {
        const conflict = error instanceof SettingsRevisionConflict;
        res.status(conflict ? 409 : 503).json({
          error: conflict ? 'experimental_settings_conflict' : 'experimental_settings_store_unavailable',
          detail: conflict ? error.message : `The settings were not saved: ${(error as Error).message}`,
        });
        return;
      }
      try {
        await recordAdminAction(appkit.lakebase, {
          actor,
          action: 'experimental-settings-updated',
          subject: 'experimental-settings',
          detail: runsUpdate
            ? `Updated deployment-wide experimental feature visibility and accepted a model update for ${turningOn.join(' and ')}.`
            : 'Updated deployment-wide experimental feature visibility.',
        });
      } catch (error) {
        console.warn('[experimental-settings] Saved settings, but could not write the admin audit row:', error);
      }
      if (turningOn.includes('search')) {
        void buildSearch(appkit).catch((error: unknown) => {
          console.warn('[experimental-settings] Agent Search could not start building yet:', error);
        });
      }
      if (!runsUpdate) {
        res.json(document);
        return;
      }
      const modelUpdate = await start(appkit, { requestedBy: actor, kinds: turningOn }).catch(
        (error: unknown): ModelUpdate | null => {
          console.warn('[experimental-settings] Saved settings, but the model update did not start:', error);
          return null;
        }
      );
      res.json({ ...document, modelUpdate });
    });
  });
}
