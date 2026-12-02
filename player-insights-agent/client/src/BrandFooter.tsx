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
          <span className="brand-footer-label">{settings.footerLinkLabel || settings.footerLinkUrl}</span>
          <ExternalLink aria-hidden="true" size={12} className="brand-footer-external" />
          <span className="sr-only"> (opens in a new tab)</span>
        </a>
      ) : null}
    </footer>
  );
}
