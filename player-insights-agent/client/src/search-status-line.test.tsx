import { renderToStaticMarkup } from 'react-dom/server';
import { describe, expect, it } from 'vitest';
import { SearchStatusLine } from './SearchStatusLine';
import { searchStatusSentence, type SearchStatus } from './search-status';

const READY: SearchStatus = {
  state: 'ready',
  engine: 'standard',
  entries: 12,
  unreadable: 0,
  detail: '',
  builtAt: '2026-11-30T00:00:00Z',
  applied: true,
};

describe('reference search status line', () => {
  it('says what is being searched and how', () => {
    expect(searchStatusSentence(READY)).toBe('Searching 12 table descriptions with Postgres text search ranking.');
    expect(searchStatusSentence({ ...READY, engine: 'lakebase', entries: 1 })).toBe(
      'Searching 1 table description with Lakebase Search BM25 ranking.'
    );
  });

  it('passes on what an administrator can do, and says nothing while it is off', () => {
    expect(searchStatusSentence({ ...READY, detail: 'Grant BROWSE.' })).toBe(
      'Searching 12 table descriptions with Postgres text search ranking. Grant BROWSE.'
    );
    expect(searchStatusSentence({ ...READY, state: 'unavailable', detail: 'No vector extension.' })).toBe(
      'Agent Search is unavailable. No vector extension.'
    );
    expect(searchStatusSentence({ ...READY, state: 'off', detail: 'Not turned on.' })).toBe('');
  });

  it('renders nothing while loading or when turned off without a reason', () => {
    expect(renderToStaticMarkup(<SearchStatusLine />)).toBe('');
    expect(renderToStaticMarkup(<SearchStatusLine initial={{ ...READY, state: 'off', detail: '' }} />)).toBe('');
    expect(renderToStaticMarkup(<SearchStatusLine initial={READY} />)).toContain('class="exp-feature-live-status"');
  });
});
