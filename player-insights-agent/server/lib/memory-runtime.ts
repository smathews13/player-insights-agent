/**
 * Whether memory is available to this request, and the client to use if so.
 *
 * Two things decide it. An administrator turns Memory on in Settings, and the
 * store has to pass {@link verifyMemoryStoreBoundary}: owned by this app, with no
 * other principal granted. The store is created only once Memory is on, so a
 * deployment that never turns it on never gets one. The verdict is cached
 * briefly, a pass for longer than a refusal, so a fixed store is picked up
 * within a minute.
 */
import type { LakebaseReader } from './lakebase-store';
import { readMemoryEnabled } from './experimental-settings-store';
import {
  memoryStoreClient,
  readAppPrincipal,
  verifyMemoryStoreBoundary,
  type BoundaryDeps,
  type MemoryRequest,
  type MemoryStoreBoundary,
  type MemoryStoreClient,
} from './managed-memory';

const PASS_TTL_MS = 10 * 60_000;
const REFUSAL_TTL_MS = 60_000;

let cached: { verdict: MemoryStoreBoundary; at: number } | null = null;
let pending: { promise: Promise<MemoryStoreBoundary>; create: boolean } | null = null;

export function forgetMemoryBoundary(): void {
  cached = null;
  pending = null;
}

export interface MemoryRuntimeDeps {
  request?: MemoryRequest;
  appPrincipal?: BoundaryDeps['appPrincipal'];
  env?: NodeJS.ProcessEnv;
  now?: () => number;
  enabled?: (client: LakebaseReader) => Promise<boolean>;
  client?: (storeId: string) => MemoryStoreClient;
}

async function boundary(deps: MemoryRuntimeDeps, create: boolean): Promise<MemoryStoreBoundary> {
  const now = (deps.now ?? Date.now)();
  if (cached && now - cached.at < (cached.verdict.ok ? PASS_TTL_MS : REFUSAL_TTL_MS)) return cached.verdict;
  if (pending && (pending.create || !create)) return pending.promise;
  const promise = verifyMemoryStoreBoundary({
    request: deps.request,
    env: deps.env,
    create,
    appPrincipal: deps.appPrincipal ?? (() => readAppPrincipal(deps.request)),
  })
    .then((verdict) => {
      if (verdict.ok && verdict.created) console.log(`[memory] Created the memory store ${verdict.storeId}.`);
      // A store merely not created yet is not cached, so turning Memory on
      // creates it on the next request rather than a minute later.
      if (verdict.ok || create) {
        if (!verdict.ok) console.warn(`[memory] Memory is unavailable: ${verdict.reason}`);
        cached = { verdict, at: (deps.now ?? Date.now)() };
      }
      return verdict;
    })
    .finally(() => {
      if (pending?.promise === promise) pending = null;
    });
  pending = { promise, create };
  return promise;
}

export type MemoryRuntime =
  | { status: 'on'; client: MemoryStoreClient }
  /** Turned off in Settings. Existing memories can still be listed and removed. */
  | { status: 'off'; client: MemoryStoreClient | null; detail: string }
  | { status: 'unavailable'; client: null; detail: string };

export const MEMORY_OFF_DETAIL = 'An administrator has not turned on Agent Memory for this app.';

/**
 * The memory state for a request.
 *
 * With Memory off the store is never created, and is checked only when the
 * caller says it needs it, so people can still see and remove what they saved
 * before Memory was turned off.
 */
export async function memoryRuntime(
  store: LakebaseReader,
  deps: MemoryRuntimeDeps = {},
  options: { storeWhenOff?: boolean } = {}
): Promise<MemoryRuntime> {
  const enabled = await (deps.enabled ?? readMemoryEnabled)(store);
  if (!enabled && !options.storeWhenOff) return { status: 'off', client: null, detail: MEMORY_OFF_DETAIL };
  const verdict = await boundary(deps, enabled);
  const client = verdict.ok
    ? (deps.client?.(verdict.storeId) ?? memoryStoreClient(verdict.storeId, deps.request))
    : null;
  if (!enabled) return { status: 'off', client, detail: MEMORY_OFF_DETAIL };
  if (!client) return { status: 'unavailable', client: null, detail: verdict.ok ? '' : verdict.reason };
  return { status: 'on', client };
}
