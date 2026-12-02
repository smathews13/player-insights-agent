export interface SetupStatus {
  needed: boolean;
  unnamedDomains: string[];
}

export function decodeSetupStatus(value: unknown): SetupStatus | null {
  if (!value || typeof value !== 'object') return null;
  const candidate = value as Record<string, unknown>;
  if (typeof candidate.needed !== 'boolean') return null;
  const domains = Array.isArray(candidate.unnamedDomains)
    ? candidate.unnamedDomains.filter(
        (domain): domain is string => typeof domain === 'string' && /^[a-z0-9.-]{1,253}$/.test(domain)
      )
    : [];
  return { needed: candidate.needed, unnamedDomains: domains.slice(0, 3) };
}

export const BRANDING_SETUP_HEADING = 'Set up this app for your organization';

/** The detail under the heading, naming the people who show as initials. */
export function brandingSetupSentence(unnamedDomains: readonly string[]): string {
  const people = unnamedDomains.map((domain) => `@${domain}`).join(', ');
  return (
    'Add your organization’s name and logo, and the app’s name and wording, in Settings. They are stored with ' +
    'this app, so later deploys keep them.' +
    (people ? ` People from ${people} show as initials until their organization is named.` : '')
  );
}

/** Administrators only, until branding is set up, and not after "Not now" this session. */
export function showsSetupPrompt(input: { enabled: boolean; hidden: boolean; status: SetupStatus | null }): boolean {
  return input.enabled && !input.hidden && input.status?.needed === true;
}
