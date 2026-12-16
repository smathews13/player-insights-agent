import { createHash } from 'node:crypto';

/** Statement Execution accepts at most 20 tags with 128-character keys and values. */
export const SQL_QUERY_TAG_LIMIT = 20;
export const SQL_QUERY_TAG_TEXT_LIMIT = 128;
export const PLAYER_INSIGHTS_AGENT_QUERY_TAG = 'Player Insights Agent';
/** Historical Query History value accepted for continuity, never written. */
export const RETIRED_QUERY_TAG = 'Astrolabe';

export function isPlayerInsightsAgentQueryTag(value: string | undefined): boolean {
  return value === PLAYER_INSIGHTS_AGENT_QUERY_TAG || value === RETIRED_QUERY_TAG;
}

/**
 * The app this process serves, as written to the `deployment` tag. Dev and Prod
 * often share a warehouse, and the application tag alone cannot tell their
 * statements apart.
 */
export function sqlDeploymentTagValue(env: NodeJS.ProcessEnv = process.env): string {
  const appName = (env.DATABRICKS_APP_NAME ?? '').trim();
  return appName ? safeSqlTagIdentifier(appName) : '';
}

export interface SqlQueryTag {
  key: string;
  value: string;
}

type SqlQueryAttribution =
  | { surface: 'connections'; tool: 'access_verification'; operation: 'preflight' }
  | { surface: 'admin'; tool: 'admin_access'; operation: 'revoke' }
  | { surface: 'ops'; tool: 'ops_query'; operation: 'diagnostics' }
  | { surface: 'benchmark'; tool: 'genie_result'; operation: 'execute' }
  | { surface: 'declaration'; tool: 'notebook_declaration'; operation: 'read' }
  | { surface: 'telemetry'; tool: 'ops_telemetry'; operation: 'exporter_read' };

interface SqlQueryIdentifiers {
  /** Include only an existing run identifier, never user or SQL content. */
  runId?: string | null;
  /** Include only an existing request/correlation identifier. */
  correlationId?: string | null;
}

const SAFE_IDENTIFIER = /^[A-Za-z0-9_-]+$/;

/**
 * Keep identifiers useful when they already fit the documented tag boundary.
 * Anything else is represented by a stable digest so SQL, emails, table names,
 * or other accidental content can never be copied into Query History.
 */
export function safeSqlTagIdentifier(value: string): string {
  const trimmed = value.trim();
  if (!trimmed) return '';
  if (trimmed.length <= SQL_QUERY_TAG_TEXT_LIMIT && SAFE_IDENTIFIER.test(trimmed)) return trimmed;
  return `id_${createHash('sha256').update(trimmed).digest('hex')}`;
}

/**
 * Query-History attribution shared by every app-side Statement Execution call.
 *
 * The discriminated attribution type intentionally limits callers to stable,
 * non-user-authored labels. Only pre-existing run/correlation IDs are dynamic.
 */
export function sqlQueryTags(input: SqlQueryAttribution & SqlQueryIdentifiers): SqlQueryTag[] {
  const tags: SqlQueryTag[] = [
    { key: 'application', value: PLAYER_INSIGHTS_AGENT_QUERY_TAG },
    { key: 'surface', value: input.surface },
    { key: 'tool', value: input.tool },
    { key: 'operation', value: input.operation },
  ];
  const deployment = sqlDeploymentTagValue();
  const runId = input.runId ? safeSqlTagIdentifier(input.runId) : '';
  const correlationId = input.correlationId ? safeSqlTagIdentifier(input.correlationId) : '';
  if (deployment) tags.push({ key: 'deployment', value: deployment });
  if (runId) tags.push({ key: 'run_id', value: runId });
  if (correlationId) tags.push({ key: 'correlation_id', value: correlationId });
  return tags.slice(0, SQL_QUERY_TAG_LIMIT);
}
