/**
 * A deployment's own branding: the app's name and logo, and the words on the
 * sign-in card, the home page and the footer.
 *
 * Stored in the deployment's Lakebase and edited in Settings, so it survives
 * every Deploy from Git and nothing customer-specific has to ship in the code.
 * Every field is optional; an empty one shows the product default.
 */

export const DEFAULT_APP_NAME = 'Player Insights Agent';
export const DEFAULT_APP_SHORT_NAME = 'PIA';
export const MAX_EXAMPLE_QUESTIONS = 6;
export const MAX_BRAND_IMAGE_BYTES = 256 * 1024;
export const BRAND_IMAGE_TYPES = ['image/png', 'image/jpeg', 'image/webp'] as const;

export interface BrandingSettings {
  appName: string;
  appShortName: string;
  signInText: string;
  homeWelcome: string;
  exampleQuestions: string[];
  footerText: string;
  footerLinkLabel: string;
  footerLinkUrl: string;
}

export const EMPTY_BRANDING: BrandingSettings = {
  appName: '',
  appShortName: '',
  signInText: '',
  homeWelcome: '',
  exampleQuestions: [],
  footerText: '',
  footerLinkLabel: '',
  footerLinkUrl: '',
};

const TEXT_LIMITS: Record<Exclude<keyof BrandingSettings, 'exampleQuestions'>, number> = {
  appName: 60,
  appShortName: 12,
  signInText: 600,
  homeWelcome: 160,
  footerText: 200,
  footerLinkLabel: 60,
  footerLinkUrl: 500,
};

export interface BrandingDocument {
  settings: BrandingSettings;
  /** Same-origin URL of the uploaded app logo, versioned, or null for the product mark. */
  logoUrl: string | null;
  revision: number;
}

export function brandingLogoUrl(version: number): string {
  return `/api/branding/logo?v=${Math.trunc(version)}`;
}

/** The name to show, falling back to the product's. */
export function brandAppName(settings: Pick<BrandingSettings, 'appName'> | null | undefined): string {
  return settings?.appName || DEFAULT_APP_NAME;
}

export function brandShortName(
  settings: Pick<BrandingSettings, 'appName' | 'appShortName'> | null | undefined
): string {
  return settings?.appShortName || (settings?.appName ? settings.appName : DEFAULT_APP_SHORT_NAME);
}

/** The name for tight spots such as button labels: the full name when short, the short name otherwise. */
export function compactBrandName(
  settings: Pick<BrandingSettings, 'appName' | 'appShortName'> | null | undefined
): string {
  const full = brandAppName(settings);
  return full.length <= 24 ? full : settings?.appShortName || `${full.slice(0, 23)}…`;
}

/** The settings with blank example questions dropped, as the home page shows them. */
export function visibleExampleQuestions(settings: Pick<BrandingSettings, 'exampleQuestions'>): string[] {
  return settings.exampleQuestions.map((question) => question.trim()).filter(Boolean);
}

/**
 * The decoder for the payload the client receives. The server already cleaned
 * every field; this keeps shapes and lengths honest without a schema library,
 * because it runs on the first screen.
 */
export function brandingFromResponse(value: unknown): BrandingDocument | null {
  if (!value || typeof value !== 'object') return null;
  const candidate = value as Record<string, unknown>;
  const raw = (candidate.settings ?? {}) as Record<string, unknown>;
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return null;
  const known = new Set<string>([...Object.keys(TEXT_LIMITS), 'exampleQuestions']);
  if (Object.keys(raw).some((key) => !known.has(key))) return null;
  const settings: BrandingSettings = { ...EMPTY_BRANDING };
  for (const [key, limit] of Object.entries(TEXT_LIMITS) as [keyof typeof TEXT_LIMITS, number][]) {
    const field = raw[key] ?? '';
    if (typeof field !== 'string' || field.length > limit) return null;
    settings[key] = field;
  }
  if (settings.footerLinkUrl && !settings.footerLinkUrl.startsWith('https://')) return null;
  const examples = raw.exampleQuestions ?? [];
  if (
    !Array.isArray(examples) ||
    examples.length > MAX_EXAMPLE_QUESTIONS ||
    examples.some((example) => typeof example !== 'string' || example.length > 200)
  ) {
    return null;
  }
  settings.exampleQuestions = examples as string[];
  const logoUrl =
    typeof candidate.logoUrl === 'string' && /^\/api\/branding\/logo\?v=\d{1,16}$/.test(candidate.logoUrl)
      ? candidate.logoUrl
      : null;
  const revision = Number(candidate.revision);
  return { settings, logoUrl, revision: Number.isInteger(revision) && revision >= 0 ? revision : 0 };
}
