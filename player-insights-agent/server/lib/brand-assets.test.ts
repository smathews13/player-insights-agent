import { describe, expect, it } from 'vitest';
import type { AdminStore } from './admin-identity';
import { readBranding } from './brand-assets';

function storeWith(settings: Record<string, unknown>): AdminStore {
  return {
    query: () => Promise.resolve({ rows: [{ settings, logo_updated_at: null, revision: 4 }] }),
  } as unknown as AdminStore;
}

describe('reading saved branding', () => {
  it('keeps a list saved before the three-question limit, trimmed, instead of dropping every field', async () => {
    const document = await readBranding(
      storeWith({ appName: 'Acme Insights', exampleQuestions: ['a', 'b', 'c', 'd', 'e', 'f'] }),
      { maxAgeMs: 0 }
    );
    expect(document.settings.appName).toBe('Acme Insights');
    expect(document.settings.exampleQuestions).toEqual(['a', 'b', 'c']);
    expect(document.revision).toBe(4);
  });
});
