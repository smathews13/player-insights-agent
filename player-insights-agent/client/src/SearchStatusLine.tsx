import { useEffect, useState } from 'react';
import { searchStatusSentence, type SearchStatus } from './search-status';

export function SearchStatusLine({ initial = null }: { initial?: SearchStatus | null }) {
  const [status, setStatus] = useState<SearchStatus | null>(initial);
  useEffect(() => {
    if (initial) return;
    let live = true;
    fetch('/api/admin/search', { credentials: 'same-origin' })
      .then((response) => (response.ok ? (response.json() as Promise<SearchStatus>) : null))
      .then((body) => {
        if (live && body) setStatus(body);
      })
      .catch(() => undefined);
    return () => {
      live = false;
    };
  }, [initial]);
  const sentence = status ? searchStatusSentence(status) : '';
  return sentence ? (
    <p className="exp-feature-live-status" role="status">
      {sentence}
    </p>
  ) : null;
}
