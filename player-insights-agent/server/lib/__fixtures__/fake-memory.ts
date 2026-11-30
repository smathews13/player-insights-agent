/**
 * In-memory doubles for the saved-memory record in Lakebase and the managed
 * memory store, for tests. They answer exactly the statements memory-store.ts
 * issues and throw on anything else, so an unexpected query fails loudly.
 */
import type { ManagedMemoryEntry, MemorySearchHit, MemoryStoreClient } from '../managed-memory';
import { MemoryStoreError } from '../managed-memory';

export interface FakeRow {
  memory_id: string;
  user_email: string;
  actor_id: string;
  scope: string;
  entry_id: string | null;
  state: 'saving' | 'active' | 'deleting';
  created_at: Date;
}

export function fakeMemoryDb() {
  const rows = new Map<string, FakeRow>();
  /** Persona ids each address was assigned or asked as, for the erasure sweep. */
  const personaHistory = new Map<string, string[]>();
  const preferences = new Map<string, boolean>();
  const statements: { text: string; params: unknown[] }[] = [];
  const pick = (row: FakeRow) => ({ ...row });

  function run(text: string, params: unknown[]): Record<string, unknown>[] {
    const sql = text.replace(/\s+/g, ' ').trim();
    const p = params as string[];
    if (sql.startsWith('SELECT 1 FROM') && sql.includes('memory_entries WHERE user_email = $1 LIMIT 1')) {
      return [...rows.values()].some((row) => row.user_email === p[0]) ? [{ '?column?': 1 }] : [];
    }
    if (sql.startsWith('SELECT count(*) AS n FROM') && sql.includes('memory_entries')) {
      return [{ n: [...rows.values()].filter((row) => row.user_email === p[0]).length }];
    }
    if (sql.startsWith('SELECT memory_id FROM') && sql.includes("state = 'active'")) {
      return [...rows.values()]
        .filter((row) => row.user_email === p[0] && row.actor_id === p[1] && row.state === 'active')
        .map((row) => ({ memory_id: row.memory_id }));
    }
    if (
      sql.startsWith('SELECT memory_id, actor_id') &&
      sql.includes('WHERE memory_id = $1 AND user_email = $2 AND actor_id = $3')
    ) {
      const row = rows.get(p[0]);
      return row && row.user_email === p[1] && row.actor_id === p[2] ? [pick(row)] : [];
    }
    if (sql.startsWith('SELECT persona_id FROM') && sql.includes('UNION SELECT persona_id')) {
      return (personaHistory.get(p[0]) ?? []).map((persona_id) => ({ persona_id }));
    }

    if (sql.startsWith('SELECT memory_id, actor_id') && sql.includes('WHERE user_email = $1 AND actor_id = $2')) {
      return [...rows.values()]
        .filter((row) => row.user_email === p[0] && row.actor_id === p[1])
        .sort((a, b) => b.created_at.getTime() - a.created_at.getTime())
        .map(pick);
    }
    if (sql.startsWith('SELECT memory_id, actor_id') && sql.includes('WHERE user_email = $1')) {
      return [...rows.values()].filter((row) => row.user_email === p[0]).map(pick);
    }
    if (sql.startsWith('INSERT INTO') && sql.includes('memory_entries')) {
      const created = new Date();
      rows.set(p[0], {
        memory_id: p[0],
        user_email: p[1],
        actor_id: p[2],
        scope: p[3],
        entry_id: null,
        state: 'saving',
        created_at: created,
      });
      return [{ created_at: created }];
    }
    if (sql.startsWith('UPDATE') && sql.includes("SET state = 'deleting'") && sql.includes('WHERE user_email = $1')) {
      for (const row of rows.values()) {
        if (row.user_email === p[0] && (p[1] === null || p[1] === undefined || row.actor_id === p[1])) {
          row.state = 'deleting';
        }
      }
      return [];
    }
    if (sql.startsWith('UPDATE') && sql.includes("SET state = 'deleting'")) {
      const row = rows.get(p[0]);
      if (row) row.state = 'deleting';
      return [];
    }
    if (sql.startsWith('UPDATE') && sql.includes("SET state = 'active'")) {
      const row = rows.get(p[0]);
      if (row && (!sql.includes("AND state = 'saving'") || row.state === 'saving')) {
        row.state = 'active';
        row.entry_id = p[1];
        return [{ memory_id: row.memory_id }];
      }
      return [];
    }
    if (sql.startsWith('DELETE FROM') && sql.includes('memory_entries WHERE memory_id = $1')) {
      const row = rows.get(p[0]);
      if (row && (!sql.includes("AND state = 'saving'") || row.state === 'saving')) rows.delete(p[0]);
      return [];
    }
    if (sql.startsWith('SELECT recall_enabled FROM')) {
      return preferences.has(p[0]) ? [{ recall_enabled: preferences.get(p[0]) }] : [];
    }
    if (sql.startsWith('INSERT INTO') && sql.includes('memory_preferences')) {
      preferences.set(p[0], params[1] as boolean);
      return [];
    }
    if (sql.startsWith('DELETE FROM') && sql.includes('memory_preferences')) {
      preferences.delete(p[0]);
      return [];
    }
    throw new Error(`fakeMemoryDb does not answer: ${sql}`);
  }

  return {
    rows,
    preferences,
    personaHistory,
    statements,
    query(text: string, params: unknown[] = []) {
      statements.push({ text, params });
      try {
        return Promise.resolve({ rows: run(text, params) });
      } catch (error) {
        return Promise.reject(error as Error);
      }
    },
  };
}

export function fakeMemoryStore(storeId = 'test-app-memory') {
  const entries = new Map<string, ManagedMemoryEntry>();
  let next = 1;
  const failures = { create: false, createAfterWrite: false, remove: false, search: false, find: false };
  const client: MemoryStoreClient & {
    entries: typeof entries;
    failures: typeof failures;
    searchResults?: (actorId: string) => MemorySearchHit[];
    /** Runs after an entry is written and before create() answers, to interleave a concurrent request. */
    duringCreate?: () => Promise<void>;
  } = {
    storeId,
    entries,
    failures,
    create(entry) {
      if (failures.create) return Promise.reject(new MemoryStoreError('store down', 503));
      const entryId = `e${next++}`;
      entries.set(entryId, { entryId, ...entry });
      if (failures.createAfterWrite) return Promise.reject(new MemoryStoreError('timed out', null));
      const during = client.duringCreate;
      return during ? during().then(() => entryId) : Promise.resolve(entryId);
    },
    findByPath(actorId, path) {
      if (failures.find) return Promise.reject(new MemoryStoreError('store down', 503));
      return Promise.resolve([...entries.values()].filter((e) => e.actorId === actorId && e.path === path));
    },
    list(actorId) {
      return Promise.resolve([...entries.values()].filter((e) => e.actorId === actorId));
    },
    search(actorId) {
      if (failures.search) return Promise.reject(new MemoryStoreError('store down', 503));
      if (client.searchResults) return Promise.resolve(client.searchResults(actorId));
      return Promise.resolve(
        [...entries.values()].filter((e) => e.actorId === actorId).map((e) => ({ ...e, score: 1 }))
      );
    },
    remove(entryId) {
      if (failures.remove) return Promise.reject(new MemoryStoreError('store down', 503));
      entries.delete(entryId);
      return Promise.resolve();
    },
  };
  return client;
}
