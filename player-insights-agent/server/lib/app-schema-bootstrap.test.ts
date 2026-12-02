import { afterEach, describe, expect, it, vi } from 'vitest';

afterEach(() => {
  vi.unstubAllEnvs();
  vi.resetModules();
});

describe('Deploy-from-Git schema continuity', () => {
  it('keeps the existing schema owned by the unchanged app role', async () => {
    vi.stubEnv('LAKEBASE_ENDPOINT', 'projects/example/branches/production');
    vi.stubEnv('PLAYER_INSIGHTS_TARGET', '');
    vi.stubEnv('PLAYER_INSIGHTS_APP_SCHEMA', 'player_insights');
    vi.resetModules();

    const { preserveOwnedAppSchema } = await import('./app-schema-bootstrap');
    const schema = await preserveOwnedAppSchema({
      query: vi.fn().mockResolvedValue({
        rows: [{ nspname: 'player_insights_greenfield' }, { nspname: 'astrolabe' }],
      }),
    });
    const { APP_SCHEMA } = await import('../../shared/app-schema');

    expect(schema).toBe('player_insights_greenfield');
    expect(APP_SCHEMA).toBe('player_insights_greenfield');
  });

  function ownedStores(
    stores: Record<string, { release?: string | null; conversations?: number; last?: string | null; fails?: boolean }>
  ) {
    const answer = (text: string): { rows: Record<string, unknown>[] } => {
      if (text.includes('pg_namespace')) {
        return {
          rows: Object.keys(stores).map((nspname) => ({ nspname, has_decisions: true, has_conversations: true })),
        };
      }
      const name = Object.keys(stores).find((schema) => text.includes(`"${schema}".`));
      const store = name ? stores[name] : undefined;
      if (!store || store.fails) throw new Error('relation does not exist');
      if (text.includes('deployment_decisions')) return { rows: [{ at: store.release ?? null }] };
      return { rows: [{ n: store.conversations ?? 0, at: store.last ?? null }] };
    };
    return vi.fn((text: string) => {
      try {
        return Promise.resolve(answer(text));
      } catch (error) {
        return Promise.reject(error as Error);
      }
    });
  }

  async function chooseFrom(query: ReturnType<typeof ownedStores>) {
    vi.stubEnv('LAKEBASE_ENDPOINT', 'projects/example/branches/production');
    vi.stubEnv('PLAYER_INSIGHTS_TARGET', '');
    vi.stubEnv('PLAYER_INSIGHTS_APP_SCHEMA', '');
    vi.resetModules();
    const { preserveOwnedAppSchema } = await import('./app-schema-bootstrap');
    return preserveOwnedAppSchema({ query });
  }

  it('keeps the store the last bundle release ran against, not an older empty one left beside it', async () => {
    const schema = await chooseFrom(
      ownedStores({
        player_insights_agent: { release: null, conversations: 0, last: null },
        player_insights_example_v2: { release: '2026-12-02T00:19:25Z', conversations: 115, last: '2026-11-13T18:24:26Z' },
      })
    );
    expect(schema).toBe('player_insights_example_v2');
  });

  it('prefers the most recent release record when more than one store has one', async () => {
    const schema = await chooseFrom(
      ownedStores({
        player_insights_old: { release: '2026-06-01T00:00:00Z', conversations: 900, last: '2026-12-01T00:00:00Z' },
        player_insights_live: { release: '2026-11-30T00:00:00Z', conversations: 12, last: '2026-11-30T00:00:00Z' },
      })
    );
    expect(schema).toBe('player_insights_live');
  });

  it('falls back to the store with the latest conversation when no release was recorded', async () => {
    const schema = await chooseFrom(
      ownedStores({
        player_insights_agent: { conversations: 0 },
        player_insights_renamed: { conversations: 40, last: '2026-11-20T00:00:00Z' },
      })
    );
    expect(schema).toBe('player_insights_renamed');
  });

  it('still chooses when one store cannot be read', async () => {
    const schema = await chooseFrom(
      ownedStores({
        player_insights_agent: { fails: true },
        player_insights_live: { release: '2026-11-30T00:00:00Z', conversations: 3 },
      })
    );
    expect(schema).toBe('player_insights_live');
  });

  it('uses the canonical schema for a new Git app with no existing owned store', async () => {
    vi.stubEnv('LAKEBASE_ENDPOINT', 'projects/example/branches/production');
    vi.stubEnv('PLAYER_INSIGHTS_TARGET', '');
    vi.stubEnv('PLAYER_INSIGHTS_APP_SCHEMA', 'player_insights');
    vi.resetModules();

    const { preserveOwnedAppSchema } = await import('./app-schema-bootstrap');
    const schema = await preserveOwnedAppSchema({
      query: vi.fn().mockResolvedValue({ rows: [] }),
    });

    expect(schema).toBe('player_insights_agent');
  });
});
