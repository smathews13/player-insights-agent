import { describe, expect, it } from 'vitest';
import { fakeMemoryDb, fakeMemoryStore } from './__fixtures__/fake-memory';
import { eraseUserData } from './conversation-erasure';
import { memoryScopeFor } from './memory-scope';
import {
  MEMORIES_PER_PERSON,
  MEMORY_TEXT_MAX,
  MemoryRefusal,
  MemorySavePending,
  RECALL_LIMIT,
  clearMemories,
  forgetMemory,
  listMemories,
  memoryTextOrRefusal,
  recallMemories,
  saveMemory,
  writeRecallEnabled,
} from './memory-store';

const ANA = memoryScopeFor('ana@example.test', null)!;
const BEN = memoryScopeFor('ben@example.test', null)!;
const PERSONA = { id: 'persona-1', displayName: 'Label analyst' };
const ANA_AS_PERSONA = memoryScopeFor('ana@example.test', PERSONA)!;
const BEN_AS_PERSONA = memoryScopeFor('ben@example.test', PERSONA)!;

describe('whose memories a request touches', () => {
  it('needs a verified person', () => {
    expect(memoryScopeFor('', null)).toBeNull();
    expect(memoryScopeFor('not-an-address', PERSONA)).toBeNull();
  });

  it('keeps two people who share a persona apart, and a persona apart from asking as yourself', () => {
    const actors = new Set([ANA.actorId, BEN.actorId, ANA_AS_PERSONA.actorId, BEN_AS_PERSONA.actorId]);
    expect(actors.size).toBe(4);
    expect(ANA_AS_PERSONA.actorId).toContain('ana@example.test');
  });
});

describe('what may be saved', () => {
  it('refuses credentials, email addresses, empty and overlong text', () => {
    const token = 'dapi' + 'a1'.repeat(16);
    for (const text of [
      `use ${token}`,
      'password: hunter22',
      'send to ops@example.test',
      '  ',
      'x'.repeat(MEMORY_TEXT_MAX + 1),
    ]) {
      expect(() => memoryTextOrRefusal(text)).toThrow(MemoryRefusal);
    }
    expect(memoryTextOrRefusal('  Weeks start on Monday.  ')).toBe('Weeks start on Monday.');
  });
});

describe('saving, listing and forgetting', () => {
  it('saves to the store and lists only the caller in that scope', async () => {
    const db = fakeMemoryDb();
    const store = fakeMemoryStore();
    await saveMemory(db, store, ANA, ANA.email, 'Prefer bar charts.');
    await saveMemory(db, store, BEN, BEN.email, 'Prefer tables.');
    await saveMemory(db, store, ANA_AS_PERSONA, ANA.email, 'Lead with the label total.');

    expect((await listMemories(db, store, ANA, ANA.email)).map((m) => m.text)).toEqual(['Prefer bar charts.']);
    expect((await listMemories(db, store, ANA_AS_PERSONA, ANA.email)).map((m) => m.text)).toEqual([
      'Lead with the label total.',
    ]);
    expect((await listMemories(db, store, BEN_AS_PERSONA, BEN.email)).map((m) => m.text)).toEqual([]);
  });

  it("cannot forget another person's memory by naming its id", async () => {
    const db = fakeMemoryDb();
    const store = fakeMemoryStore();
    const saved = await saveMemory(db, store, ANA, ANA.email, 'Prefer bar charts.');
    expect(await forgetMemory(db, store, BEN, saved.id)).toBe('not_found');
    expect(store.entries.size).toBe(1);
    expect(await forgetMemory(db, store, ANA, saved.id)).toBe('removed');
    expect(store.entries.size).toBe(0);
    expect(db.rows.size).toBe(0);
  });

  it('reports a failed save and keeps no record of a memory the store never kept', async () => {
    const db = fakeMemoryDb();
    const store = fakeMemoryStore();
    store.failures.create = true;
    await expect(saveMemory(db, store, ANA, ANA.email, 'Prefer bar charts.')).rejects.toThrow('store down');
    expect(db.rows.size).toBe(0);
  });

  it('keeps a save the store wrote before failing to answer', async () => {
    const db = fakeMemoryDb();
    const store = fakeMemoryStore();
    store.failures.createAfterWrite = true;
    const saved = await saveMemory(db, store, ANA, ANA.email, 'Prefer bar charts.');
    expect(db.rows.get(saved.id)?.state).toBe('active');
  });

  it('caps how many preferences one person can hold', async () => {
    const db = fakeMemoryDb();
    const store = fakeMemoryStore();
    for (let i = 0; i < MEMORIES_PER_PERSON; i += 1) await saveMemory(db, store, ANA, ANA.email, `Preference ${i}`);
    await expect(saveMemory(db, store, ANA, ANA.email, 'One more')).rejects.toThrow(MemoryRefusal);
  });

  it('never reports a removal done before the store confirms it, and finishes it later', async () => {
    const db = fakeMemoryDb();
    const store = fakeMemoryStore();
    const saved = await saveMemory(db, store, ANA, ANA.email, 'Prefer bar charts.');
    store.failures.remove = true;
    expect(await forgetMemory(db, store, ANA, saved.id)).toBe('pending');
    expect(db.rows.get(saved.id)?.state).toBe('deleting');
    expect((await recallMemories(db, store, ANA, ANA.email, 'chart')).memories).toEqual([]);

    store.failures.remove = false;
    expect(await listMemories(db, store, ANA, ANA.email)).toEqual([]);
    expect(store.entries.size).toBe(0);
    expect(db.rows.size).toBe(0);
  });

  it('clears every scope the person saved under', async () => {
    const db = fakeMemoryDb();
    const store = fakeMemoryStore();
    await saveMemory(db, store, ANA, ANA.email, 'Prefer bar charts.');
    await saveMemory(db, store, ANA_AS_PERSONA, ANA.email, 'Lead with the label total.');
    await saveMemory(db, store, BEN, BEN.email, 'Prefer tables.');
    expect(await clearMemories(db, store, ANA.email)).toEqual({ removed: 2, pending: 0 });
    expect([...store.entries.values()].map((e) => e.content)).toEqual(['Prefer tables.']);
  });

  it('cannot forget a memory saved under another persona, and clears only the list the person is looking at', async () => {
    const db = fakeMemoryDb();
    const store = fakeMemoryStore();
    const mine = await saveMemory(db, store, ANA, ANA.email, 'Prefer bar charts.');
    const asPersona = await saveMemory(db, store, ANA_AS_PERSONA, ANA.email, 'Lead with the label total.');
    expect(await forgetMemory(db, store, ANA, asPersona.id)).toBe('not_found');
    expect(await clearMemories(db, store, ANA.email, { actorId: ANA.actorId })).toEqual({ removed: 1, pending: 0 });
    expect(db.rows.has(mine.id)).toBe(false);
    expect(db.rows.has(asPersona.id)).toBe(true);
  });

  it('does not bring back, or orphan, a memory deleted while its save was in flight', async () => {
    const db = fakeMemoryDb();
    const store = fakeMemoryStore();
    store.duringCreate = async () => {
      const [row] = [...db.rows.values()];
      expect(await forgetMemory(db, store, ANA, row.memory_id)).toBe('removed');
    };
    await expect(saveMemory(db, store, ANA, ANA.email, 'Prefer bar charts.')).rejects.toThrow(
      'removed while it was being saved'
    );
    expect(db.rows.size).toBe(0);
    expect(store.entries.size).toBe(0);
  });

  it('says a save may have worked when the store cannot say either way', async () => {
    const db = fakeMemoryDb();
    const store = fakeMemoryStore();
    store.failures.create = true;
    store.failures.find = true;
    await expect(saveMemory(db, store, ANA, ANA.email, 'Prefer bar charts.')).rejects.toThrow(MemorySavePending);
    expect([...db.rows.values()].map((row) => row.state)).toEqual(['saving']);
  });

  it('erasure also removes entries the app lost track of, under every persona the person used', async () => {
    const db = fakeMemoryDb();
    const store = fakeMemoryStore();
    db.personaHistory.set(ANA.email, [PERSONA.id]);
    await saveMemory(db, store, BEN, BEN.email, 'Prefer tables.');
    await store.create({
      actorId: ANA_AS_PERSONA.actorId,
      path: '/preferences/orphan.md',
      content: 'x',
      description: '',
    });
    await store.create({ actorId: ANA.actorId, path: '/preferences/orphan-2.md', content: 'y', description: '' });
    await clearMemories(db, store, ANA.email);
    expect([...store.entries.values()].map((e) => e.content)).toEqual(['Prefer tables.']);
  });

  it('strips invisible formatting characters from saved text', () => {
    expect(memoryTextOrRefusal('Prefer\u202e bar\u200b charts.\u2028')).toBe('Prefer bar charts.');
  });

  it('marks everything for removal when the store cannot be reached', async () => {
    const db = fakeMemoryDb();
    const store = fakeMemoryStore();
    await saveMemory(db, store, ANA, ANA.email, 'Prefer bar charts.');
    expect(await clearMemories(db, null, ANA.email)).toEqual({ removed: 0, pending: 1 });
    expect([...db.rows.values()].every((row) => row.state === 'deleting')).toBe(true);
  });
});

describe('recall', () => {
  it('returns only active entries this record lists for the caller, bounded', async () => {
    const db = fakeMemoryDb();
    const store = fakeMemoryStore();
    for (let i = 0; i < RECALL_LIMIT + 3; i += 1) await saveMemory(db, store, ANA, ANA.email, `Preference ${i}`);
    // An entry in the store with no record here, and one claiming another actor.
    store.entries.set('stray', {
      entryId: 'stray',
      actorId: ANA.actorId,
      path: '/preferences/00000000-0000-4000-8000-000000000000.md',
      content: 'stray',
      description: '',
    });
    const recalled = await recallMemories(db, store, ANA, ANA.email, 'how do I like answers');
    expect(recalled.status).toBe('used');
    expect(recalled.memories).toHaveLength(RECALL_LIMIT);
    expect(recalled.memories.map((m) => m.text)).not.toContain('stray');
  });

  it('is off when the person turned it off, and empty for somebody else', async () => {
    const db = fakeMemoryDb();
    const store = fakeMemoryStore();
    await saveMemory(db, store, ANA, ANA.email, 'Prefer bar charts.');
    expect((await recallMemories(db, store, BEN, BEN.email, 'chart')).status).toBe('none');
    expect((await recallMemories(db, store, ANA_AS_PERSONA, ANA.email, 'chart')).status).toBe('none');
    await writeRecallEnabled(db, ANA.email, false);
    expect((await recallMemories(db, store, ANA, ANA.email, 'chart')).status).toBe('off');
  });

  it('degrades to no memories when the store fails or is slow', async () => {
    const db = fakeMemoryDb();
    const store = fakeMemoryStore();
    await saveMemory(db, store, ANA, ANA.email, 'Prefer bar charts.');
    store.failures.search = true;
    expect(await recallMemories(db, store, ANA, ANA.email, 'chart')).toEqual({ status: 'unavailable', memories: [] });
    store.failures.search = false;
    store.search = () => new Promise(() => undefined);
    expect(await recallMemories(db, store, ANA, ANA.email, 'chart', 20)).toEqual({
      status: 'unavailable',
      memories: [],
    });
  });
});

describe('erasing a person', () => {
  it('removes their memories and recall choice, and says when the store has not confirmed', async () => {
    const db = fakeMemoryDb();
    const store = fakeMemoryStore();
    await saveMemory(db, store, ANA, ANA.email, 'Prefer bar charts.');
    await writeRecallEnabled(db, ANA.email, false);
    const base = {
      query: (text: string, params?: unknown[]) =>
        /memory_/.test(text) ? db.query(text, params) : Promise.resolve({ rows: [] }),
    };

    store.failures.remove = true;
    const first = await eraseUserData(base, 'Ana@Example.test', store);
    expect(first).toMatchObject({ memories: 0, memoriesPending: 1 });
    expect(db.preferences.has(ANA.email)).toBe(false);

    store.failures.remove = false;
    expect(await eraseUserData(base, ANA.email, store)).toMatchObject({ memories: 1, memoriesPending: 0 });
    expect(store.entries.size).toBe(0);
  });
});
