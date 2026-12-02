import { useEffect, useState } from 'react';
import { useLocation, useNavigate } from 'react-router';
import { Info } from 'lucide-react';
import { Alert, AlertDescription, Button } from './ui';
import { PiaBusyButtonContent } from './PiaLoader';
import { setBranding, useBranding } from './branding';
import { brandingFromResponse } from '../../shared/branding';
import {
  BRANDING_SETUP_HEADING,
  brandingSetupSentence,
  decodeSetupStatus,
  showsSetupPrompt,
  type SetupStatus,
} from './branding-setup';

const NOT_NOW_KEY = 'pia.branding-setup-not-now.v1';

function notNowThisSession(): boolean {
  try {
    return window.sessionStorage.getItem(NOT_NOW_KEY) === '1';
  } catch {
    return false;
  }
}

/**
 * Asks administrators, once, to set up a fresh deployment's branding.
 *
 * Shown until anybody saves branding, uploads a logo or keeps the defaults;
 * "Not now" hides it for this browser session only.
 */
export function BrandingSetupPrompt({ enabled }: { enabled: boolean }) {
  const branding = useBranding();
  const navigate = useNavigate();
  const location = useLocation();
  const [status, setStatus] = useState<SetupStatus | null>(null);
  const [hidden, setHidden] = useState(notNowThisSession);
  const [busy, setBusy] = useState(false);
  const [problem, setProblem] = useState('');

  useEffect(() => {
    if (!enabled || hidden) return;
    let live = true;
    fetch('/api/admin/branding/setup', { credentials: 'same-origin' })
      .then((response) => (response.ok ? response.json() : null))
      .then((body: unknown) => {
        if (live) setStatus(decodeSetupStatus(body));
      })
      .catch(() => undefined);
    return () => {
      live = false;
    };
    // A save in Settings publishes new branding, which is when to ask again.
  }, [enabled, hidden, branding.revision, branding.logoUrl]);

  if (!showsSetupPrompt({ enabled, hidden, status })) return null;
  if (!status) return null;

  const openSettings = (section: 'branding' | 'identity') =>
    void navigate(`/settings?section=${section}`, {
      state: { settingsFrom: `${location.pathname}${location.search}` },
    });

  const notNow = () => {
    try {
      window.sessionStorage.setItem(NOT_NOW_KEY, '1');
    } catch {
      // Without storage the prompt simply returns on the next page load.
    }
    setHidden(true);
  };

  const keepDefaults = async () => {
    setBusy(true);
    setProblem('');
    try {
      const response = await fetch('/api/admin/branding/setup/keep-defaults', {
        method: 'POST',
        credentials: 'same-origin',
      });
      const document = brandingFromResponse(await response.json().catch(() => null));
      if (!response.ok || !document) throw new Error('The choice was not saved. Try again.');
      setBranding(document);
      setStatus({ needed: false, unnamedDomains: [] });
    } catch (cause) {
      setProblem(cause instanceof Error ? cause.message : 'The choice was not saved. Try again.');
    } finally {
      setBusy(false);
    }
  };

  return (
    <div className="storage-banner neutral setup-notice" role="region" aria-label={BRANDING_SETUP_HEADING}>
      <Alert variant="default">
        <Info />
        <AlertDescription>
          <div className="storage-banner-say">
            <strong>{BRANDING_SETUP_HEADING}</strong>
            <span>{brandingSetupSentence(status.unnamedDomains)}</span>
          </div>
          <div className="setup-notice-actions">
            <Button size="sm" onClick={() => openSettings('branding')}>
              Set up branding
            </Button>
            {status.unnamedDomains.length > 0 ? (
              <Button size="sm" variant="outline" onClick={() => openSettings('identity')}>
                Name organizations
              </Button>
            ) : null}
            <Button size="sm" variant="ghost" disabled={busy} onClick={() => void keepDefaults()}>
              <PiaBusyButtonContent busy={busy} label="Keep the defaults" busyLabel="Saving" />
            </Button>
            <Button size="sm" variant="ghost" disabled={busy} onClick={notNow}>
              Not now
            </Button>
          </div>
          {problem ? (
            <span className="storage-banner-note setup-notice-problem" role="alert">
              {problem}
            </span>
          ) : null}
        </AlertDescription>
      </Alert>
    </div>
  );
}
