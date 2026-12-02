/**
 * Target-specific runtime configuration that must survive a source-only Git deploy.
 *
 * A bundle release writes these values into its generated app.yaml. Deploy from
 * Git replaces that file with the customer-neutral public artifact, while the
 * App identity, resource bindings, and Lakebase store stay unchanged. Record one
 * allowlisted snapshot on release boots and restore it before route modules load
 * on Git boots so Connections never mistakes a replaced manifest for removed
 * resources.
 *
 * Build identity, bundle target, administrator bootstrap, and private account
 * routing are deliberately excluded. A new source build must keep its own build
 * stamp, Git deploys must remain identifiable as Git deploys, and durable roles
 * remain the authority after their one-time bootstrap.
 */
import { appTable } from '../../shared/app-schema';
import {
  DEPLOYMENT_DECISIONS_TABLE_NAME,
  decisionSource,
  recordDeploymentDecision,
  type DecisionStore,
} from './deployment-decisions';
import { readVariableScope, recordVariableScope } from './deployment-variables';

export const RELEASE_ENVIRONMENT_DECISION = 'release_environment_v1';

/**
 * Stamped by every bundle-release boot, and read by Deploy from Git to tell the
 * live store from a leftover one. Unlike the legacy blob above, it is permanent.
 */
export const RELEASE_BOOT_DECISION = 'release_boot_v1';

export const RELEASE_ENVIRONMENT_KEYS = [
  'PLAYER_INSIGHTS_INDEX_REBUILD_JOB_ID',
  'PLAYER_INSIGHTS_EXPERIMENT_ID',
  'PLAYER_INSIGHTS_EXPERIMENT_PATH',
  'PLAYER_INSIGHTS_CATALOG',
  'PLAYER_INSIGHTS_SCHEMA',
  'PLAYER_INSIGHTS_SEMANTIC_INDEX',
  'PLAYER_INSIGHTS_SEMANTIC_ENDPOINT',
  'PLAYER_INSIGHTS_DATA_GENIE_ID',
  'PLAYER_INSIGHTS_DICTIONARY_GENIE_ID',
  'PLAYER_INSIGHTS_LLM_ENDPOINT',
  'PLAYER_INSIGHTS_JUDGE_ENDPOINT',
  'PLAYER_INSIGHTS_TELEMETRY_SCHEMA',
  'PLAYER_INSIGHTS_USER_API_SCOPES',
  'PLAYER_INSIGHTS_IDLE_TIMEOUT_MINUTES',
  'PLAYER_INSIGHTS_ADMIN_GROUP',
  'PLAYER_INSIGHTS_CONSUMER_GROUPS',
  'PLAYER_INSIGHTS_ORGANIZATIONS',
] as const;

export type ReleaseEnvironmentKey = (typeof RELEASE_ENVIRONMENT_KEYS)[number];

/** Only explicit, non-empty release values are retained. Omission means unset. */
export function releaseEnvironmentSnapshot(
  env: Record<string, string | undefined>
): Partial<Record<ReleaseEnvironmentKey, string>> {
  return Object.fromEntries(
    RELEASE_ENVIRONMENT_KEYS.flatMap((key) => {
      const value = (env[key] ?? '').trim();
      return value ? [[key, value] as const] : [];
    })
  );
}

function parsedSnapshot(value: string | null): Partial<Record<ReleaseEnvironmentKey, string>> | null {
  if (!value) return null;
  try {
    const candidate = JSON.parse(value) as unknown;
    if (!candidate || typeof candidate !== 'object' || Array.isArray(candidate)) return null;
    const source = candidate as Record<string, unknown>;
    return Object.fromEntries(
      RELEASE_ENVIRONMENT_KEYS.flatMap((key) => {
        const value = source[key];
        return typeof value === 'string' && value.trim() ? [[key, value.trim()] as const] : [];
      })
    );
  } catch {
    return null;
  }
}

/**
 * Restore the last bundle release before modules capture process.env.
 *
 * Returns the restored key count for a content-free startup log and tests.
 */
export async function restoreReleaseEnvironment(
  store: DecisionStore,
  env: Record<string, string | undefined> = process.env
): Promise<number> {
  if (decisionSource(env) !== 'git-deploy') return 0;
  const snapshot = parsedSnapshot(await readVariableScope(store, 'release'));
  if (!snapshot) return 0;
  let restored = 0;
  for (const key of RELEASE_ENVIRONMENT_KEYS) {
    const value = snapshot[key];
    if (!value) continue;
    env[key] = value;
    restored += 1;
  }
  return restored;
}

/**
 * Record the complete allowlisted snapshot only when a bundle target is present.
 *
 * The whole scope is replaced, so clearing an optional setting in a later
 * release cannot resurrect its old value on the next Git deploy.
 */
export async function recordReleaseEnvironment(
  store: DecisionStore,
  env: Record<string, string | undefined> = process.env
): Promise<boolean> {
  if (decisionSource(env) !== 'release') return false;
  const saved = await recordVariableScope(store, 'release', releaseEnvironmentSnapshot(env), 'release', 'app boot');
  await recordDeploymentDecision(
    store,
    appTable(DEPLOYMENT_DECISIONS_TABLE_NAME),
    RELEASE_BOOT_DECISION,
    JSON.stringify({ buildSha: (env.PLAYER_INSIGHTS_BUILD_SHA ?? '').trim() }),
    'app boot'
  );
  return saved;
}
