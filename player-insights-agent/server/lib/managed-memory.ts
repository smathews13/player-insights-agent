/**
 * The Databricks-managed Agent Memory store, called as this app and nobody else.
 *
 * A memory store's security boundary is the store, not the actor: any principal
 * that can reach it can read every actor's entries. So every call here uses the
 * app's own service-principal credentials, never a person's forwarded token,
 * and the store is accepted only when this app owns it and no other principal
 * holds a grant on it (see {@link verifyMemoryStoreBoundary}).
 *
 * Nothing here chooses an actor. Callers pass one derived from the verified
 * signed-in person (see memory-scope.ts).
 */

const STORES_PATH = '/api/2.0/agents/memory-stores';
const LIST_PAGE_LIMIT = 10;

export const MEMORY_STORE_ENV = 'PLAYER_INSIGHTS_MEMORY_STORE';
const APP_NAME_ENV = 'DATABRICKS_APP_NAME';
const STORE_ID_PATTERN = /^[a-z][a-z0-9-]{1,54}[a-z0-9]$/;

export interface MemoryRequest {
  (input: {
    method: 'GET' | 'POST' | 'PATCH' | 'DELETE';
    path: string;
    query?: Record<string, string>;
    body?: Record<string, unknown>;
    timeoutMs?: number;
  }): Promise<unknown>;
}

export interface ManagedMemoryEntry {
  entryId: string;
  actorId: string;
  path: string;
  content: string;
  description: string;
}

export interface MemorySearchHit extends ManagedMemoryEntry {
  score: number;
}

/** An HTTP failure from the store, with the status kept for callers that branch on it. */
export class MemoryStoreError extends Error {
  constructor(
    message: string,
    readonly status: number | null
  ) {
    super(message);
    this.name = 'MemoryStoreError';
  }
}

/**
 * The store this deployment uses, or null when no valid id can be formed.
 *
 * An explicit setting wins. Otherwise the id is derived from the app's name, so
 * a deploy from Git that never ran the bundle release still has a stable,
 * per-app store and two apps in one workspace never share one.
 */
export function memoryStoreId(env: NodeJS.ProcessEnv = process.env): string | null {
  const explicit = env[MEMORY_STORE_ENV]?.trim().toLowerCase();
  if (explicit) return STORE_ID_PATTERN.test(explicit) ? explicit : null;
  const app = (env[APP_NAME_ENV] ?? '')
    .trim()
    .toLowerCase()
    .replace(/[^a-z0-9-]+/g, '-')
    .replace(/^-+|-+$/g, '');
  if (!app) return null;
  const derived = `${app.slice(0, 49).replace(/-+$/, '')}-memory`;
  return STORE_ID_PATTERN.test(derived) ? derived : null;
}

const workspaceClients = new Map<number, import('@databricks/sdk-experimental').WorkspaceClient>();

/** Production transport: the app's injected service-principal credentials. Honors `timeoutMs` (10 s by default). */
export const appMemoryRequest: MemoryRequest = async ({ method, path, query, body, timeoutMs }) => {
  const { WorkspaceClient } = await import('@databricks/sdk-experimental');
  const seconds = Math.max(1, Math.ceil((timeoutMs ?? 10_000) / 1000));
  let workspaceClient = workspaceClients.get(seconds);
  if (!workspaceClient) {
    workspaceClient = new WorkspaceClient({ httpTimeoutSeconds: seconds, retryTimeoutSeconds: 0 });
    workspaceClients.set(seconds, workspaceClient);
  }
  try {
    return await workspaceClient.apiClient.request({
      path,
      method,
      ...(query ? { query } : {}),
      headers: new Headers({ Accept: 'application/json', 'Content-Type': 'application/json' }),
      raw: false,
      ...(body ? { payload: body } : {}),
    });
  } catch (error) {
    const status = Number((error as { statusCode?: unknown }).statusCode);
    throw new MemoryStoreError((error as Error).message || 'The memory store request failed.', status || null);
  }
};

function record(value: unknown): Record<string, unknown> {
  return value && typeof value === 'object' && !Array.isArray(value) ? (value as Record<string, unknown>) : {};
}

function text(value: unknown): string {
  return typeof value === 'string' ? value : '';
}

/** An id the API may send as a string or a number. */
function idText(value: unknown): string {
  return typeof value === 'number' && Number.isFinite(value) ? String(value) : text(value).trim();
}

function entryFrom(value: unknown): ManagedMemoryEntry | null {
  const raw = record(value);
  const name = text(raw.name);
  const entryId = name.split('/').pop() ?? '';
  if (!entryId || !text(raw.actor_id) || !text(raw.path)) return null;
  // Entries saved under a session are not this app's: it never writes one.
  if (raw.session_id !== undefined && raw.session_id !== null && raw.session_id !== '') return null;
  return {
    entryId,
    actorId: text(raw.actor_id),
    path: text(raw.path),
    content: text(raw.content),
    description: text(raw.description),
  };
}

function storePath(storeId: string, suffix = ''): string {
  return `${STORES_PATH}/${encodeURIComponent(storeId)}${suffix}`;
}

export interface MemoryStoreClient {
  storeId: string;
  create(entry: { actorId: string; path: string; content: string; description: string }): Promise<string>;
  findByPath(actorId: string, path: string): Promise<ManagedMemoryEntry[]>;
  list(actorId: string): Promise<ManagedMemoryEntry[]>;
  search(actorId: string, query: string, limit: number, timeoutMs: number): Promise<MemorySearchHit[]>;
  remove(entryId: string): Promise<void>;
}

export function memoryStoreClient(storeId: string, request: MemoryRequest = appMemoryRequest): MemoryStoreClient {
  return {
    storeId,
    async create(entry) {
      const created = record(
        await request({
          method: 'POST',
          path: storePath(storeId, '/entries'),
          body: {
            actor_id: entry.actorId,
            path: entry.path,
            content: entry.content,
            description: entry.description,
          },
        })
      );
      const parsed = entryFrom(created) ?? entryFrom(created.managed_memory_entry);
      if (parsed) return parsed.entryId;
      const found = await this.findByPath(entry.actorId, entry.path);
      if (found[0]) return found[0].entryId;
      throw new MemoryStoreError('The memory store accepted the entry but returned no id for it.', null);
    },
    async findByPath(actorId, path) {
      const body = record(
        await request({
          method: 'GET',
          path: storePath(storeId, '/entries'),
          query: { actor_id: actorId, path },
        })
      );
      const entries = Array.isArray(body.managed_memory_entries) ? body.managed_memory_entries : [];
      return entries.map(entryFrom).filter((entry): entry is ManagedMemoryEntry => entry?.actorId === actorId);
    },
    async list(actorId) {
      const out: ManagedMemoryEntry[] = [];
      let pageToken = '';
      for (let page = 0; page < LIST_PAGE_LIMIT; page += 1) {
        const body = record(
          await request({
            method: 'GET',
            path: storePath(storeId, '/entries'),
            query: { actor_id: actorId, ...(pageToken ? { page_token: pageToken } : {}) },
          })
        );
        const entries = Array.isArray(body.managed_memory_entries) ? body.managed_memory_entries : [];
        for (const entry of entries.map(entryFrom)) if (entry?.actorId === actorId) out.push(entry);
        pageToken = text(body.next_page_token);
        if (!pageToken) break;
      }
      return out;
    },
    async search(actorId, query, limit, timeoutMs) {
      const body = record(
        await request({
          method: 'POST',
          path: storePath(storeId, '/entries:search'),
          body: { actor_id: actorId, query, limit },
          timeoutMs,
        })
      );
      const results = Array.isArray(body.results) ? body.results : [];
      const hits: MemorySearchHit[] = [];
      for (const result of results) {
        const raw = record(result);
        const entry = entryFrom(raw.managed_memory_entry);
        // The store scopes search to the actor; this re-checks it, so a response
        // that ever mixed actors could not hand one person another's entry.
        if (!entry || entry.actorId !== actorId) continue;
        const score = Number(raw.score);
        hits.push({ ...entry, score: Number.isFinite(score) ? score : 0 });
      }
      return hits;
    },
    async remove(entryId) {
      try {
        await request({ method: 'DELETE', path: storePath(storeId, `/entries/${encodeURIComponent(entryId)}`) });
      } catch (error) {
        // Already gone is the outcome a delete wants.
        if (error instanceof MemoryStoreError && error.status === 404) return;
        throw error;
      }
    },
  };
}

export type MemoryStoreBoundary =
  | { ok: true; storeId: string; created: boolean }
  | { ok: false; storeId: string | null; reason: string };

export interface BoundaryDeps {
  request?: MemoryRequest;
  /** This app's own principal: its numeric user id and its application id. */
  appPrincipal: () => Promise<{ userId: string; applicationId: string }>;
  env?: NodeJS.ProcessEnv;
  /** Create the store when it is missing. Only once an administrator has turned Memory on. */
  create?: boolean;
}

/**
 * Make sure the store exists and only this app can reach it.
 *
 * Creates the store when it is missing, as this app, which makes the app its
 * owner. An existing store is accepted only when this app owns it and no other
 * principal holds a grant on it. A store somebody else created under the same
 * name is refused rather than used, because whoever owns it could read every
 * person's memories.
 */
export const AGENT_MEMORY_OFF =
  'Agent Memory is not turned on for this workspace. A workspace admin can turn it on under Previews; the app picks it up within a minute.';

/** Whether a failure means the workspace has not enabled Agent Memory at all. */
export function agentMemoryUnavailable(error: unknown): boolean {
  const status = error instanceof MemoryStoreError ? error.status : null;
  const message = (error as Error)?.message ?? '';
  return status === 501 || /FEATURE_DISABLED|not enabled|is disabled|ENDPOINT_NOT_FOUND|No API found/i.test(message);
}

export async function verifyMemoryStoreBoundary(deps: BoundaryDeps): Promise<MemoryStoreBoundary> {
  const storeId = memoryStoreId(deps.env);
  if (!storeId) {
    return {
      ok: false,
      storeId: null,
      reason: `No memory store name could be formed. Set ${MEMORY_STORE_ENV} to a lowercase id of 3 to 56 characters.`,
    };
  }
  const request = deps.request ?? appMemoryRequest;
  let principal: { userId: string; applicationId: string };
  try {
    principal = await deps.appPrincipal();
  } catch (error) {
    return { ok: false, storeId, reason: `The app could not read its own identity: ${(error as Error).message}` };
  }
  let store: Record<string, unknown>;
  let created = false;
  try {
    store = record(await request({ method: 'GET', path: storePath(storeId) }));
  } catch (error) {
    if (agentMemoryUnavailable(error)) return { ok: false, storeId, reason: AGENT_MEMORY_OFF };
    if (!(error instanceof MemoryStoreError) || error.status !== 404) {
      return { ok: false, storeId, reason: `The memory store could not be read: ${(error as Error).message}` };
    }
    if (deps.create === false) {
      return { ok: false, storeId, reason: `The memory store ${storeId} does not exist yet.` };
    }
    try {
      store = record(
        await request({
          method: 'POST',
          path: STORES_PATH,
          query: { managed_memory_store_id: storeId },
          body: { description: 'Player Insights Agent saved preferences. Only the app may access this store.' },
        })
      );
      created = true;
    } catch (createError) {
      if (agentMemoryUnavailable(createError)) return { ok: false, storeId, reason: AGENT_MEMORY_OFF };
      return {
        ok: false,
        storeId,
        reason: `The memory store could not be created: ${(createError as Error).message}`,
      };
    }
  }
  // Fails closed: an owner the app cannot read is not an owner it can confirm.
  const owner = idText(store.owner_user_id) || idText(store.creator_user_id);
  if (owner !== principal.userId) {
    return {
      ok: false,
      storeId,
      reason: owner
        ? `The memory store ${storeId} belongs to another principal, so the app will not use it.`
        : `The memory store ${storeId} does not say who owns it, so the app will not use it.`,
    };
  }
  try {
    const grants = record(await request({ method: 'GET', path: storePath(storeId, '/permissions') }));
    const known = grants.memory_store_permissions;
    if (known !== undefined && !Array.isArray(known)) throw new Error('the grants came back in an unknown shape');
    if (Object.keys(grants).some((key) => key !== 'memory_store_permissions' && key !== 'next_page_token')) {
      throw new Error('the grants came back in an unknown shape');
    }
    if (text(grants.next_page_token)) throw new Error('the store has more grants than one page');
    // A grant whose principal cannot be read counts as someone else's.
    const others = (known ?? [])
      .map((grant) => idText(record(record(grant).principal).name))
      .filter((name) => name !== principal.applicationId && name !== principal.userId);
    if (others.length > 0) {
      return {
        ok: false,
        storeId,
        reason:
          `The memory store ${storeId} is shared with ${others.length} other principal(s). ` +
          'Remove those grants so only the app can read saved memories.',
      };
    }
  } catch (error) {
    return { ok: false, storeId, reason: `The memory store's grants could not be read: ${(error as Error).message}` };
  }
  return { ok: true, storeId, created };
}

/** This app's own principal, read from SCIM with its own credentials. */
export async function readAppPrincipal(
  request: MemoryRequest = appMemoryRequest
): Promise<{ userId: string; applicationId: string }> {
  const me = record(await request({ method: 'GET', path: '/api/2.0/preview/scim/v2/Me' }));
  const userId = text(me.id);
  const applicationId = text(me.applicationId) || text(me.userName);
  if (!userId) throw new Error('SCIM returned no id for the app.');
  return { userId, applicationId };
}
