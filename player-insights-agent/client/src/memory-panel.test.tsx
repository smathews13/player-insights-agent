import { renderToStaticMarkup } from 'react-dom/server';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { MemoryPanel } from './MemorySheet';
import { AccountMenuPanel } from './AccountMenuPanel';
import { forgetMemory, loadMemories, MemoryApiError, type MemoryOverview } from './memory-api';

const OVERVIEW: MemoryOverview = {
  status: 'on',
  detail: '',
  scope: 'While you ask as Label analyst',
  recall: true,
  limit: 500,
  memories: [
    { id: 'm1', text: 'Prefer bar charts.', state: 'active', createdAt: '2026-11-30T10:00:00Z' },
    { id: 'm2', text: 'Weeks start on Monday.', state: 'deleting', createdAt: '2026-11-29T10:00:00Z' },
  ],
};

const never = () => new Promise<MemoryOverview>(() => undefined);

describe('saved preferences panel', () => {
  it('shows whose preferences these are, what each one is doing, and the controls', () => {
    const markup = renderToStaticMarkup(<MemoryPanel initial={OVERVIEW} load={never} />);
    expect(markup).toContain('While you ask as Label analyst');
    expect(markup).toContain('never');
    expect(markup).toContain('Prefer bar charts.');
    expect(markup).toContain('Being removed. It is no longer used in answers.');
    expect(markup).toContain('Save preference');
    expect(markup).toContain('aria-label="Use my saved preferences in answers"');
    expect(markup).toContain('Remove everything saved here');
    expect(markup).toContain('role="status"');
  });

  it('offers removal but not saving while Memory is off', () => {
    const off: MemoryOverview = { ...OVERVIEW, status: 'off', detail: 'An administrator has not turned on Memory.' };
    const markup = renderToStaticMarkup(<MemoryPanel initial={off} load={never} />);
    expect(markup).toContain('An administrator has not turned on Memory.');
    expect(markup).not.toContain('Save preference');
    expect(markup).toContain('Remove this preference');
  });

  it('is reachable from the account menu', () => {
    const identity = { signedInAs: 'jordan.lee@example.com', executionMode: 'user-verified' as const };
    const withEntry = renderToStaticMarkup(
      <AccountMenuPanel identity={identity} role="consumer" onClose={() => {}} onOpenMemory={() => {}} />
    );
    expect(withEntry).toContain('Saved preferences');
    expect(
      renderToStaticMarkup(<AccountMenuPanel identity={identity} role="consumer" onClose={() => {}} />)
    ).not.toContain('Saved preferences');
  });
});

describe('saved preferences API', () => {
  afterEach(() => vi.unstubAllGlobals());

  it('reports a removal the server has not finished as pending', async () => {
    vi.stubGlobal(
      'fetch',
      vi.fn(() => Promise.resolve(new Response(JSON.stringify({ state: 'pending' }), { status: 202 })))
    );
    expect(await forgetMemory('m1')).toBe('pending');
  });

  it("surfaces the server's explanation when memory is unavailable", async () => {
    vi.stubGlobal(
      'fetch',
      vi.fn(() =>
        Promise.resolve(
          new Response(JSON.stringify({ detail: 'Reading your saved preferences failed.' }), { status: 503 })
        )
      )
    );
    await expect(loadMemories()).rejects.toEqual(new MemoryApiError('Reading your saved preferences failed.', 503));
  });
});
