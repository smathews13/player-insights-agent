/**
 * Saving branding and logos. Administrators only, so it stays out of the code
 * every reader loads on the first screen.
 */
import { brandingFromResponse, type BrandingDocument, type BrandingSettings } from '../../shared/branding';
import { setBranding } from './branding';

/** A save refused because someone else saved first. */
export class BrandingConflictError extends Error {}

async function brandingCall(path: string, init: RequestInit): Promise<BrandingDocument> {
  const response = await fetch(path, { credentials: 'same-origin', ...init });
  const body = (await response.json().catch(() => ({}))) as { detail?: unknown };
  if (!response.ok) {
    const message = typeof body.detail === 'string' ? body.detail : 'Branding was not saved.';
    throw response.status === 409 ? new BrandingConflictError(message) : new Error(message);
  }
  const saved = brandingFromResponse(body);
  if (!saved) throw new Error('The server answered with branding this page cannot read.');
  setBranding(saved);
  return saved;
}

export function saveBranding(revision: number, settings: BrandingSettings): Promise<BrandingDocument> {
  return brandingCall('/api/admin/branding', {
    method: 'PUT',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ revision, settings }),
  });
}

export function uploadBrandingLogo(file: Blob): Promise<BrandingDocument> {
  return brandingCall('/api/admin/branding/logo', {
    method: 'PUT',
    headers: { 'content-type': 'application/octet-stream' },
    body: file,
  });
}

export function removeBrandingLogo(): Promise<BrandingDocument> {
  return brandingCall('/api/admin/branding/logo', { method: 'DELETE' });
}

async function organizationLogoCall(domain: string, init: RequestInit): Promise<void> {
  const response = await fetch(`/api/admin/organizations/${encodeURIComponent(domain)}/logo`, {
    credentials: 'same-origin',
    ...init,
  });
  if (!response.ok) {
    const body = (await response.json().catch(() => ({}))) as { detail?: unknown };
    throw new Error(typeof body.detail === 'string' ? body.detail : 'The logo was not saved.');
  }
}

export function uploadOrganizationLogo(domain: string, file: Blob): Promise<void> {
  return organizationLogoCall(domain, {
    method: 'PUT',
    headers: { 'content-type': 'application/octet-stream' },
    body: file,
  });
}

export function removeOrganizationLogo(domain: string): Promise<void> {
  return organizationLogoCall(domain, { method: 'DELETE' });
}
