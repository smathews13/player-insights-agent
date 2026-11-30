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
          .filter((character) => character === '\t' || character === '\n' || !/\p{Cc}/u.test(character))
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

/** Remove one row's managed entry, then the row. Throws, leaving the row marked, on failure. */
async function removeRow(store: AdminStore, client: MemoryStoreClient, row: MemoryRow): Promise<void> {
  await store.query(`UPDATE ${MEMORY_ENTRIES_TABLE} SET state = 'deleting', updated_at = now() WHERE memory_id = $1`, [
    row.memory_id,
  ]);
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
    if (landed && landed.length > 0) {
      entryId = landed[0].entryId;
    } else {
      if (landed) await store.query(`DELETE FROM ${MEMORY_ENTRIES_TABLE} WHERE memory_id = $1`, [memoryId]);
      throw error;
    }
  }
  await store.query(
    `UPDATE ${MEMORY_ENTRIES_TABLE} SET state = 'active', entry_id = $2, updated_at = now() WHERE memory_id = $1`,
    [memoryId, entryId]
  );
  return {
    id: memoryId,
    text: content,
    state: 'active',
    scope: scope.scope,
    createdAt: iso(inserted.rows[0]?.created_at),
  };
}

export type ForgetOutcome = 'removed' | 'pending' | 'not_found';

/** Forget one of the caller's memories, in any scope. Another person's id is simply not found. */
export async function forgetMemory(
  store: AdminStore,
  client: MemoryStoreClient,
  email: string,
  memoryId: string
): Promise<ForgetOutcome> {
  const found = rows(
    await store.query(
      `SELECT memory_id, actor_id, scope, entry_id, state, created_at FROM ${MEMORY_ENTRIES_TABLE}
        WHERE memory_id = $1 AND user_email = $2`,
      [memoryId, email]
    )
  );
  if (found.length === 0) return 'not_found';
  try {
    await removeRow(store, client, found[0]);
    return 'removed';
  } catch (error) {
    console.warn(`[memory] A saved memory was marked for removal but not yet removed: ${(error as Error).message}`);
    return 'pending';
  }
}

/** Forget every memory the person has, in every scope. */
export async function clearMemories(
  store: AdminStore,
  client: MemoryStoreClient | null,
  email: string
): Promise<{ removed: number; pending: number }> {
  const owned = rows(
    await store.query(
      `SELECT memory_id, actor_id, scope, entry_id, state, created_at FROM ${MEMORY_ENTRIES_TABLE}
        WHERE user_email = $1`,
      [email]
    )
  );
  if (owned.length === 0) return { removed: 0, pending: 0 };
  if (!client) {
    await store.query(
      `UPDATE ${MEMORY_ENTRIES_TABLE} SET state = 'deleting', updated_at = now() WHERE user_email = $1`,
      [email]
    );
    return { removed: 0, pending: owned.length };
  }
  let removed = 0;
  let pending = 0;
  for (const row of owned) {
    try {
      await removeRow(store, client, row);
      removed += 1;
    } catch (error) {
      pending += 1;
      console.warn(`[memory] A saved memory was marked for removal but not yet removed: ${(error as Error).message}`);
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
