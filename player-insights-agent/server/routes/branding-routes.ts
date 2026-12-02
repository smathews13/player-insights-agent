/**
 * Branding: the app's name, logo and wording, and uploaded organization logos.
 *
 * Reading is open to every signed-in person, because every screen shows it.
 * Changing it is under `/api/admin`, which the role gate refuses to consumers.
 * Images are uploaded as raw bytes and checked by their content, not their name.
 */
import { raw, type NextFunction, type Request, type Response } from 'express';
import { z } from 'zod';
import { EMPTY_BRANDING, MAX_BRAND_IMAGE_BYTES } from '../../shared/branding';
import { BrandingSettingsSchema } from '../../shared/branding-schema';
import { organizationProfileDomain } from '../../shared/organization-mapping';
import { recordAdminAction, type AdminAction } from '../lib/admin-roles';
import { organizationForEmail } from '../../shared/organization-mapping';
import {
  BrandImageRefusal,
  BrandingConflict,
  activeEmailDomains,
  brandImageType,
  brandingConfigured,
  readBranding,
  readBrandingLogo,
  readOrganizationLogo,
  writeBranding,
  writeBrandingLogo,
  writeOrganizationLogo,
  type StoredImage,
} from '../lib/brand-assets';
import { currentOrganizationMappings, refreshOrganizationProfiles } from '../lib/organization-profiles';
import { userEmail, type InsightsAppKit } from './insights-routes';

const BrandingWrite = z.strictObject({
  revision: z.number().int().nonnegative(),
  settings: BrandingSettingsSchema,
});

const parseImage = raw({ type: () => true, limit: MAX_BRAND_IMAGE_BYTES });

function boundedImage(req: Request, res: Response, next: NextFunction): void {
  parseImage(req, res, (error?: unknown) => {
    const type = error && typeof error === 'object' && 'type' in error ? (error as { type?: unknown }).type : undefined;
    if (type === 'entity.too.large') {
      res.status(413).json({
        error: 'image_too_large',
        detail: `Choose an image no larger than ${Math.round(MAX_BRAND_IMAGE_BYTES / 1024)} KB.`,
      });
      return;
    }
    next(error);
  });
}

function uploaded(req: Request): StoredImage {
  const bytes = Buffer.isBuffer(req.body) ? req.body : Buffer.alloc(0);
  return { mime: brandImageType(bytes), bytes };
}

function sendImage(res: Response, image: StoredImage | null): void {
  if (!image) {
    res.status(404).json({ error: 'no_logo', detail: 'No logo has been uploaded.' });
    return;
  }
  res.setHeader('Content-Type', image.mime);
  res.setHeader('X-Content-Type-Options', 'nosniff');
  res.setHeader('Content-Security-Policy', "default-src 'none'");
  // The URL carries the upload's version, so a new upload is a new URL.
  res.setHeader('Cache-Control', 'private, max-age=86400, immutable');
  res.send(image.bytes);
}

export function setupBrandingRoutes(appkit: InsightsAppKit): void {
  const store = appkit.lakebase;

  function unavailable(res: Response, error: unknown, action: string): void {
    console.error(`[branding] ${action}:`, (error as Error).message);
    res.status(503).json({ error: 'branding_unavailable', detail: `${action}. Lakebase is not answering.` });
  }

  async function audit(actor: string, action: AdminAction, detail: string): Promise<void> {
    await recordAdminAction(store, { actor, action, subject: 'branding', detail }).catch((error: unknown) => {
      console.warn('[branding] Saved, but the admin audit row was not written:', (error as Error).message);
    });
  }

  appkit.server.extend((app) => {
    app.get('/api/branding', async (_req, res) => {
      try {
        res.json(await readBranding(store));
      } catch (error) {
        unavailable(res, error, 'Branding could not be read');
      }
    });

    app.get('/api/branding/logo', async (_req, res) => {
      try {
        sendImage(res, await readBrandingLogo(store));
      } catch (error) {
        unavailable(res, error, 'The logo could not be read');
      }
    });

    app.get('/api/organizations/logo/:domain', async (req, res) => {
      const domain = organizationProfileDomain(String(req.params.domain ?? ''));
      if (!domain) {
        res.status(404).json({ error: 'no_logo', detail: 'No logo has been uploaded.' });
        return;
      }
      try {
        sendImage(res, await readOrganizationLogo(store, domain));
      } catch (error) {
        unavailable(res, error, 'The logo could not be read');
      }
    });

    // After a fresh deploy nothing is branded yet: administrators are asked once,
    // until someone saves branding, uploads a logo or keeps the defaults.
    app.get('/api/admin/branding/setup', async (_req, res) => {
      try {
        const configured = await brandingConfigured(store);
        await refreshOrganizationProfiles(store);
        const mappings = currentOrganizationMappings();
        const unnamedDomains = (await activeEmailDomains(store).catch(() => []))
          .filter((domain) => {
            const organization = organizationForEmail(`someone@${domain}`, mappings);
            return organization.id === `domain:${domain}` && organization.name === domain;
          })
          .slice(0, 3);
        res.json({ needed: !configured, unnamedDomains });
      } catch (error) {
        unavailable(res, error, 'Branding setup could not be read');
      }
    });

    app.post('/api/admin/branding/setup/keep-defaults', async (req, res) => {
      const actor = userEmail(req);
      try {
        const current = await readBranding(store, { maxAgeMs: 0 });
        const document = await writeBranding(
          store,
          current.revision > 0 ? current.settings : EMPTY_BRANDING,
          current.revision,
          actor
        );
        await audit(actor, 'branding-saved', `${actor} kept the default branding.`);
        res.json(document);
      } catch (error) {
        if (error instanceof BrandingConflict) {
          res.status(409).json({ error: 'branding_conflict', detail: error.message });
          return;
        }
        unavailable(res, error, 'The choice was not saved');
      }
    });

    app.put('/api/admin/branding', async (req, res) => {
      const parsed = BrandingWrite.safeParse(req.body);
      if (!parsed.success) {
        res.status(400).json({
          error: 'invalid_branding',
          detail: parsed.error.issues[0]?.message ?? 'Check the branding fields.',
        });
        return;
      }
      const actor = userEmail(req);
      try {
        const document = await writeBranding(store, parsed.data.settings, parsed.data.revision, actor);
        await audit(actor, 'branding-saved', `${actor} updated the app's name and wording.`);
        res.json(document);
      } catch (error) {
        if (error instanceof BrandingConflict) {
          res.status(409).json({ error: 'branding_conflict', detail: error.message });
          return;
        }
        unavailable(res, error, 'Branding was not saved');
      }
    });

    app.put('/api/admin/branding/logo', boundedImage, async (req, res) => {
      let image: StoredImage;
      try {
        image = uploaded(req);
      } catch (error) {
        if (error instanceof BrandImageRefusal) {
          res.status(400).json({ error: 'invalid_image', detail: error.message });
          return;
        }
        throw error;
      }
      const actor = userEmail(req);
      try {
        await writeBrandingLogo(store, image, actor);
        await audit(actor, 'branding-logo-saved', `${actor} uploaded the app logo.`);
        res.json(await readBranding(store, { maxAgeMs: 0 }));
      } catch (error) {
        unavailable(res, error, 'The logo was not saved');
      }
    });

    app.delete('/api/admin/branding/logo', async (req, res) => {
      const actor = userEmail(req);
      try {
        await writeBrandingLogo(store, null, actor);
        await audit(actor, 'branding-logo-removed', `${actor} removed the app logo.`);
        res.json(await readBranding(store, { maxAgeMs: 0 }));
      } catch (error) {
        unavailable(res, error, 'The logo was not removed');
      }
    });

    app.put('/api/admin/organizations/:domain/logo', boundedImage, async (req, res) => {
      const domain = organizationProfileDomain(String(req.params.domain ?? ''));
      if (!domain) {
        res.status(400).json({ error: 'invalid_organization_domain', detail: 'Enter an email domain.' });
        return;
      }
      let image: StoredImage;
      try {
        image = uploaded(req);
      } catch (error) {
        if (error instanceof BrandImageRefusal) {
          res.status(400).json({ error: 'invalid_image', detail: error.message });
          return;
        }
        throw error;
      }
      const actor = userEmail(req);
      try {
        if (!(await writeOrganizationLogo(store, domain, image, actor))) {
          res.status(404).json({
            error: 'organization_not_named',
            detail: `Save a name for @${domain} first, then add its logo.`,
          });
          return;
        }
        await refreshOrganizationProfiles(store, true);
        await audit(actor, 'organization-logo-saved', `${actor} uploaded the logo for @${domain}.`);
        res.json({ ok: true });
      } catch (error) {
        unavailable(res, error, 'The logo was not saved');
      }
    });

    app.delete('/api/admin/organizations/:domain/logo', async (req, res) => {
      const domain = organizationProfileDomain(String(req.params.domain ?? ''));
      if (!domain) {
        res.status(400).json({ error: 'invalid_organization_domain', detail: 'Enter an email domain.' });
        return;
      }
      const actor = userEmail(req);
      try {
        await writeOrganizationLogo(store, domain, null, actor);
        await refreshOrganizationProfiles(store, true);
        await audit(actor, 'organization-logo-removed', `${actor} removed the logo for @${domain}.`);
        res.json({ ok: true });
      } catch (error) {
        unavailable(res, error, 'The logo was not removed');
      }
    });
  });
}
