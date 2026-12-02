import { ExternalLink } from 'lucide-react';
import { useBranding } from './branding';

/** The deployment's own footer line and link, when an administrator set one. */
export function BrandFooter() {
  const { settings } = useBranding();
  if (!settings.footerText && !settings.footerLinkUrl) return null;
  return (
    <footer className="brand-footer">
      {settings.footerText ? <span>{settings.footerText}</span> : null}
      {settings.footerLinkUrl ? (
        <a href={settings.footerLinkUrl} target="_blank" rel="noreferrer noopener">
          {settings.footerLinkLabel || settings.footerLinkUrl}
          <ExternalLink aria-hidden="true" className="brand-footer-external" />
          <span className="sr-only"> (opens in a new tab)</span>
        </a>
      ) : null}
    </footer>
  );
}
