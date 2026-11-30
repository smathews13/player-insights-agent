/**
 * The model update an administrator accepts when turning on Agent Memory or
 * Agent Search.
 *
 * The served model only uses saved preferences and table references from the
 * version that declares it reads them. When it does not yet, the app updates
 * it, as the app's own service principal, with no laptop and no notebook:
 *
 *   1. the agent sources this app was built from (shipped in the deploy
 *      artifact under model-update/) are uploaded to the app's own workspace
 *      folder, which only the app and workspace admins can change;
 *   2. one serverless run of agent/model_update.py logs a new version with the
 *      served version's settings, deploys it, waits for the traffic switch,
 *      checks it still runs as the person asking, and rolls back if not;
 *   3. this module tracks the run and records what happened, in words.
 *
 * One update at a time per deployment. Turning a feature off needs no update.
 */
import { readdir, readFile } from 'node:fs/promises';
import path from 'node:path';
import { appTable } from '../../shared/app-schema';
import { forgetBakedModelConfig, servedModelContextSupport } from './baked-model-config';
import type { LakebaseReader } from './lakebase-store';
import { appMemoryRequest, readAppPrincipal, type MemoryRequest } from './managed-memory';

export const MODEL_UPDATES = appTable('model_updates');
export const MODEL_UPDATE_SOURCE_DIR = 'model-update';
export const MODEL_UPDATE_REQUIREMENTS = 'update-requirements.txt';
export const RESULT_PREFIX = 'PIA_MODEL_UPDATE ';
export const POLL_EVERY_MS = 30_000;
/** A row still starting after this lost its process mid-upload. */
const STARTING_STALE_MS = 15 * 60_000;
/** The run's own limit, plus a margin; a run unreadable past this is given up on. */
export const RUN_TIMEOUT_S = 4 * 60 * 60;
const RUNNING_STALE_MS = (RUN_TIMEOUT_S + 60 * 60) * 1000;
const REQUEST_TIMEOUT_MS = 60_000;

export type ModelUpdateStatus = 'starting' | 'running' | 'succeeded' | 'failed' | 'rolled_back' | 'blocked';

export interface ModelUpdate {
  id: string;
  status: ModelUpdateStatus;
  requestedBy: string;
  kinds: string[];
  runId: string | null;
  runUrl: string | null;
  fromVersion: string | null;
  toVersion: string | null;
  detail: string;
  startedAt: string;
  finishedAt: string | null;
}

export interface ModelUpdateOverview {
  /** Whether the served version reads saved preferences and table references; null when it cannot be told. */
  accepts: boolean | null;
  update: ModelUpdate | null;
}

export interface SourceFile {
  relative: string;
  content: Buffer;
}

export interface ModelUpdateDeps {
  request?: MemoryRequest;
  env?: NodeJS.ProcessEnv;
  sources?: () => Promise<SourceFile[]>;
  appPrincipal?: () => Promise<{ applicationId: string }>;
  accepts?: () => Promise<boolean | null>;
  now?: () => number;
}

type Db = LakebaseReader['lakebase'];

export const UPDATE_PERMISSION_MISSING =
  'The app cannot update its agent model yet. Run the upgrade notebook once: it gives the app permission to ' +
  'update its serving endpoint and model. Then choose Update the agent model now.';

const TERMINAL: readonly ModelUpdateStatus[] = ['succeeded', 'failed', 'rolled_back', 'blocked'];

function message(error: unknown): string {
  return (error as Error)?.message ?? String(error);
}

function record(value: unknown): Record<string, unknown> {
  return value && typeof value === 'object' && !Array.isArray(value) ? (value as Record<string, unknown>) : {};
}

function text(value: unknown): string {
  return typeof value === 'string' ? value : typeof value === 'number' ? String(value) : '';
}

let tableReady: Db | null = null;

async function ensureTable(db: Db): Promise<void> {
  if (tableReady === db) return;
  await db.query(`CREATE TABLE IF NOT EXISTS ${MODEL_UPDATES} (
    id BIGSERIAL PRIMARY KEY,
    status TEXT NOT NULL,
    requested_by TEXT NOT NULL,
    kinds TEXT[] NOT NULL DEFAULT '{}',
    run_id TEXT,
    run_url TEXT,
    from_version TEXT,
    to_version TEXT,
    detail TEXT NOT NULL DEFAULT '',
    started_at TIMESTAMPTZ NOT NULL DEFAULT now(),
    finished_at TIMESTAMPTZ
  )`);
  // At most one update in flight, enforced by the database rather than by a read-then-write.
  await db.query(
    `CREATE UNIQUE INDEX IF NOT EXISTS model_updates_one_in_flight ON ${MODEL_UPDATES} ((true))
      WHERE status IN ('starting', 'running')`
  );
  tableReady = db;
}

function iso(value: unknown): string | null {
  if (value instanceof Date) return value.toISOString();
  return typeof value === 'string' && value ? value : null;
}

function fromRow(row: Record<string, unknown>): ModelUpdate {
  return {
    id: text(row.id),
    status: text(row.status) as ModelUpdateStatus,
    requestedBy: text(row.requested_by),
    kinds: Array.isArray(row.kinds) ? row.kinds.map(String) : [],
    runId: text(row.run_id) || null,
    runUrl: text(row.run_url) || null,
    fromVersion: text(row.from_version) || null,
    toVersion: text(row.to_version) || null,
    detail: text(row.detail),
    startedAt: iso(row.started_at) ?? '',
    finishedAt: iso(row.finished_at),
  };
}

export async function latestModelUpdate(db: Db): Promise<ModelUpdate | null> {
  await ensureTable(db);
  const { rows } = await db.query(`SELECT * FROM ${MODEL_UPDATES} ORDER BY id DESC LIMIT 1`);
  return rows[0] ? fromRow(rows[0]) : null;
}

async function finish(
  db: Db,
  id: string,
  status: ModelUpdateStatus,
  fields: { detail?: string; toVersion?: string | null; fromVersion?: string | null } = {}
): Promise<void> {
  await db.query(
    `UPDATE ${MODEL_UPDATES} SET status = $2, detail = COALESCE($3, detail),
       to_version = COALESCE($4, to_version), from_version = COALESCE($5, from_version),
       finished_at = CASE WHEN $2 IN ('succeeded', 'failed', 'rolled_back', 'blocked') THEN now() ELSE finished_at END
     WHERE id = $1 AND status IN ('starting', 'running')`,
    [id, status, fields.detail ?? null, fields.toVersion ?? null, fields.fromVersion ?? null]
  );
}

/** Every file under the shipped model-update folder. */
export async function shippedSources(
  root = path.resolve(process.cwd(), MODEL_UPDATE_SOURCE_DIR)
): Promise<SourceFile[]> {
  const files: SourceFile[] = [];
  const walk = async (directory: string) => {
    for (const entry of await readdir(directory, { withFileTypes: true })) {
      const full = path.join(directory, entry.name);
      if (entry.isDirectory()) await walk(full);
      else if (entry.isFile())
        files.push({ relative: path.relative(root, full).split(path.sep).join('/'), content: await readFile(full) });
    }
  };
  await walk(root);
  return files;
}

interface Prepared {
  endpoint: string;
  buildSha: string;
  fromVersion: string | null;
}

/** What stands between this deployment and an update, as an administrator would fix it. */
async function prerequisites(request: MemoryRequest, env: NodeJS.ProcessEnv): Promise<Prepared | string> {
  const endpoint = (env.DATABRICKS_SERVING_ENDPOINT_NAME ?? '').trim();
  if (!endpoint) return 'This app is not bound to a serving endpoint, so there is no agent model to update.';
  const buildSha = (env.PLAYER_INSIGHTS_BUILD_SHA ?? '').trim();
  if (!/^[0-9a-f]{40}$/.test(buildSha)) {
    return 'This app build does not record the commit it came from, so it cannot ship matching agent code. Deploy it from Git.';
  }
  let served: Record<string, unknown>;
  try {
    served = record(
      await request({ method: 'GET', path: `/api/2.0/serving-endpoints/${encodeURIComponent(endpoint)}` })
    );
  } catch (error) {
    return `The app could not read its serving endpoint: ${message(error)}`;
  }
  if (served.permission_level !== 'CAN_MANAGE') return UPDATE_PERMISSION_MISSING;
  const routes = (record(record(served.config).traffic_config).routes as unknown[] | undefined) ?? [];
  const entities = (record(served.config).served_entities as unknown[] | undefined) ?? [];
  const live = routes.map(record).find((route) => Number(route.traffic_percentage) === 100);
  const entity = entities.map(record).find((candidate) => candidate.name === live?.served_entity_name);
  return { endpoint, buildSha, fromVersion: text(entity?.entity_version) || null };
}

async function upload(request: MemoryRequest, directory: string, files: SourceFile[]): Promise<void> {
  const folders = new Set<string>([directory]);
  for (const file of files) {
    const parts = file.relative.split('/').slice(0, -1);
    for (let depth = 1; depth <= parts.length; depth += 1)
      folders.add(`${directory}/${parts.slice(0, depth).join('/')}`);
  }
  for (const folder of [...folders].sort()) {
    await request({ method: 'POST', path: '/api/2.0/workspace/mkdirs', body: { path: folder } });
  }
  const queue = [...files];
  const worker = async () => {
    for (let file = queue.shift(); file; file = queue.shift()) {
      const body = {
        path: `${directory}/${file.relative}`,
        format: 'RAW',
        overwrite: true,
        content: file.content.toString('base64'),
      };
      for (let attempt = 1; ; attempt += 1) {
        try {
          await request({ method: 'POST', path: '/api/2.0/workspace/import', body, timeoutMs: REQUEST_TIMEOUT_MS });
          break;
        } catch (error) {
          if (attempt >= 3) throw error;
          await new Promise((resolve) => setTimeout(resolve, 500 * attempt));
        }
      }
    }
  };
  await Promise.all(Array.from({ length: 6 }, worker));
}

export function runSubmission(
  directory: string,
  endpoint: string,
  buildSha: string,
  updateId: string
): Record<string, unknown> {
  const workspace = `/Workspace${directory}`;
  return {
    run_name: 'Player Insights Agent model update',
    // A submit retried after a timeout finds the run it already started instead of starting another.
    idempotency_token: `pia-model-update-${updateId}`,
    timeout_seconds: RUN_TIMEOUT_S,
    tasks: [
      {
        task_key: 'model_update',
        spark_python_task: {
          python_file: `${workspace}/agent/model_update.py`,
          parameters: ['--endpoint', endpoint, '--build-sha', buildSha],
        },
        environment_key: 'model_update',
      },
    ],
    environments: [
      {
        environment_key: 'model_update',
        spec: { environment_version: '3', dependencies: [`-r ${workspace}/${MODEL_UPDATE_REQUIREMENTS}`] },
      },
    ],
  };
}

/**
 * Start an update unless one is already running. Returns what was recorded;
 * never throws for a reason an administrator should read.
 */
export async function startModelUpdate(
  client: LakebaseReader,
  input: { requestedBy: string; kinds: string[] },
  deps: ModelUpdateDeps = {}
): Promise<ModelUpdate> {
  const db = client.lakebase;
  const request = deps.request ?? appMemoryRequest;
  await ensureTable(db);
  // Settles a stale in-flight row first, so a lost one cannot block every later update.
  await refreshModelUpdate(client, deps).catch(() => null);
  const inserted = await db.query(
    `INSERT INTO ${MODEL_UPDATES} (status, requested_by, kinds) VALUES ('starting', $1, $2::text[])
     ON CONFLICT DO NOTHING RETURNING *`,
    [input.requestedBy, input.kinds]
  );
  if (!inserted.rows[0]) return (await latestModelUpdate(db)) as ModelUpdate;
  const id = text(inserted.rows[0].id);
  try {
    const ready = await prerequisites(request, deps.env ?? process.env);
    if (typeof ready === 'string') {
      await finish(db, id, 'blocked', { detail: ready });
      return (await latestModelUpdate(db)) as ModelUpdate;
    }
    const { applicationId } = await (deps.appPrincipal ?? (() => readAppPrincipal(request)))();
    if (!applicationId) throw new Error('the app could not read its own service principal id');
    const directory = `/Users/${applicationId}/player-insights-agent/model-update/${ready.buildSha.slice(0, 12)}`;
    const files = await (deps.sources ?? (() => shippedSources()))();
    if (!files.some((file) => file.relative === 'agent/model_update.py')) {
      throw new Error('this app build does not carry the model update sources; deploy it from Git again');
    }
    await upload(request, directory, files);
    const submission = runSubmission(directory, ready.endpoint, ready.buildSha, id);
    let submitted: Record<string, unknown> = {};
    for (let attempt = 1; ; attempt += 1) {
      try {
        submitted = record(
          await request({
            method: 'POST',
            path: '/api/2.1/jobs/runs/submit',
            body: submission,
            timeoutMs: REQUEST_TIMEOUT_MS,
          })
        );
        break;
      } catch (error) {
        if (attempt >= 3) throw error;
      }
    }
    const runId = text(submitted.run_id);
    if (!runId) throw new Error('the job service accepted the run but returned no run id');
    let runUrl: string | null = null;
    try {
      runUrl =
        text(
          record(await request({ method: 'GET', path: '/api/2.1/jobs/runs/get', query: { run_id: runId } }))
            .run_page_url
        ) || null;
    } catch {
      // The link is a convenience; the run id is enough to track it.
    }
    await db.query(
      `UPDATE ${MODEL_UPDATES} SET status = 'running', run_id = $2, run_url = $3, from_version = $4
        WHERE id = $1 AND status = 'starting'`,
      [id, runId, runUrl, ready.fromVersion]
    );
    console.log(
      `[model-update] Started run ${runId} for ${input.kinds.join(', ')}, requested by ${input.requestedBy}.`
    );
  } catch (error) {
    const detail = `The model update could not start: ${message(error)}`;
    console.warn(`[model-update] ${detail}`);
    await finish(db, id, 'failed', { detail });
  }
  return (await latestModelUpdate(db)) as ModelUpdate;
}

/** The result line the update run printed, if it printed one. */
export function parseResult(
  logs: string
): { status: ModelUpdateStatus; toVersion: string | null; detail: string } | null {
  const line = logs
    .split('\n')
    .reverse()
    .find((candidate) => candidate.startsWith(RESULT_PREFIX));
  if (!line) return null;
  try {
    const parsed = record(JSON.parse(line.slice(RESULT_PREFIX.length)));
    const status = text(parsed.status);
    if (status !== 'succeeded' && status !== 'failed' && status !== 'rolled_back') return null;
    return { status, toVersion: text(parsed.to_version) || null, detail: text(parsed.detail) };
  } catch {
    return null;
  }
}

/** Bring the running update's record up to date with its job run. */
export async function refreshModelUpdate(
  client: LakebaseReader,
  deps: ModelUpdateDeps = {}
): Promise<ModelUpdate | null> {
  const db = client.lakebase;
  const request = deps.request ?? appMemoryRequest;
  const current = await latestModelUpdate(db);
  const age = current ? (deps.now ?? Date.now)() - Date.parse(current.startedAt) : 0;
  if (!current || TERMINAL.includes(current.status) || !current.runId) {
    if (current?.status === 'starting' && age > STARTING_STALE_MS) {
      await finish(db, current.id, 'failed', {
        detail: 'The model update stopped before its run started, likely because the app restarted. Try again.',
      });
      return latestModelUpdate(db);
    }
    return current;
  }
  let run: Record<string, unknown>;
  try {
    run = record(await request({ method: 'GET', path: '/api/2.1/jobs/runs/get', query: { run_id: current.runId } }));
  } catch (error) {
    console.warn(`[model-update] Could not read run ${current.runId}: ${message(error)}`);
    if (age > RUNNING_STALE_MS) {
      await finish(db, current.id, 'failed', {
        detail: `The update run could not be read for longer than it may run (${message(error)}). Check it in Jobs before trying again.`,
      });
      return latestModelUpdate(db);
    }
    return current;
  }
  const state = record(run.state);
  const lifecycle = text(state.life_cycle_state);
  if (!['TERMINATED', 'INTERNAL_ERROR', 'SKIPPED'].includes(lifecycle)) return current;
  const task = record(((run.tasks as unknown[] | undefined) ?? [])[0]);
  let result: ReturnType<typeof parseResult> = null;
  let error = '';
  try {
    const output = record(
      await request({
        method: 'GET',
        path: '/api/2.1/jobs/runs/get-output',
        query: { run_id: text(task.run_id) || current.runId },
      })
    );
    result = parseResult(text(output.logs));
    error = text(output.error);
  } catch (readError) {
    error = message(readError);
  }
  if (result) {
    await finish(db, current.id, result.status, { detail: result.detail, toVersion: result.toVersion });
  } else {
    const succeeded = text(state.result_state) === 'SUCCESS';
    await finish(db, current.id, succeeded ? 'succeeded' : 'failed', {
      detail: succeeded
        ? ''
        : `The update run ended without a result: ${error || text(state.state_message) || lifecycle}`,
    });
  }
  forgetBakedModelConfig();
  const updated = await latestModelUpdate(db);
  console.log(
    `[model-update] Run ${current.runId} finished: ${updated?.status}${updated?.detail ? ` (${updated.detail})` : ''}.`
  );
  return updated;
}

export async function readModelUpdateOverview(
  client: LakebaseReader,
  deps: ModelUpdateDeps = {}
): Promise<ModelUpdateOverview> {
  const accepts = deps.accepts ?? (() => servedModelReadsContext());
  // In order: a run that just finished clears the cached model config before it is read again.
  const update = await refreshModelUpdate(client, deps).catch(() => null);
  const served = await accepts().catch(() => null);
  return { accepts: served, update };
}

/** True or false when the served model's config says; null when it could not be read. */
export async function servedModelReadsContext(): Promise<boolean | null> {
  const support = await Promise.all([
    servedModelContextSupport('memory_context'),
    servedModelContextSupport('reference_context'),
  ]);
  if (support.includes(null)) return null;
  return support.every(Boolean);
}

/**
 * Whether turning a context feature on needs the administrator to accept an
 * update: only when the served model is known not to read it and none is running.
 */
export function needsUpdate(overview: ModelUpdateOverview): boolean {
  return overview.accepts === false && overview.update?.status !== 'running' && overview.update?.status !== 'starting';
}

/** Follow a running update in the background. Returns a stop function. */
export function startModelUpdatePoller(client: LakebaseReader, deps: ModelUpdateDeps = {}): () => void {
  const timer = setInterval(() => {
    void refreshModelUpdate(client, deps).catch((error: unknown) => {
      console.warn(`[model-update] Refresh failed: ${message(error)}`);
    });
  }, POLL_EVERY_MS);
  timer.unref?.();
  return () => clearInterval(timer);
}
