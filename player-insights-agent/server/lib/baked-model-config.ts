/**
 * What the served model version baked at log time, without asking it a question.
 *
 * Connections used to send a fake `preflight` Ask so the endpoint would echo
 * `custom_outputs.configuration`. That path is gone. The same values still live
 * on the model version as `model_config` — foundation model, declared tables,
 * resolved Vector Search index — and the app can read them the same way it
 * already reads which version the endpoint serves: as its own service principal,
 * via GET, never via invoke.
 *
 * Gap-fill only. Values the app container already holds win. Failure is empty,
 * never a throw: this feeds the page somebody opens to find out why the rest of
 * the app is misbehaving.
 */
import { parseServedModel } from './benchmark-runner';
import { APPLY_ENV_VARS } from '../../shared/apply-declaration';
import type { PreflightConfiguration } from '../routes/insights-routes';

const BAKED_TTL_MS = 45_000;

const EXTRA_ENV: Record<string, string> = {
  declared_manifest: 'PLAYER_INSIGHTS_DECLARED_MANIFEST',
  tables: 'PLAYER_INSIGHTS_TABLES',
  semantic_index: 'PLAYER_INSIGHTS_SEMANTIC_INDEX',
  manifest_source: 'PLAYER_INSIGHTS_MANIFEST_SOURCE',
  experiment_id: 'PLAYER_INSIGHTS_EXPERIMENT_ID',
};

const LIST_KEYS = new Set(['catalog_allowlist', 'catalog_denylist', 'context_inputs', 'declared_manifest', 'tables']);

export interface BakedConfigTransport {
  getJson: (path: string, query?: Record<string, string>) => Promise<unknown>;
  getText?: (path: string, query?: Record<string, string>) => Promise<string>;
  downloadText?: (path: string) => Promise<string>;
}

export type EndpointReader = (name: string) => Promise<unknown>;

function text(value: unknown): string {
  if (typeof value === 'string') return value.trim();
  if (typeof value === 'number' || typeof value === 'boolean') return String(value).trim();
  return '';
}

function asRecord(value: unknown): Record<string, unknown> {
  return value && typeof value === 'object' && !Array.isArray(value) ? (value as Record<string, unknown>) : {};
}

function unquote(value: string): string {
  const trimmed = value.trim();
  if ((trimmed.startsWith('"') && trimmed.endsWith('"')) || (trimmed.startsWith("'") && trimmed.endsWith("'"))) {
    return trimmed.slice(1, -1);
  }
  return trimmed;
}

/**
 * The `model_config` / python_function `config` map out of an MLmodel document.
 *
 * MLflow round-trips the map through YAML. A full YAML parser is not a
 * dependency of this app; the keys Connections needs are scalars and string
 * lists, which this reads without executing anything.
 */
export function parseModelConfigDocument(source: string): Record<string, unknown> {
  const trimmed = source.trim();
  if (!trimmed) return {};
  if (trimmed.startsWith('{')) {
    try {
      const parsed = JSON.parse(trimmed) as unknown;
      const record = asRecord(parsed);
      const nested = asRecord(record.model_config);
      if (Object.keys(nested).length > 0) return nested;
      const flavors = asRecord(asRecord(record.flavors).python_function);
      const fromFlavor = asRecord(flavors.config ?? flavors.model_config);
      if (Object.keys(fromFlavor).length > 0) return fromFlavor;
      if ('llm_endpoint' in record || 'declared_manifest' in record || 'semantic_index' in record) {
        return record;
      }
    } catch {
      return {};
    }
  }
  const block = yamlBlock(source, ['model_config:', 'config:']);
  return block ? parseYamlMap(block) : {};
}

/** OAuth scopes baked into the served MLmodel's user auth policy. */
export function userAuthScopesFromModelDocument(source: string): string[] {
  const trimmed = source.trim();
  if (!trimmed) return [];
  if (trimmed.startsWith('{')) {
    try {
      const document = asRecord(JSON.parse(trimmed));
      const policy = asRecord(document.auth_policy);
      const userPolicy = asRecord(policy.user_auth_policy);
      return Array.isArray(userPolicy.api_scopes)
        ? userPolicy.api_scopes.map((scope) => text(scope)).filter(Boolean)
        : [];
    } catch {
      return [];
    }
  }
  const block = yamlBlock(source, ['user_auth_policy:']);
  if (!block) return [];
  const scopes = parseYamlMap(block).api_scopes;
  return Array.isArray(scopes) ? scopes.map((scope) => text(scope)).filter(Boolean) : [];
}

function yamlBlock(source: string, headers: readonly string[]): string {
  const lines = source.split(/\r?\n/);
  for (let index = 0; index < lines.length; index += 1) {
    const line = lines[index];
    const header = headers.find((name) => line.trimStart().startsWith(name));
    if (!header) continue;
    const indent = line.match(/^\s*/)?.[0].length ?? 0;
    const rest = line.trimStart().slice(header.length).trim();
    const collected: string[] = [];
    if (rest && rest !== '|' && rest !== '>' && rest !== '{}') {
      collected.push(`_inline: ${rest}`);
    }
    for (let next = index + 1; next < lines.length; next += 1) {
      const candidate = lines[next];
      if (!candidate.trim()) {
        collected.push(candidate);
        continue;
      }
      const candidateIndent = candidate.match(/^\s*/)?.[0].length ?? 0;
      if (candidateIndent <= indent) break;
      collected.push(candidate.slice(indent + 2));
    }
    const body = collected.join('\n').trim();
    if (body) return body;
  }
  return '';
}

function parseYamlMap(block: string): Record<string, unknown> {
  const result: Record<string, unknown> = {};
  const lines = block.split(/\r?\n/);
  let currentKey = '';
  let list: string[] | null = null;
  const flushList = () => {
    if (currentKey && list) result[currentKey] = list;
    list = null;
  };
  for (const line of lines) {
    if (!line.trim() || line.trimStart().startsWith('#')) continue;
    const item = line.match(/^\s*-\s+(.*)$/);
    if (item && currentKey) {
      list = list ?? [];
      list.push(unquote(item[1]));
      continue;
    }
    const pair = line.match(/^\s*([A-Za-z0-9_]+):\s*(.*)$/);
    if (!pair) continue;
    flushList();
    currentKey = pair[1];
    const raw = pair[2].trim();
    if (!raw || raw === '|' || raw === '>' || raw === '[]') {
      list = raw === '[]' ? [] : [];
      if (raw === '[]') {
        result[currentKey] = [];
        list = null;
      }
      continue;
    }
    if (raw.startsWith('[') && raw.endsWith(']')) {
      try {
        const parsed = JSON.parse(raw.replace(/'/g, '"')) as unknown;
        result[currentKey] = Array.isArray(parsed) ? parsed.map((entry) => text(entry)) : unquote(raw);
      } catch {
        result[currentKey] = unquote(raw);
      }
      continue;
    }
    if (raw === 'null' || raw === '~') {
      result[currentKey] = '';
      continue;
    }
    result[currentKey] = unquote(raw);
  }
  flushList();
  return result;
}

function artifactText(body: unknown): string {
  if (typeof body === 'string') return body;
  const record = asRecord(body);
  if (typeof record.content === 'string') return record.content;
  if (typeof record.data === 'string') {
    try {
      return Buffer.from(record.data, 'base64').toString('utf8');
    } catch {
      return record.data;
    }
  }
  if (typeof record.text === 'string') return record.text;
  return '';
}

function runIdOf(body: unknown): string {
  const record = asRecord(body);
  const version = asRecord(record.model_version ?? record.modelVersion);
  return text(version.run_id ?? version.runId ?? record.run_id ?? record.runId);
}

function modelIdOf(body: unknown): string {
  const record = asRecord(body);
  const version = asRecord(record.model_version ?? record.modelVersion);
  const source = text(version.source ?? record.source);
  return /^models:\/(m-[A-Za-z0-9_-]+)$/.exec(source)?.[1] ?? '';
}

function envVarFor(key: string): string {
  return APPLY_ENV_VARS[key] ?? EXTRA_ENV[key] ?? '';
}

/**
 * Configuration entries from a baked model_config map.
 *
 * `source` is `artifact` on purpose: these values were written into the model
 * version at log time. Connections already knows how to present that provenance.
 */
export function configurationFromBaked(config: Record<string, unknown>): PreflightConfiguration[] {
  const entries: PreflightConfiguration[] = [];
  for (const [key, raw] of Object.entries(config)) {
    if (raw === undefined || raw === null || raw === '') continue;
    const value = LIST_KEYS.has(key)
      ? Array.isArray(raw)
        ? raw.map((item) => text(item)).filter(Boolean)
        : text(raw)
            .split(',')
            .map((item) => item.trim())
            .filter(Boolean)
      : text(raw);
    if (Array.isArray(value) ? value.length === 0 : !value) continue;
    entries.push({
      key,
      env_var: envVarFor(key),
      value,
      source: 'artifact',
      mutability: 'model-version',
      baked: true,
      required: false,
    });
  }
  return entries;
}

/**
 * Catalog and schema recovered from the served model's registered NAME.
 *
 * A customer's data catalog and schema are not in the public app.yaml -- it
 * ships them empty on purpose -- and normally arrive from the served version's
 * baked model_config. When that artifact read fails (the app principal cannot
 * read the version's files, the version was pruned, the document will not
 * parse), the whole data contract used to go blank even though the app still
 * knows the served model's NAME. The model is registered at
 * `<catalog>.<schema>.<model>` (databricks.yml `model_name`), so its name alone
 * yields catalog and schema. Marked `served-model-name` so a reader can tell a
 * name-derived value from one read out of the artifact, and `baked: false`
 * because nothing was read from the artifact to get them.
 */
export function catalogSchemaFromServedModel(entityName: string): PreflightConfiguration[] {
  const parts = entityName.split('.').map((part) => part.trim());
  if (parts.length !== 3 || !parts[0] || !parts[1]) return [];
  const entry = (key: string, value: string): PreflightConfiguration => ({
    key,
    env_var: envVarFor(key),
    value,
    source: 'served-model-name',
    mutability: 'model-version',
    baked: false,
    required: false,
  });
  return [entry('catalog', parts[0]), entry('schema', parts[1])];
}

async function defaultGetJson(path: string, query: Record<string, string> = {}): Promise<unknown> {
  const { WorkspaceClient } = await import('@databricks/sdk-experimental');
  const client = new WorkspaceClient({});
  return client.apiClient.request({
    path,
    method: 'GET',
    query,
    headers: new Headers({ Accept: 'application/json' }),
    raw: false,
  });
}

async function defaultDownloadText(path: string): Promise<string> {
  const { WorkspaceClient } = await import('@databricks/sdk-experimental');
  const response = await new WorkspaceClient({}).files.download({ file_path: path });
  const chunks: Buffer[] = [];
  for await (const chunk of response.contents ?? []) chunks.push(Buffer.from(chunk));
  return Buffer.concat(chunks).toString('utf8');
}

async function describeEndpoint(name: string): Promise<unknown> {
  const { WorkspaceClient } = await import('@databricks/sdk-experimental');
  return new WorkspaceClient({}).servingEndpoints.get({ name });
}

async function readModelConfigText(transport: BakedConfigTransport, runId: string): Promise<string> {
  const paths = ['agent/MLmodel', 'MLmodel', 'agent/model_config', 'model_config.json', 'agent/config.json'];
  for (const artifact of paths) {
    try {
      if (transport.getText) {
        const textBody = await transport.getText('/api/2.0/mlflow/artifacts/get', {
          run_id: runId,
          path: artifact,
        });
        if (textBody.trim()) return textBody;
      }
      const body = await transport.getJson('/api/2.0/mlflow/artifacts/get', {
        run_id: runId,
        path: artifact,
      });
      const extracted = artifactText(body);
      if (extracted.trim()) return extracted;
    } catch {
      // Try the next path. A missing file is ordinary; the next name may exist.
    }
  }
  try {
    const listed = asRecord(
      await transport.getJson('/api/2.0/mlflow/artifacts/list', { run_id: runId, path: 'agent' })
    );
    const files: unknown[] = Array.isArray(listed.files) ? listed.files : [];
    const mlmodel = files.find((file) => {
      const path = text(asRecord(file).path);
      return path.endsWith('MLmodel') || path.endsWith('model_config') || path.endsWith('config.json');
    });
    const path = text(asRecord(mlmodel).path);
    if (!path) return '';
    const body = await transport.getJson('/api/2.0/mlflow/artifacts/get', { run_id: runId, path });
    return artifactText(body);
  } catch {
    return '';
  }
}

interface ServedModelArtifacts {
  runId: string;
  modelId: string;
  experimentId: string;
}

function experimentIdOf(body: unknown): string {
  const record = asRecord(body);
  const modelVersion = asRecord(record.model_version ?? record.modelVersion);
  const run = asRecord(record.run);
  const info = asRecord(run.info ?? record.info);
  return text(
    modelVersion.experiment_id ??
      modelVersion.experimentId ??
      info.experiment_id ??
      info.experimentId ??
      record.experiment_id ??
      record.experimentId
  );
}

async function artifactsForServedModel(
  transport: BakedConfigTransport,
  entityName: string,
  version: string
): Promise<ServedModelArtifacts> {
  const attempts: Array<{ path: string; query: Record<string, string> }> = [
    {
      path: `/api/2.1/unity-catalog/models/${encodeURIComponent(entityName)}/versions/${encodeURIComponent(version)}`,
      query: {},
    },
    {
      path: '/api/2.1/unity-catalog/model-versions/get',
      query: { full_name: entityName, version },
    },
    {
      path: '/api/2.0/mlflow/databricks/model-versions/get',
      query: { name: entityName, version },
    },
    {
      path: '/api/2.0/mlflow/model-versions/get',
      query: { name: entityName, version },
    },
  ];
  for (const attempt of attempts) {
    try {
      const body = await transport.getJson(attempt.path, attempt.query);
      const reference = {
        runId: runIdOf(body),
        modelId: modelIdOf(body),
        experimentId: experimentIdOf(body),
      };
      if (reference.runId || reference.modelId || reference.experimentId) return reference;
    } catch {
      // The model may be UC or workspace-registry; try the next spelling.
    }
  }
  return { runId: '', modelId: '', experimentId: '' };
}

async function experimentIdForServedModel(
  transport: BakedConfigTransport,
  artifacts: ServedModelArtifacts
): Promise<string> {
  if (artifacts.experimentId) return artifacts.experimentId;
  if (artifacts.runId) {
    try {
      const run = await transport.getJson('/api/2.0/mlflow/runs/get', { run_id: artifacts.runId });
      const experimentId = experimentIdOf(run);
      if (experimentId) return experimentId;
    } catch {
      // MLflow 3 may expose only the Logged Model, handled below.
    }
  }
  if (artifacts.modelId) {
    try {
      const body = asRecord(
        await transport.getJson(`/api/2.0/mlflow/logged-models/${encodeURIComponent(artifacts.modelId)}`)
      );
      const model = asRecord(body.model);
      const info = asRecord(model.info ?? body.info);
      const direct = experimentIdOf(info);
      if (direct) return direct;
      const artifactUri = text(info.artifact_uri ?? info.artifactUri);
      return /databricks\/mlflow-tracking\/([^/]+)\/logged_models\//.exec(artifactUri)?.[1] ?? '';
    } catch {
      return '';
    }
  }
  return '';
}

/**
 * Read an MLflow 3 Logged Model through the same Workspace Files route the
 * MLflow client uses. Logged Model artifacts are not run artifacts: asking
 * `/mlflow/artifacts/get` with the source run id returns 404 even though the
 * registered version and its MLmodel are intact.
 */
async function readLoggedModelConfigText(transport: BakedConfigTransport, modelId: string): Promise<string> {
  if (!modelId || !transport.downloadText) return '';
  const body = asRecord(await transport.getJson(`/api/2.0/mlflow/logged-models/${encodeURIComponent(modelId)}`));
  const model = asRecord(body.model);
  const info = asRecord(model.info ?? body.info);
  const artifactUri = text(info.artifact_uri ?? info.artifactUri);
  const match = /databricks\/mlflow-tracking\/([^/]+)\/logged_models\/([^/]+)(\/.*)?$/.exec(artifactUri);
  if (!match || match[2] !== modelId) return '';
  const relative = (match[3] ?? '').replace(/\/$/, '');
  const root = `/WorkspaceInternal/Mlflow/Artifacts/${match[1]}/LoggedModels/${modelId}${relative}`;
  return transport.downloadText(`${root}/MLmodel`);
}

let cache: {
  at: number;
  endpoint: string;
  entityName: string;
  version: string;
  entries: PreflightConfiguration[];
  userAuthScopes: string[];
} | null = null;

/** Context kinds a served model version can take in `custom_inputs`, as it declared them. */
export type ContextInput = 'memory_context' | 'reference_context';

/** Forget the cached baked config. Exported for tests. */
export function forgetBakedModelConfig(): void {
  cache = null;
}

/**
 * The served model version's baked configuration, or nothing.
 *
 * Cached briefly so a Connections refresh is not three MLflow round trips.
 * After expiry, a failed artifact read may reuse the last good entries only
 * when the endpoint still reports the exact same model entity and version.
 * That keeps one transient files outage from blanking Genie/Foundation Model
 * without carrying configuration across a real model rollout.
 */
export async function readBakedModelConfig(
  input: {
    endpointName?: string;
    readEndpoint?: EndpointReader;
    transport?: BakedConfigTransport;
    now?: number;
  } = {}
): Promise<PreflightConfiguration[]> {
  const endpointName = (input.endpointName ?? process.env.DATABRICKS_SERVING_ENDPOINT_NAME ?? '').trim();
  if (!endpointName) return [];
  // No workspace, no model version to ask. Local tests and a laptop checkout
  // hit this; a deployed app always has DATABRICKS_HOST.
  if (!input.readEndpoint && !input.transport && !(process.env.DATABRICKS_HOST ?? '').trim()) return [];
  const now = input.now ?? Date.now();
  if (cache && cache.endpoint === endpointName && now - cache.at < BAKED_TTL_MS) {
    return cache.entries;
  }

  const transport: BakedConfigTransport = input.transport ?? {
    getJson: defaultGetJson,
    downloadText: defaultDownloadText,
  };
  try {
    const served = parseServedModel(endpointName, await (input.readEndpoint ?? describeEndpoint)(endpointName));
    if (!served.entityName || !served.version) return [];
    const artifacts = await artifactsForServedModel(transport, served.entityName, served.version);
    const document =
      (artifacts.modelId ? await readLoggedModelConfigText(transport, artifacts.modelId).catch(() => '') : '') ||
      (artifacts.runId ? await readModelConfigText(transport, artifacts.runId) : '');
    const experimentId = await experimentIdForServedModel(transport, artifacts);
    const derived = [
      ...catalogSchemaFromServedModel(served.entityName),
      ...(experimentId
        ? [
            {
              key: 'experiment_id',
              env_var: envVarFor('experiment_id'),
              value: experimentId,
              source: 'served-model-version',
              mutability: 'model-version',
              baked: false,
              required: false,
            } satisfies PreflightConfiguration,
          ]
        : []),
    ];
    if (!document) {
      if (
        cache &&
        cache.endpoint === endpointName &&
        cache.entityName === served.entityName &&
        cache.version === served.version
      ) {
        const entries = cache.entries.map((entry) => ({ ...entry }));
        const present = new Set(entries.map((entry) => entry.key));
        for (const entry of derived) if (!present.has(entry.key)) entries.push(entry);
        // Do not refresh `at`: the next request retries the artifact immediately
        // rather than extending stale data into a new cache window.
        return entries;
      }
      // The artifact could not be read (or the version held no config), but the
      // served model's name is authoritative for catalog and schema. Return
      // those so App catalog, App schema and the declared table list stay
      // connected through a baked-config outage instead of the data contract
      // going blank. NOT cached: a transient read failure must not pin the
      // richer values (Genie, experiment, foundation model) blank for the cache
      // window -- the next read repopulates them the moment the artifact is
      // readable again.
      return derived;
    }
    const entries = configurationFromBaked(parseModelConfigDocument(document));
    // Backfill catalog/schema from the name only where the artifact did not
    // carry them; a value read out of the artifact always wins.
    const present = new Set(entries.map((entry) => entry.key));
    for (const entry of derived) if (!present.has(entry.key)) entries.push(entry);
    cache = {
      at: now,
      endpoint: endpointName,
      entityName: served.entityName,
      version: served.version,
      entries,
      userAuthScopes: userAuthScopesFromModelDocument(document),
    };
    return entries;
  } catch (error) {
    console.warn(
      '[settings] The served model version’s baked configuration could not be read:',
      (error as Error).message
    );
    return [];
  }
}

/**
 * Whether the exact served model version declared the managed Genie MCP scope.
 *
 * Failure is false: the experimental route falls back to direct Genie rather
 * than discovering an incompatible pinned model through a failed user Ask.
 */
export async function servedModelSupportsGenieMcp(
  input: Parameters<typeof readBakedModelConfig>[0] = {}
): Promise<boolean> {
  const endpointName = (input.endpointName ?? process.env.DATABRICKS_SERVING_ENDPOINT_NAME ?? '').trim();
  if (!endpointName) return false;
  await readBakedModelConfig(input);
  return cache?.endpoint === endpointName && cache.userAuthScopes.includes('genie');
}

/**
 * Whether the exact served model version declared it reads this context kind.
 *
 * A version logged before the kind existed ignores it, so sending it would cost
 * prompt-free bytes and, worse, let the app tell people their saved preferences
 * shape answers when they do not. Failure is false for the same reason.
 */
export async function servedModelAcceptsContext(
  kind: ContextInput,
  input: Parameters<typeof readBakedModelConfig>[0] = {}
): Promise<boolean> {
  return (await servedModelContextSupport(kind, input)) === true;
}

/** Like {@link servedModelAcceptsContext}, but null when the served model's config could not be read at all. */
export async function servedModelContextSupport(
  kind: ContextInput,
  input: Parameters<typeof readBakedModelConfig>[0] = {}
): Promise<boolean | null> {
  const endpointName = (input.endpointName ?? process.env.DATABRICKS_SERVING_ENDPOINT_NAME ?? '').trim();
  if (!endpointName) return false;
  const entries = await readBakedModelConfig(input).catch((): PreflightConfiguration[] => []);
  if (entries.length === 0) return null;
  const declared = entries.find((entry) => entry.key === 'context_inputs')?.value;
  return Array.isArray(declared) ? declared.includes(kind) : declared === kind;
}
