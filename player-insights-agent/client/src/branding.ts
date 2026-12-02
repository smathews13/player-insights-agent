/**
 * The deployment's branding, loaded once after sign-in and shared by every
 * surface that shows the app's name, logo or wording.
 *
 * The name is also remembered in this browser, so the tab title and the first
 * loading screen use it before the server has answered.
 */
import { useSyncExternalStore } from 'react';
import {
  brandAppName,
  brandingFromResponse,
  brandShortName,
  compactBrandName,
  EMPTY_BRANDING,
  type BrandingDocument,
  type BrandingSettings,
} from '../../shared/branding';

const NAME_CACHE_KEY = 'pia.branding-name.v1';

const EMPTY_DOCUMENT: BrandingDocument = { settings: EMPTY_BRANDING, logoUrl: null, revision: 0 };
let current: BrandingDocument = EMPTY_DOCUMENT;
/** Whether the server's branding has arrived, and why not when it failed. */
let loadState: { loaded: boolean; error: string } = { loaded: false, error: '' };
const listeners = new Set<() => void>();

function remembered(): Pick<BrandingSettings, 'appName' | 'appShortName'> | null {
  try {
    const raw = window.localStorage.getItem(NAME_CACHE_KEY);
    if (!raw) return null;
    const parsed = JSON.parse(raw) as { appName?: unknown; appShortName?: unknown };
    return {
      appName: typeof parsed.appName === 'string' ? parsed.appName.slice(0, 60) : '',
      appShortName: typeof parsed.appShortName === 'string' ? parsed.appShortName.slice(0, 12) : '',
    };
  } catch {
    return null;
  }
}

/** The app name this browser last saw, for screens drawn before branding loads. */
export function rememberedAppName(): string {
  return brandAppName(typeof window === 'undefined' ? null : remembered());
}

function publish(next: BrandingDocument): void {
  current = next;
  loadState = { loaded: true, error: '' };
  try {
    window.localStorage.setItem(
      NAME_CACHE_KEY,
      JSON.stringify({ appName: next.settings.appName, appShortName: next.settings.appShortName })
    );
  } catch {
    // A private window without storage still shows the loaded branding.
  }
  if (typeof window !== 'undefined') window.document.title = brandAppName(next.settings);
  for (const listener of listeners) listener();
}

export function setBranding(next: BrandingDocument): void {
  publish(next);
}

export function currentBranding(): BrandingDocument {
  return current;
}

/** Loaded, still loading, or failed with a reason, for the editor. */
export function brandingLoadState(): { loaded: boolean; error: string } {
  return loadState;
}

export function useBrandingLoadState(): { loaded: boolean; error: string } {
  return useSyncExternalStore(
    (listener) => {
      listeners.add(listener);
      return () => listeners.delete(listener);
    },
    () => loadState,
    () => loadState
  );
}

export function useBranding(): BrandingDocument {
  return useSyncExternalStore(
    (listener) => {
      listeners.add(listener);
      return () => listeners.delete(listener);
    },
    () => current,
    // The app does not render on a server; static rendering (tests) sees what is loaded.
    () => current
  );
}

/** The app's display names, with the product defaults where nothing is set. */
export function useBrandNames(): { appName: string; shortName: string; compactName: string; custom: boolean } {
  const { settings } = useBranding();
  return {
    appName: brandAppName(settings),
    shortName: brandShortName(settings),
    compactName: compactBrandName(settings),
    custom: Boolean(settings.appName),
  };
}

function failLoad(error: string): null {
  loadState = { loaded: false, error };
  for (const listener of listeners) listener();
  return null;
}

export async function loadBranding(): Promise<BrandingDocument | null> {
  try {
    const response = await fetch('/api/branding', { credentials: 'same-origin' });
    if (!response.ok) return failLoad('Branding could not be read. Nothing can be saved until it loads.');
    const loaded = brandingFromResponse(await response.json());
    if (!loaded) return failLoad('The server answered with branding this page cannot read.');
    publish(loaded);
    return loaded;
  } catch {
    return failLoad('Branding could not be read. Nothing can be saved until it loads.');
  }
}

async function brandingCall(path: string, init: RequestInit): Promise<BrandingDocument> {
  const response = await fetch(path, { credentials: 'same-origin', ...init });
  const body = (await response.json().catch(() => ({}))) as { detail?: unknown };
  if (!response.ok) {
    throw new Error(typeof body.detail === 'string' ? body.detail : 'Branding was not saved.');
  }
  const saved = brandingFromResponse(body);
  if (!saved) throw new Error('The server answered with branding this page cannot read.');
  publish(saved);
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
