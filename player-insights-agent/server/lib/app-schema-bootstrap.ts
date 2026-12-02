import {
  APP_SCHEMA,
  APP_SCHEMA_ENV,
  APP_TARGET_ENV,
  LAKEBASE_ENDPOINT_ENV,
  LEGACY_APP_SCHEMA,
  adoptAppSchema,
} from '../../shared/app-schema';

interface SchemaProbe {
  query(text: string, params?: unknown[]): Promise<{ rows?: Record<string, unknown>[] }>;
}

// Kept in step with release-environment.ts; importing it here would load the
// stores before the schema they bind to is chosen. Only a bundle-release boot
// records as RELEASE_BOOT_ACTOR: Git-deploy recovery and admin saves sign
// these rows with other names, so they cannot make a leftover store look live.
const RELEASE_DECISIONS = ['release_environment_v1', 'release_boot_v1'];
const RELEASE_BOOT_ACTOR = 'app boot';
// Unquoted identifiers fold to lower case, so a mixed-case schema would be
// probed here and then missed by every query the app builds.
const USABLE_SCHEMA = /^[a-z_][a-z0-9_$]*$/;

interface OwnedStore {
  name: string;
  order: number;
  releaseRecordedAt: number;
  lastConversationAt: number;
  conversations: number;
  unreadable: boolean;
}

function timestamp(value: unknown): number {
  if (value === null || value === undefined) return 0;
  const parsed = new Date(value as string | Date).getTime();
  return Number.isFinite(parsed) ? parsed : 0;
}

function quoted(schema: string): string {
  return `"${schema.replace(/"/g, '""')}"`;
}

async function describeStore(lakebase: SchemaProbe, row: Record<string, unknown>, order: number): Promise<OwnedStore> {
  const name = typeof row.nspname === 'string' ? row.nspname.trim() : '';
  const store: OwnedStore = {
    name,
    order,
    releaseRecordedAt: 0,
    lastConversationAt: 0,
    conversations: 0,
    unreadable: false,
  };
  if (row.has_decisions === true) {
    try {
      const { rows } = await lakebase.query(
        `SELECT max(recorded_at) AS at FROM ${quoted(name)}.deployment_decisions
          WHERE decision = ANY($1::text[]) AND recorded_by = $2`,
        [RELEASE_DECISIONS, RELEASE_BOOT_ACTOR]
      );
      store.releaseRecordedAt = timestamp(rows?.[0]?.at);
    } catch {
      store.unreadable = true;
    }
  }
  if (row.has_conversations === true) {
    try {
      const { rows } = await lakebase.query(
        `SELECT count(*)::int AS n, max(updated_at) AS at FROM ${quoted(name)}.conversations`
      );
      store.conversations = Number(rows?.[0]?.n ?? 0) || 0;
      store.lastConversationAt = timestamp(rows?.[0]?.at);
    } catch {
      store.unreadable = true;
    }
  }
  return store;
}

/**
 * Choose the live store when the role owns more than one.
 *
 * A bundle release records its boot in the store it ran against, so the most
 * recent release boot marks the live one. A store left behind by an earlier
 * fallback or a schema move has no such record, or an older one, and is often
 * empty. Without any record, the store with the most conversations wins, then
 * the most recent, then the oldest. If any store could not be read, the
 * evidence is incomplete and the oldest wins, as it always did.
 */
function liveStore(stores: OwnedStore[]): OwnedStore | undefined {
  if (stores.some((store) => store.unreadable)) return [...stores].sort((a, b) => a.order - b.order)[0];
  return [...stores].sort(
    (a, b) =>
      b.releaseRecordedAt - a.releaseRecordedAt ||
      b.conversations - a.conversations ||
      b.lastConversationAt - a.lastConversationAt ||
      a.order - b.order
  )[0];
}

/**
 * Find an existing Player Insights Agent store owned by the unchanged Postgres role.
 *
 * Deploy from Git replaces app.yaml but does not replace the App or its service
 * principal. A bundle-specific schema name therefore disappears from the
 * environment even though the same role still owns the same tables.
 */
export async function preserveOwnedAppSchema(
  lakebase: SchemaProbe,
  env: Record<string, string | undefined> = process.env as Record<string, string | undefined>
): Promise<string> {
  const target = (env[APP_TARGET_ENV] ?? '').trim();
  const endpoint = (env[LAKEBASE_ENDPOINT_ENV] ?? '').trim();
  const authored = (env[APP_SCHEMA_ENV] ?? '').trim();
  const sourceGitDeploy = !target && Boolean(endpoint) && (!authored || authored === LEGACY_APP_SCHEMA);
  if (!sourceGitDeploy) return APP_SCHEMA;

  try {
    const result = await lakebase.query(`
      SELECT n.nspname,
             bool_or(c.relname = 'deployment_decisions') AS has_decisions,
             bool_or(c.relname = 'conversations') AS has_conversations
      FROM pg_namespace n
      JOIN pg_class c ON c.relnamespace = n.oid
      WHERE pg_get_userbyid(n.nspowner) = current_user
        AND c.relkind IN ('r', 'p')
        AND c.relname IN ('conversations', 'messages', 'admin_roles', 'deployment_decisions')
      GROUP BY n.oid, n.nspname
      HAVING count(DISTINCT c.relname) FILTER (WHERE c.relname <> 'deployment_decisions') >= 2
      ORDER BY n.oid ASC`);
    const rows = (result.rows ?? []).filter(
      (row) => typeof row.nspname === 'string' && USABLE_SCHEMA.test(row.nspname.trim())
    );
    const stores =
      rows.length > 1
        ? await Promise.all(rows.map((row, order) => describeStore(lakebase, row, order)))
        : rows.map((row, order) => ({
            name: String(row.nspname).trim(),
            order,
            releaseRecordedAt: 0,
            lastConversationAt: 0,
            conversations: 0,
            unreadable: false,
          }));
    const existing = liveStore(stores);
    if (existing) {
      const adopted = adoptAppSchema(existing.name);
      const passedOver = stores.filter((store) => store !== existing).map((store) => store.name);
      console.warn(
        `[lakebase] Deploy from Git preserved the app-owned ${adopted} schema discovered under ` +
          'the unchanged service principal, so stored history and roles remain in use.' +
          (passedOver.length
            ? (stores.some((store) => store.unreadable)
                ? ' Another owned store could not be read, so the oldest was kept;'
                : ' It holds the latest release record or activity;') +
              ` ${passedOver.join(', ')} ${passedOver.length === 1 ? 'was' : 'were'} left untouched.`
            : '')
      );
      return adopted;
    }
  } catch (error) {
    console.warn(
      '[lakebase] Could not discover an existing app-owned schema before startup; using the ' +
        `${APP_SCHEMA} Git-deploy default. ${(error as Error).message}`
    );
  }
  return APP_SCHEMA;
}
