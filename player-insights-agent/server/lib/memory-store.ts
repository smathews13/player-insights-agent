/**
 * Saved memories: the app's record of each one, and the save, forget and
 * recall steps that keep that record and the managed store in agreement.
 *
 * The memory text lives only in the managed store. Lakebase keeps who saved
 * which entry, under which scope, and whether it is still being saved or being
 * removed. That record is what makes recall and erasure trustworthy:
 *
 * - Recall returns only entries this table lists as active for the caller, so an
 *   entry half-saved, half-deleted or written by anything else is never sent.
 * - Forgetting marks the row first and removes it last. A failure in between
 *   leaves it marked, out of recall, shown as still being removed, and retried
 *   on the next read, so a removal is never reported done before it is.
 * - Ownership is checked against this table on every forget, so a request can
 *   only ever remove the caller's own entries, whatever id it names.
 */
import { randomUUID } from 'node:crypto';
import { appTable } from '../../shared/app-schema';
import type { AdminStore } from './admin-identity';
import type { MemoryStoreClient } from './managed-memory';
import type { MemoryScope } from './memory-scope';
import { SP_ASSIGNMENT_EVENTS_TABLE, SP_PERSONA_USE_TABLE } from './persona-history';

export const MEMORY_ENTRIES_TABLE = appTable('memory_entries');
export const MEMORY_PREFERENCES_TABLE = appTable('memory_preferences');

export const MEMORY_TEXT_MAX = 500;
export const MEMORY_TEXT_MIN = 3;
export const MEMORIES_PER_PERSON = 50;
export const RECALL_LIMIT = 5;
export const RECALL_MAX_CHARS = 2_000;
export const RECALL_TIMEOUT_MS = 1_500;

const PATH_PREFIX = '/preferences/';
const PATH_PATTERN = /^\/preferences\/([0-9a-f-]{36})\.md$/;

export const MEMORY_STATEMENTS: readonly string[] = [
  `CREATE TABLE IF NOT EXISTS ${MEMORY_ENTRIES_TABLE} (
     memory_id TEXT PRIMARY KEY,
     user_email TEXT NOT NULL,
     actor_id TEXT NOT NULL,
     scope TEXT NOT NULL,
     entry_id TEXT,
     state TEXT NOT NULL CHECK (state IN ('saving', 'active', 'deleting')),
     created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
     updated_at TIMESTAMPTZ NOT NULL DEFAULT now()
   )`,
  `CREATE INDEX IF NOT EXISTS memory_entries_user_idx ON ${MEMORY_ENTRIES_TABLE} (user_email, created_at DESC)`,
  `CREATE INDEX IF NOT EXISTS memory_entries_actor_idx ON ${MEMORY_ENTRIES_TABLE} (actor_id, state)`,
  `CREATE TABLE IF NOT EXISTS ${MEMORY_PREFERENCES_TABLE} (
     user_email TEXT PRIMARY KEY,
     recall_enabled BOOLEAN NOT NULL DEFAULT TRUE,
     updated_at TIMESTAMPTZ NOT NULL DEFAULT now()
   )`,
];

export const MEMORY_DOWN: readonly string[] = [
  `DROP TABLE IF EXISTS ${MEMORY_PREFERENCES_TABLE}`,
  `DROP TABLE IF EXISTS ${MEMORY_ENTRIES_TABLE}`,
];

export type MemoryState = 'saving' | 'active' | 'deleting';

export interface SavedMemory {
  id: string;
  text: string;
  state: MemoryState;
  scope: string;
  createdAt: string;
}

/** A refusal the person can act on: shown as written, never as a failure of the app. */
/** The store did not confirm a save either way, so it may yet appear. */
export class MemorySavePending extends Error {
  constructor() {
    super('The memory store did not confirm the save. Check your list in a minute before saving it again.');
    this.name = 'MemorySavePending';
  }
}

export class MemoryRefusal extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'MemoryRefusal';
  }
}

const SECRET_PATTERNS: readonly RegExp[] = [
  /\bdapi[0-9a-f]{20,}/i,
  /\beyJ[A-Za-z0-9_-]{10,}\.[A-Za-z0-9_-]{10,}/,
  /-----BEGIN [A-Z ]*PRIVATE KEY-----/,
  /\b(?:password|passwd|secret|api[_ -]?key|token)\s*[:=]/i,
];
const EMAIL_PATTERN = /[A-Za-z0-9._%+-]+@[A-Za-z0-9.-]+\.[A-Za-z]{2,}/;

/**
 * The text to save, or a refusal saying why it cannot be.
 *
 * A memory is a preference, so credentials and email addresses are refused
 * outright: neither is a preference, and both would outlive the conversation
 * they were typed into.
 */
export function memoryTextOrRefusal(raw: unknown): string {
  const value =
    typeof raw === 'string'
      ? [...raw]
          .filter(
            (character) => character === '\t' || character === '\n' || !/[\p{Cc}\p{Cf}\u2028\u2029]/u.test(character)
          )
          .join('')
          .trim()
      : '';
  if (value.length < MEMORY_TEXT_MIN) throw new MemoryRefusal('Write the preference you want remembered.');
  if (value.length > MEMORY_TEXT_MAX) {
    throw new MemoryRefusal(`Keep a saved preference under ${MEMORY_TEXT_MAX} characters.`);
  }
  if (SECRET_PATTERNS.some((pattern) => pattern.test(value))) {
    throw new MemoryRefusal('That looks like a password or token. Saved preferences cannot hold credentials.');
  }
  if (EMAIL_PATTERN.test(value)) {
    throw new MemoryRefusal('Saved preferences cannot hold email addresses.');
  }
  return value;
}

function memoryPath(memoryId: string): string {
  return `${PATH_PREFIX}${memoryId}.md`;
}

function memoryIdFromPath(path: string): string | null {
  return PATH_PATTERN.exec(path)?.[1] ?? null;
}

function iso(value: unknown): string {
  if (value instanceof Date) return value.toISOString();
  return typeof value === 'string' ? value : '';
}

interface MemoryRow {
  memory_id: string;
  actor_id: string;
  scope: string;
  entry_id: string | null;
  state: MemoryState;
  created_at: unknown;
}

function rows(result: { rows: Record<string, unknown>[] }): MemoryRow[] {
  return result.rows as unknown as MemoryRow[];
}

async function markDeleting(store: AdminStore, memoryId: string): Promise<void> {
  await store.query(`UPDATE ${MEMORY_ENTRIES_TABLE} SET state = 'deleting', updated_at = now() WHERE memory_id = $1`, [
    memoryId,
  ]);
}

/** Remove one row's managed entry, then the row. Throws, leaving the row marked, on failure. */
async function removeRow(
  store: AdminStore,
  client: MemoryStoreClient,
  row: MemoryRow,
  options: { marked?: boolean } = {}
): Promise<void> {
  if (!options.marked) await markDeleting(store, row.memory_id);
  const ids = new Set<string>();
  if (row.entry_id) ids.add(row.entry_id);
  for (const entry of await client.findByPath(row.actor_id, memoryPath(row.memory_id))) ids.add(entry.entryId);
  for (const id of ids) await client.remove(id);
  await store.query(`DELETE FROM ${MEMORY_ENTRIES_TABLE} WHERE memory_id = $1`, [row.memory_id]);
}

/** The caller's memories in this scope, retrying any removal left unfinished. */
export async function listMemories(
  store: AdminStore,
  client: MemoryStoreClient,
  scope: MemoryScope,
  email: string
): Promise<SavedMemory[]> {
  const owned = rows(
    await store.query(
      `SELECT memory_id, actor_id, scope, entry_id, state, created_at FROM ${MEMORY_ENTRIES_TABLE}
        WHERE user_email = $1 AND actor_id = $2
        ORDER BY created_at DESC`,
      [email, scope.actorId]
    )
  );
  const stuck = owned.filter((row) => row.state === 'deleting');
  const retried = new Set<string>();
  for (const row of stuck) {
    try {
      await removeRow(store, client, row);
      retried.add(row.memory_id);
    } catch (error) {
      console.warn(`[memory] A saved memory is still being removed and will be retried: ${(error as Error).message}`);
    }
  }
  const remaining = owned.filter((row) => !retried.has(row.memory_id));
  if (remaining.length === 0) return [];
  const entries = await client.list(scope.actorId);
  const textById = new Map<string, string>();
  const entryIdById = new Map<string, string>();
  for (const entry of entries) {
    const id = memoryIdFromPath(entry.path);
    if (!id) continue;
    textById.set(id, entry.content);
    entryIdById.set(id, entry.entryId);
  }
  // A save that failed without learning whether the store kept the entry is
  // settled here: kept, it becomes active; absent after a minute, it is dropped.
  for (const row of remaining.filter((candidate) => candidate.state === 'saving')) {
    const entryId = entryIdById.get(row.memory_id);
    if (entryId) {
      await store.query(
        `UPDATE ${MEMORY_ENTRIES_TABLE} SET state = 'active', entry_id = $2, updated_at = now()
          WHERE memory_id = $1 AND state = 'saving'`,
        [row.memory_id, entryId]
      );
      row.state = 'active';
    } else if (Date.now() - new Date(iso(row.created_at)).getTime() > 60_000) {
      await store.query(`DELETE FROM ${MEMORY_ENTRIES_TABLE} WHERE memory_id = $1 AND state = 'saving'`, [
        row.memory_id,
      ]);
      retried.add(row.memory_id);
    }
  }
  return remaining
    .filter((row) => !retried.has(row.memory_id))
    .map((row) => ({
      id: row.memory_id,
      text: textById.get(row.memory_id) ?? '',
      state: row.state,
      scope: row.scope,
      createdAt: iso(row.created_at),
    }));
}

/** Save one preference for the caller. Reports failure rather than a memory that may not exist. */
export async function saveMemory(
  store: AdminStore,
  client: MemoryStoreClient,
  scope: MemoryScope,
  email: string,
  raw: unknown
): Promise<SavedMemory> {
  const content = memoryTextOrRefusal(raw);
  const held = await store.query(`SELECT count(*) AS n FROM ${MEMORY_ENTRIES_TABLE} WHERE user_email = $1`, [email]);
  if (Number(held.rows[0]?.n ?? 0) >= MEMORIES_PER_PERSON) {
    throw new MemoryRefusal(`You have ${MEMORIES_PER_PERSON} saved preferences. Remove one before adding another.`);
  }
  const memoryId = randomUUID();
  const path = memoryPath(memoryId);
  const inserted = await store.query(
    `INSERT INTO ${MEMORY_ENTRIES_TABLE} (memory_id, user_email, actor_id, scope, state)
     VALUES ($1, $2, $3, $4, 'saving')
     RETURNING created_at`,
    [memoryId, email, scope.actorId, scope.scope]
  );
  let entryId: string;
  try {
    entryId = await client.create({
      actorId: scope.actorId,
      path,
      content,
      description: `Saved preference: ${content.slice(0, 120)}`,
    });
  } catch (error) {
    // The store may have written it before failing. Keep the row only if so.
    const landed = await client.findByPath(scope.actorId, path).catch(() => null);
    if (!landed) throw new MemorySavePending();
    if (landed.length === 0) {
      await store.query(`DELETE FROM ${MEMORY_ENTRIES_TABLE} WHERE memory_id = $1 AND state = 'saving'`, [memoryId]);
      throw error;
    }
    entryId = landed[0].entryId;
  }
  let activated: { rows: Record<string, unknown>[] };
  try {
    // Only a row still being saved becomes active: one deleted or erased while
    // the store call was in flight must not come back.
    activated = await store.query(
      `UPDATE ${MEMORY_ENTRIES_TABLE} SET state = 'active', entry_id = $2, updated_at = now()
        WHERE memory_id = $1 AND state = 'saving' RETURNING memory_id`,
      [memoryId, entryId]
    );
  } catch {
    throw new MemorySavePending();
  }
  if (activated.rows.length === 0) {
    await client.remove(entryId).catch((error: unknown) => {
      console.warn(
        `[memory] A preference removed during its save could not be cleaned up: ${(error as Error).message}`
      );
    });
    throw new MemoryRefusal('That preference was removed while it was being saved.');
  }
  return {
    id: memoryId,
    text: content,
    state: 'active',
    scope: scope.scope,
    createdAt: iso(inserted.rows[0]?.created_at),
  };
}

export type ForgetOutcome = 'removed' | 'pending' | 'not_found';

/** Forget one of the caller's memories in the scope they are asking in. Anything else is simply not found. */
export async function forgetMemory(
  store: AdminStore,
  client: MemoryStoreClient,
  scope: Pick<MemoryScope, 'email' | 'actorId'>,
  memoryId: string
): Promise<ForgetOutcome> {
  const found = rows(
    await store.query(
      `SELECT memory_id, actor_id, scope, entry_id, state, created_at FROM ${MEMORY_ENTRIES_TABLE}
        WHERE memory_id = $1 AND user_email = $2 AND actor_id = $3`,
      [memoryId, scope.email, scope.actorId]
    )
  );
  if (found.length === 0) return 'not_found';
  // Marked outside the try: if even the mark fails, nothing changed and the caller is told so.
  await markDeleting(store, found[0].memory_id);
  try {
    await removeRow(store, client, found[0], { marked: true });
    return 'removed';
  } catch (error) {
    console.warn(`[memory] A saved memory was marked for removal but not yet removed: ${(error as Error).message}`);
    return 'pending';
  }
}

/** Every actor a person may have saved under: themselves, and every persona they were assigned or asked as. */
async function actorsFor(store: AdminStore, email: string, rowsActors: readonly string[]): Promise<string[]> {
  const actors = new Set<string>([`user:${email}|self`, ...rowsActors]);
  try {
    const personas = await store.query(
      `SELECT persona_id FROM ${SP_ASSIGNMENT_EVENTS_TABLE} WHERE lower(email) = $1 AND persona_id IS NOT NULL
       UNION SELECT persona_id FROM ${SP_PERSONA_USE_TABLE} WHERE lower(user_email) = $1`,
      [email]
    );
    for (const row of personas.rows) {
      if (typeof row.persona_id === 'string' && row.persona_id) actors.add(`user:${email}|persona:${row.persona_id}`);
    }
  } catch (error) {
    console.warn(`[memory] Persona history could not be read for the erasure sweep: ${(error as Error).message}`);
  }
  return [...actors];
}

/**
 * Forget the person's memories: in one scope (their own "remove everything"),
 * or in every scope (erasure), which also sweeps the store itself for entries
 * the app lost track of.
 */
export async function clearMemories(
  store: AdminStore,
  client: MemoryStoreClient | null,
  email: string,
  options: { actorId?: string } = {}
): Promise<{ removed: number; pending: number }> {
  const scoped = options.actorId !== undefined;
  const select = `SELECT memory_id, actor_id, scope, entry_id, state, created_at FROM ${MEMORY_ENTRIES_TABLE}`;
  const mark = `UPDATE ${MEMORY_ENTRIES_TABLE} SET state = 'deleting', updated_at = now()`;
  const owned = rows(
    scoped
      ? await store.query(`${select} WHERE user_email = $1 AND actor_id = $2`, [email, options.actorId])
      : await store.query(`${select} WHERE user_email = $1`, [email])
  );
  if (!client) {
    if (owned.length === 0) return { removed: 0, pending: 0 };
    if (scoped) await store.query(`${mark} WHERE user_email = $1 AND actor_id = $2`, [email, options.actorId]);
    else await store.query(`${mark} WHERE user_email = $1`, [email]);
    return { removed: 0, pending: owned.length };
  }
  let removed = 0;
  let pending = 0;
  const stillTracked = new Set<string>();
  for (const row of owned) {
    try {
      await removeRow(store, client, row);
      removed += 1;
    } catch (error) {
      pending += 1;
      stillTracked.add(memoryPath(row.memory_id));
      console.warn(`[memory] A saved memory was marked for removal but not yet removed: ${(error as Error).message}`);
    }
  }
  if (scoped) return { removed, pending };
  // Entries a row still tracks are retried from that row; the sweep is for the rest.
  for (const actorId of await actorsFor(store, email, [...new Set(owned.map((row) => row.actor_id))])) {
    try {
      for (const entry of await client.list(actorId)) {
        if (entry.path.startsWith(PATH_PREFIX) && !stillTracked.has(entry.path)) await client.remove(entry.entryId);
      }
    } catch (error) {
      pending += 1;
      console.warn(`[memory] The erasure sweep of the memory store did not finish: ${(error as Error).message}`);
    }
  }
  return { removed, pending };
}

export async function readRecallEnabled(store: AdminStore, email: string): Promise<boolean> {
  const found = await store.query(`SELECT recall_enabled FROM ${MEMORY_PREFERENCES_TABLE} WHERE user_email = $1`, [
    email,
  ]);
  return found.rows[0]?.recall_enabled !== false;
}

export async function writeRecallEnabled(store: AdminStore, email: string, enabled: boolean): Promise<void> {
  await store.query(
    `INSERT INTO ${MEMORY_PREFERENCES_TABLE} (user_email, recall_enabled, updated_at)
     VALUES ($1, $2, now())
     ON CONFLICT (user_email) DO UPDATE SET recall_enabled = EXCLUDED.recall_enabled, updated_at = now()`,
    [email, enabled]
  );
}

export interface RecalledMemory {
  id: string;
  text: string;
}

export type RecallResult =
  | { status: 'used'; memories: RecalledMemory[] }
  | { status: 'none' | 'off' | 'unavailable'; memories: [] };

async function withTimeout<T>(promise: Promise<T>, ms: number): Promise<T> {
  let timer: NodeJS.Timeout | undefined;
  try {
    return await Promise.race([
      promise,
      new Promise<never>((_, reject) => {
        timer = setTimeout(() => reject(new Error(`no answer within ${ms} ms`)), ms);
      }),
    ]);
  } finally {
    if (timer) clearTimeout(timer);
  }
}

/**
 * The caller's saved preferences that bear on this question, bounded.
 *
 * Optional context: an outage answers `unavailable` and the question goes ahead
 * without them. Only rows this table holds as active, for this caller and this
 * scope, are returned, however the store ranks its results.
 */
export async function recallMemories(
  store: AdminStore,
  client: MemoryStoreClient,
  scope: MemoryScope,
  email: string,
  question: string,
  timeoutMs = RECALL_TIMEOUT_MS
): Promise<RecallResult> {
  try {
    if (!(await readRecallEnabled(store, email))) return { status: 'off', memories: [] };
    const active = await store.query(
      `SELECT memory_id FROM ${MEMORY_ENTRIES_TABLE} WHERE user_email = $1 AND actor_id = $2 AND state = 'active'`,
      [email, scope.actorId]
    );
    const allowed = new Set(active.rows.map((row) => String(row.memory_id)));
    if (allowed.size === 0) return { status: 'none', memories: [] };
    const hits = await withTimeout(
      client.search(scope.actorId, question.slice(0, 2_000), RECALL_LIMIT * 2, timeoutMs),
      timeoutMs
    );
    const memories: RecalledMemory[] = [];
    let used = 0;
    for (const hit of hits) {
      const id = memoryIdFromPath(hit.path);
      if (!id || !allowed.has(id) || !hit.content.trim()) continue;
      if (memories.some((memory) => memory.id === id)) continue;
      if (used + hit.content.length > RECALL_MAX_CHARS) break;
      memories.push({ id, text: hit.content });
      used += hit.content.length;
      if (memories.length >= RECALL_LIMIT) break;
    }
    return memories.length > 0 ? { status: 'used', memories } : { status: 'none', memories: [] };
  } catch (error) {
    console.warn(`[memory] Saved preferences were not recalled for this question: ${(error as Error).message}`);
    return { status: 'unavailable', memories: [] };
  }
}
