import { useState } from 'react';
import { Building2 } from 'lucide-react';
import type { OrganizationMapping } from '../../shared/organization-contract';
import { ORGANIZATION_LOGOS } from './organization-logos';
import './styles/organization-avatar.css';

/**
 * The organization beside a roster identity.
 *
 * An administrator-uploaded logo wins, drawn as an image (never inline markup).
 * Canonical organizations use the local mark named by the shared manifest.
 * Configured organizations keep their supplied monogram; an unrecognized full
 * domain gets its stable derived monogram without claiming a company identity.
 * Only an identity with no resolvable domain uses the neutral building glyph.
 */
export function OrganizationAvatar({ organization }: { organization: OrganizationMapping }) {
  // An uploaded logo that fails to load falls back to the local mark or monogram.
  const [failed, setFailed] = useState('');
  const image = organization.logoUrl && organization.logoUrl !== failed ? organization.logoUrl : undefined;
  const logo = image ? undefined : ORGANIZATION_LOGOS[organization.logoKey];
  const unknown = organization.fallback === 'building';
  const markClass = `roster-organization-mark roster-organization-mark--${
    logo || image ? 'logo' : unknown ? 'fallback' : 'monogram'
  }`;

  const attributes = {
    className: markClass,
    role: 'img',
    'aria-label': organization.ariaLabel,
    title: organization.name,
    'data-organization-id': organization.id,
    'data-organization-domain': organization.domain || undefined,
    'data-organization-mark': 'raw',
  } as const;

  if (image) {
    return (
      <span {...attributes} className={`${markClass} roster-organization-mark--image`}>
        <img
          className="roster-organization-logo-image"
          src={image}
          alt=""
          aria-hidden="true"
          onError={() => setFailed(image)}
        />
      </span>
    );
  }

  if (logo) {
    return <span {...attributes} dangerouslySetInnerHTML={{ __html: logo }} />;
  }

  return (
    <span {...attributes}>
      {unknown ? (
        <Building2 className="roster-organization-fallback" aria-hidden="true" />
      ) : (
        <span aria-hidden="true">{organization.monogram}</span>
      )}
    </span>
  );
}
