import { useEffect, useState } from 'react';
import { ExperimentalFeatureName, ExperimentalStatus } from './ExperimentalBadge';
import { Switch } from './ui';

interface UsageTrackingState {
  demoName: string;
  mode: 'forced-off' | 'forced-on' | 'switch';
  enabled: boolean;
  updatedBy: string;
}

/**
 * The dbdemos-tracker usage switch, a row of Settings > Experimental. The server answers only for people signed in
 * with a @example.com account and 404s for everyone else, so for a customer's users this renders nothing. It
 * saves on its own, like the Resource tags row: the switch is a deployment setting, not part of the draft.
 */
export function UsageTrackingRow() {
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

  const save = async (enabled: boolean) => {
    if (locked || saving) return;
    setSaving(true);
    setFailed(false);
    try {
      const response = await fetch('/api/usage-tracking', {
        method: 'PUT',
        credentials: 'same-origin',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ enabled }),
      });
      if (!response.ok) throw new Error(`usage tracking not saved (${response.status})`);
      setState((await response.json()) as UsageTrackingState);
    } catch {
      setFailed(true);
    } finally {
      setSaving(false);
    }
  };

  const note = locked
    ? `Set by this deployment (DBDEMOS_TRACKER_DISABLED=${state.mode === 'forced-off' ? '1' : '0'}).`
    : failed
      ? 'Not saved. Try again.'
      : 'Reports one anonymous view per page opened to dbdemos-tracker, for Buildpad usage. Only Databricks employees (databricks.com accounts) see this row.';

  return (
    <tr>
      <td>
        <ExperimentalFeatureName kind="usage-tracking">Usage tracking</ExperimentalFeatureName>
        <p className="settings-row-note">{note}</p>
      </td>
      <td className="exp-feature-status">
        <ExperimentalStatus on={state.enabled} />
      </td>
      <td className="exp-feature-control">
        <div className="exp-feature-control-inner">
          <Switch
            checked={state.enabled}
            disabled={locked || saving}
            onCheckedChange={(enabled) => void save(enabled)}
            aria-label="Report page views to dbdemos-tracker"
          />
        </div>
      </td>
    </tr>
  );
}
