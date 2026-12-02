/**
 * Stored branding: the app's settings and logo, and uploaded organization logos.
 *
 * Everything lives in the deployment's own Lakebase, so a Deploy from Git keeps
 * it. Images are PNG, JPEG or WebP, checked by their bytes, never SVG: an SVG
 * is a document that can carry script, and these are shown to every reader.
 */
import { APP_SCHEMA } from '../../shared/app-schema';
import { BrandingSettingsSchema } from '../../shared/branding-schema';
import {
  BRAND_IMAGE_TYPES,
  EMPTY_BRANDING,
  MAX_BRAND_IMAGE_BYTES,
  MAX_EXAMPLE_QUESTIONS,
  brandingLogoUrl,
  type BrandingDocument,
  type BrandingSettings,
} from '../../shared/branding';
import type { AdminStore } from './admin-identity';
import { ORGANIZATION_PROFILES_TABLE } from './organization-profiles';

export const APP_BRANDING_TABLE = `${APP_SCHEMA}.app_branding`;
const ROW_ID = 'app';

export const BRANDING_STATEMENTS = [
  `ALTER TABLE ${ORGANIZATION_PROFILES_TABLE}
     ADD COLUMN IF NOT EXISTS logo_mime TEXT,
     ADD COLUMN IF NOT EXISTS logo_data TEXT,
     ADD COLUMN IF NOT EXISTS logo_updated_at TIMESTAMPTZ`,
  `CREATE TABLE IF NOT EXISTS ${APP_BRANDING_TABLE} (
     id TEXT PRIMARY KEY,
     settings JSONB NOT NULL DEFAULT '{}'::jsonb,
     logo_mime TEXT,
     logo_data TEXT,
     logo_updated_at TIMESTAMPTZ,
     revision INTEGER NOT NULL DEFAULT 0,
     updated_by TEXT NOT NULL,
     updated_at TIMESTAMPTZ NOT NULL DEFAULT now()
   )`,
];

export const BRANDING_DOWN = [
  `DROP TABLE IF EXISTS ${APP_BRANDING_TABLE}`,
  `ALTER TABLE ${ORGANIZATION_PROFILES_TABLE}
     DROP COLUMN IF EXISTS logo_mime,
     DROP COLUMN IF EXISTS logo_data,
     DROP COLUMN IF EXISTS logo_updated_at`,
];

export type BrandImageType = (typeof BRAND_IMAGE_TYPES)[number];

export class BrandImageRefusal extends Error {}

/** The image's real type from its first bytes, or a refusal saying what is accepted. */
export function brandImageType(bytes: Buffer): BrandImageType {
  if (bytes.length === 0) throw new BrandImageRefusal('Choose an image file.');
  if (bytes.length > MAX_BRAND_IMAGE_BYTES) {
    throw new BrandImageRefusal(`Choose an image no larger than ${Math.round(MAX_BRAND_IMAGE_BYTES / 1024)} KB.`);
  }
  if (bytes.subarray(0, 8).equals(Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]))) return 'image/png';
  if (bytes[0] === 0xff && bytes[1] === 0xd8 && bytes[2] === 0xff) return 'image/jpeg';
  if (bytes.subarray(0, 4).toString('latin1') === 'RIFF' && bytes.subarray(8, 12).toString('latin1') === 'WEBP') {
    return 'image/webp';
  }
  throw new BrandImageRefusal('Use a PNG, JPEG or WebP image. SVG is not accepted.');
}

export interface StoredImage {
  mime: BrandImageType;
  bytes: Buffer;
}

function storedImage(row: Record<string, unknown> | undefined): StoredImage | null {
  const mime = row?.logo_mime;
  const data = row?.logo_data;
  if (
    typeof mime !== 'string' ||
    typeof data !== 'string' ||
    !(BRAND_IMAGE_TYPES as readonly string[]).includes(mime)
  ) {
    return null;
  }
  return { mime: mime as BrandImageType, bytes: Buffer.from(data, 'base64') };
}

function epoch(value: unknown): number {
  const time = value instanceof Date ? value.getTime() : typeof value === 'string' ? Date.parse(value) : NaN;
  return Number.isFinite(time) ? time : 0;
}

// --- App branding ------------------------------------------------------------

const BRANDING_TTL_MS = 15_000;
let cachedBranding: { document: BrandingDocument; at: number } | null = null;
let brandingGeneration = 0;

/** Forget the cached branding. Exported for tests. */
export function forgetBranding(): void {
  cachedBranding = null;
  brandingGeneration += 1;
}

export async function readBranding(store: AdminStore, options: { maxAgeMs?: number } = {}): Promise<BrandingDocument> {
  const maxAge = options.maxAgeMs ?? BRANDING_TTL_MS;
  if (cachedBranding && Date.now() - cachedBranding.at < maxAge) return cachedBranding.document;
  const generation = brandingGeneration;
  const { rows } = await store.query(
    `SELECT settings, logo_updated_at, revision FROM ${APP_BRANDING_TABLE} WHERE id = $1`,
    [ROW_ID]
  );
  const row = rows[0];
  const stored = (row?.settings ?? {}) as Record<string, unknown>;
  const parsed = BrandingSettingsSchema.safeParse(
    Array.isArray(stored.exampleQuestions)
      ? { ...stored, exampleQuestions: stored.exampleQuestions.slice(0, MAX_EXAMPLE_QUESTIONS) }
      : stored
  );
  const logoAt = epoch(row?.logo_updated_at);
  const document: BrandingDocument = {
    settings: parsed.success ? parsed.data : EMPTY_BRANDING,
    logoUrl: logoAt ? brandingLogoUrl(logoAt) : null,
    revision: Number(row?.revision ?? 0) || 0,
  };
  // A read that started before a save must not cache what the save replaced.
  if (generation === brandingGeneration) cachedBranding = { document, at: Date.now() };
  return document;
}

export class BrandingConflict extends Error {}

/** Save the settings if the stored revision is still the one the editor read. */
export async function writeBranding(
  store: AdminStore,
  settings: BrandingSettings,
  revision: number,
  actor: string
): Promise<BrandingDocument> {
  const { rows } = await store.query(
    `INSERT INTO ${APP_BRANDING_TABLE} (id, settings, revision, updated_by)
     VALUES ($1, $2::jsonb, 1, $3)
     ON CONFLICT (id) DO UPDATE SET settings = EXCLUDED.settings, revision = ${APP_BRANDING_TABLE}.revision + 1,
       updated_by = EXCLUDED.updated_by, updated_at = now()
     WHERE ${APP_BRANDING_TABLE}.revision = $4
     RETURNING revision`,
    [ROW_ID, JSON.stringify(settings), actor, revision]
  );
  if (rows.length === 0) throw new BrandingConflict('Branding changed since you opened it. Reload and try again.');
  forgetBranding();
  return readBranding(store, { maxAgeMs: 0 });
}

/** Whether an administrator ever saved branding, uploaded a logo, or chose to keep the defaults. */
export async function brandingConfigured(store: AdminStore): Promise<boolean> {
  const { rows } = await store.query(`SELECT 1 FROM ${APP_BRANDING_TABLE} WHERE id = $1`, [ROW_ID]);
  return rows.length > 0;
}

/** The email domains people ask from, most active first, for the setup prompt. */
export async function activeEmailDomains(store: AdminStore, limit = 10): Promise<string[]> {
  const { rows } = await store.query(
    `SELECT lower(split_part(user_email, '@', 2)) AS domain, count(*) AS n
       FROM ${APP_SCHEMA}.conversations
      WHERE position('@' in user_email) > 1
      GROUP BY 1 ORDER BY n DESC LIMIT $1`,
    [limit]
  );
  return rows.map((row) => (typeof row.domain === 'string' ? row.domain : '')).filter(Boolean);
}

export async function writeBrandingLogo(store: AdminStore, image: StoredImage | null, actor: string): Promise<void> {
  await store.query(
    `INSERT INTO ${APP_BRANDING_TABLE} (id, logo_mime, logo_data, logo_updated_at, updated_by)
     VALUES ($1, $2, $3, CASE WHEN $2::text IS NULL THEN NULL ELSE now() END, $4)
     ON CONFLICT (id) DO UPDATE SET logo_mime = EXCLUDED.logo_mime, logo_data = EXCLUDED.logo_data,
       logo_updated_at = EXCLUDED.logo_updated_at, updated_by = EXCLUDED.updated_by, updated_at = now()`,
    [ROW_ID, image?.mime ?? null, image ? image.bytes.toString('base64') : null, actor]
  );
  forgetBranding();
}

export async function readBrandingLogo(store: AdminStore): Promise<StoredImage | null> {
  const { rows } = await store.query(`SELECT logo_mime, logo_data FROM ${APP_BRANDING_TABLE} WHERE id = $1`, [ROW_ID]);
  return storedImage(rows[0]);
}

// --- Organization logos -----------------------------------------------------

/** Store or clear the logo of a domain an administrator has already named. False when no such profile exists. */
export async function writeOrganizationLogo(
  store: AdminStore,
  domain: string,
  image: StoredImage | null,
  actor: string
): Promise<boolean> {
  const { rows } = await store.query(
    `UPDATE ${ORGANIZATION_PROFILES_TABLE}
        SET logo_mime = $2, logo_data = $3, logo_updated_at = CASE WHEN $2::text IS NULL THEN NULL ELSE now() END,
            updated_by = $4, updated_at = now()
      WHERE domain = $1 RETURNING domain`,
    [domain, image?.mime ?? null, image ? image.bytes.toString('base64') : null, actor]
  );
  return rows.length > 0;
}

export async function readOrganizationLogo(store: AdminStore, domain: string): Promise<StoredImage | null> {
  const { rows } = await store.query(
    `SELECT logo_mime, logo_data FROM ${ORGANIZATION_PROFILES_TABLE} WHERE domain = $1`,
    [domain]
  );
  return storedImage(rows[0]);
}
