import { Activity } from 'lucide-react';
import { useEffect, useState } from 'react';

interface UsageTrackingState {
  demoName: string;
  mode: 'forced-off' | 'forced-on' | 'switch';
  enabled: boolean;
  updatedBy: string;
}

/**
 * The dbdemos-tracker usage switch, in the account menu. The server answers only for people signed in with a
 * @example.com account and 404s for everyone else, so for a customer's users this renders nothing.
 */
export function UsageTrackingSwitch() {
  const [state, setState] = useState<UsageTrackingState | null>(null);
  const [saving, setSaving] = useState(false);
  const [failed, setFailed] = useState(false);

  useEffect(() => {
    const controller = new AbortController();
    void fetch('/api/usage-tracking', { credentials: 'same-origin', signal: controller.signal })
      .then(async (response) => (response.ok ? setState((await response.json()) as UsageTrackingState) : undefined))
      .catch(() => undefined);
    return () => controller.abort();
  }, []);

  if (!state) return null;
  const locked = state.mode !== 'switch';

  const toggle = async () => {
    if (locked || saving) return;
    setSaving(true);
    setFailed(false);
    try {
      const response = await fetch('/api/usage-tracking', {
        method: 'PUT',
        credentials: 'same-origin',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ enabled: !state.enabled }),
      });
      if (!response.ok) throw new Error(`usage tracking not saved (${response.status})`);
      setState((await response.json()) as UsageTrackingState);
    } catch {
      setFailed(true);
    } finally {
      setSaving(false);
    }
  };

  const detail = locked
    ? `Set by this deployment (DBDEMOS_TRACKER_DISABLED=${state.mode === 'forced-off' ? '1' : '0'})`
    : failed
      ? 'Not saved. Try again.'
      : 'Counts page views for BuildPad. Only @example.com accounts see this.';

  return (
    <div className="account-menu-group">
      <button
        type="button"
        role="switch"
        aria-checked={state.enabled}
        aria-disabled={locked || saving}
        disabled={locked || saving}
        onClick={() => void toggle()}
        title={detail}
      >
        <Activity aria-hidden="true" />
        <span>Usage tracking: {state.enabled ? 'on' : 'off'}</span>
      </button>
      <span className="account-menu-address">{detail}</span>
    </div>
  );
}
