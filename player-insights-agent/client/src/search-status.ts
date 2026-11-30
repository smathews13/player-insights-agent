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
        ? 'Preparing reference search.'
        : status.state === 'empty'
          ? 'Nothing to search yet.'
          : status.state === 'off'
            ? ''
            : 'Reference search is unavailable.';
  const waiting =
    status.state === 'ready' && !status.applied ? 'Answers start using it once this app’s agent is next updated.' : '';
  return [lead, waiting, status.detail].filter(Boolean).join(' ');
}
