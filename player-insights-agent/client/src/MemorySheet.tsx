import { Trash2 } from 'lucide-react';
import { useCallback, useEffect, useState } from 'react';
import {
  clearMemories,
  forgetMemory,
  loadMemories,
  saveMemory,
  setRecall,
  type MemoryOverview,
  type SavedMemory,
} from './memory-api';
import { Button, Sheet, SheetContent, SheetHeader, SheetTitle, Switch, Textarea } from './ui';

const STATE_NOTE: Record<SavedMemory['state'], string> = {
  active: '',
  saving: 'Still saving',
  deleting: 'Being removed. It is no longer used in answers.',
};

/** What a person can see and change about the preferences the app remembers for them. */
export function MemoryPanel({
  initial = null,
  load = loadMemories,
}: {
  initial?: MemoryOverview | null;
  load?: () => Promise<MemoryOverview>;
}) {
  const [overview, setOverview] = useState<MemoryOverview | null>(initial);
  const [draft, setDraft] = useState('');
  const [busy, setBusy] = useState(false);
  const [message, setMessage] = useState('');

  const refresh = useCallback(async () => {
    try {
      setOverview(await load());
    } catch (error) {
      setMessage((error as Error).message);
    }
  }, [load]);

  useEffect(() => {
    void refresh();
  }, [refresh]);

  const act = async (work: () => Promise<string>) => {
    setBusy(true);
    setMessage('');
    try {
      setMessage(await work());
      await refresh();
    } catch (error) {
      setMessage((error as Error).message);
    } finally {
      setBusy(false);
    }
  };

  if (!overview) {
    return <p className="memory-panel-note">{message || 'Loading your saved preferences…'}</p>;
  }

  const canSave = overview.status === 'on';
  return (
    <div className="memory-panel">
      <p className="memory-panel-note">
        Preferences you save here, such as how you like answers laid out, are used in your later questions. They never
        change what data you can see, and the question you ask always wins over a saved preference.
      </p>
      {overview.status !== 'on' && overview.detail ? <p className="memory-panel-note">{overview.detail}</p> : null}
      {overview.status === 'on' && overview.applied === false ? (
        <p className="memory-panel-note">
          What you save is kept now. It starts shaping answers once this app’s agent is next updated.
        </p>
      ) : null}
      <p className="memory-panel-scope">{overview.scope}</p>
      {canSave ? (
        <form
          className="memory-panel-form"
          onSubmit={(event) => {
            event.preventDefault();
            const text = draft.trim();
            if (!text) return;
            void act(async () => {
              const saved = await saveMemory(text);
              setDraft('');
              return saved === 'pending'
                ? 'The store did not confirm the save. Check this list in a minute before saving it again.'
                : 'Saved.';
            });
          }}
        >
          <Textarea
            aria-label="Preference to remember"
            placeholder="For example: start weeks on Monday, and lead with a one-line summary."
            value={draft}
            maxLength={overview.limit}
            onChange={(event) => setDraft(event.target.value)}
            disabled={busy}
          />
          <Button type="submit" disabled={busy || !draft.trim()}>
            Save preference
          </Button>
        </form>
      ) : null}
      {overview.memories.length === 0 ? (
        <p className="memory-panel-note">Nothing saved.</p>
      ) : (
        <ul className="memory-panel-list" aria-label="Saved preferences">
          {overview.memories.map((memory) => (
            <li key={memory.id}>
              <span className="memory-panel-text">{memory.text || '(text unavailable)'}</span>
              {STATE_NOTE[memory.state] ? <span className="memory-panel-state">{STATE_NOTE[memory.state]}</span> : null}
              <Button
                variant="ghost"
                size="icon"
                aria-label="Remove this preference"
                disabled={busy || memory.state === 'saving'}
                onClick={() =>
                  void act(async () =>
                    (await forgetMemory(memory.id)) === 'pending'
                      ? 'Marked for removal. It is no longer used in answers and will finish shortly.'
                      : 'Removed.'
                  )
                }
              >
                <Trash2 aria-hidden="true" />
              </Button>
            </li>
          ))}
        </ul>
      )}
      <label className="memory-panel-recall">
        <Switch
          checked={overview.recall}
          disabled={busy}
          onCheckedChange={(recall) =>
            void act(async () =>
              (await setRecall(recall)) ? 'Saved preferences will be used.' : 'Saved preferences will not be used.'
            )
          }
          aria-label="Use my saved preferences in answers"
        />
        <span>Use my saved preferences in answers</span>
      </label>
      {overview.memories.length > 0 ? (
        <Button
          variant="outline"
          disabled={busy}
          onClick={() =>
            void act(async () => {
              const outcome = await clearMemories();
              return outcome.pending > 0
                ? `${outcome.pending} still being removed. They are no longer used in answers.`
                : 'Everything saved here has been removed.';
            })
          }
        >
          Remove everything saved here
        </Button>
      ) : null}
      <p className="memory-panel-status" role="status" aria-live="polite">
        {message}
      </p>
    </div>
  );
}

export function MemorySheet({ open, onOpenChange }: { open: boolean; onOpenChange: (open: boolean) => void }) {
  return (
    <Sheet open={open} onOpenChange={onOpenChange}>
      <SheetContent side="right" className="memory-sheet">
        <SheetHeader>
          <SheetTitle>Saved preferences</SheetTitle>
        </SheetHeader>
        {open ? <MemoryPanel /> : null}
      </SheetContent>
    </Sheet>
  );
}
