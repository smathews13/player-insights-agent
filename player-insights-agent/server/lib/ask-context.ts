/**
 * Optional context a question carries to the agent: the asker's saved
 * preferences and reference descriptions of the tables it most likely needs.
 *
 * Each kind is sent only when the served model version declared it reads it,
 * so an app updated from Git ahead of its model release sends nothing the model
 * would ignore. Both are best effort: off, unconfigured, slow or failing, the
 * question goes ahead without them, and neither changes whose grants it uses.
 */
import { validateUnityCatalogAsset, browseRequestContext } from './browse-assets';
import { servedModelAcceptsContext, type ContextInput } from './baked-model-config';
import { readMemoryEnabled, readSearchEnabled } from './experimental-settings-store';
import type { LakebaseReader } from './lakebase-store';
import { memoryRuntime } from './memory-runtime';
import { memoryScopeFor, type MemoryPersona } from './memory-scope';
import { recallMemories, type RecalledMemory } from './memory-store';
import { retrieveReferences, type RetrievedReference } from './search-runtime';

export const CONTEXT_DEADLINE_MS = 2_500;
/** A visible answer is reused briefly, so a revoked grant stops reaching answers soon. */
const VISIBLE_TTL_MS = 60_000;
const HIDDEN_TTL_MS = 5 * 60_000;
const VISIBILITY_CACHE_MAX = 2_000;

export interface AskContext {
  memories?: RecalledMemory[];
  references?: RetrievedReference[];
}

export interface AskContextInput {
  email: string;
  persona: MemoryPersona | null | undefined;
  prompt: string;
  /** The execution credential's token: whoever the question runs as. */
  token: string | null;
  requestId: string;
}

export interface AskContextDeps {
  accepts?: (kind: ContextInput) => Promise<boolean>;
  /** Whether an administrator turned the feature on; checked first, because it is the cheap answer. */
  enabled?: (kind: 'memory' | 'search') => Promise<boolean>;
  visible?: (token: string, principal: string, asset: string) => Promise<boolean>;
  deadlineMs?: number;
}

const visibility = new Map<string, { visible: boolean; at: number }>();

/** Forget cached visibility answers. Exported for tests. */
export function forgetReferenceVisibility(): void {
  visibility.clear();
}

/** Whether the caller can see a table, as the caller, cached briefly per caller and table. */
async function callerCanSee(token: string, principal: string, asset: string): Promise<boolean> {
  const key = `${principal}\u0000${asset}`;
  const now = Date.now();
  const cached = visibility.get(key);
  if (cached && now - cached.at < (cached.visible ? VISIBLE_TTL_MS : HIDDEN_TTL_MS)) return cached.visible;
  const result = await validateUnityCatalogAsset({
    ...browseRequestContext({ token, principal, signal: AbortSignal.timeout(1_500) }),
    resourceType: 'table',
    value: asset,
    skipCache: true,
  });
  // Only a definite answer is kept: a timeout or outage says nothing about the caller's grants.
  if (result.ok || /HTTP 4\d\d/.test(result.detail)) {
    if (visibility.size >= VISIBILITY_CACHE_MAX) visibility.clear();
    visibility.set(key, { visible: result.ok, at: now });
  }
  return result.ok;
}

function deadline<T>(promise: Promise<T>, ms: number, fallback: T): Promise<T> {
  return new Promise<T>((resolve) => {
    const timer = setTimeout(() => resolve(fallback), ms);
    promise.then(
      (value) => {
        clearTimeout(timer);
        resolve(value);
      },
      () => {
        clearTimeout(timer);
        resolve(fallback);
      }
    );
  });
}

export async function gatherAskContext(
  client: LakebaseReader,
  input: AskContextInput,
  deps: AskContextDeps = {}
): Promise<AskContext> {
  const accepts = deps.accepts ?? ((kind: ContextInput) => servedModelAcceptsContext(kind));
  const enabled =
    deps.enabled ??
    ((kind: 'memory' | 'search') => (kind === 'memory' ? readMemoryEnabled(client) : readSearchEnabled(client)));
  const limit = deps.deadlineMs ?? CONTEXT_DEADLINE_MS;
  const scope = memoryScopeFor(input.email, input.persona ?? null);
  const principal = scope?.actorId ?? input.email;

  const memories = (async () => {
    if (!scope || !(await enabled('memory')) || !(await accepts('memory_context'))) return undefined;
    const memory = await memoryRuntime(client);
    if (memory.status !== 'on') return undefined;
    const recalled = await recallMemories(client.lakebase, memory.client, scope, input.email, input.prompt);
    if (recalled.status !== 'off') {
      console.log(`[memory] Recall for ${input.requestId}: ${recalled.status}, ${recalled.memories.length} used.`);
    }
    return recalled.memories.length > 0 ? recalled.memories : undefined;
  })();

  const references = (async () => {
    const token = input.token?.trim();
    if (!token || !(await enabled('search')) || !(await accepts('reference_context'))) return undefined;
    const check = deps.visible ?? callerCanSee;
    const result = await retrieveReferences(client, input.prompt, (asset) => check(token, principal, asset));
    if (result.status !== 'off') {
      console.log(`[search] References for ${input.requestId}: ${result.status}, ${result.references.length} used.`);
    }
    return result.references.length > 0 ? result.references : undefined;
  })();

  const [recalled, retrieved] = await Promise.all([
    deadline(memories, limit, undefined),
    deadline(references, limit, undefined),
  ]);
  return { memories: recalled, references: retrieved };
}
