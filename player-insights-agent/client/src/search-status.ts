export interface SearchStatus {
  state: 'off' | 'preparing' | 'ready' | 'empty' | 'unavailable';
  engine: 'lakebase' | 'standard';
  entries: number;
  unreadable: number;
  detail: string;
  builtAt: string | null;
  applied: boolean;
}

/** One sentence for administrators: what reference search is doing and what, if anything, to do. */
export function searchStatusSentence(status: SearchStatus): string {
  const ranking = status.engine === 'lakebase' ? 'Lakebase Search BM25 ranking' : 'Postgres text search ranking';
  const lead =
    status.state === 'ready'
      ? `Searching ${status.entries} table description${status.entries === 1 ? '' : 's'} with ${ranking}.`
      : status.state === 'preparing'
        ? 'Preparing Agent Search.'
        : status.state === 'empty'
          ? 'Nothing to search yet.'
          : status.state === 'off'
            ? ''
            : 'Agent Search is unavailable.';
  if (status.state === 'off') return '';
  return [lead, status.detail].filter(Boolean).join(' ');
}
