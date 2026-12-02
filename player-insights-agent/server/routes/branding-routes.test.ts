import { describe, expect, it, vi } from 'vitest';
import { MAX_BRAND_IMAGE_BYTES } from '../../shared/branding';
import { isAdminRoute } from '../lib/admin-roles';
import { BrandImageRefusal, brandImageType } from '../lib/brand-assets';
import type { InsightsAppKit } from './insights-routes';
import { setupBrandingRoutes } from './branding-routes';

const { PNG } = vi.hoisted(() => ({
  PNG: Buffer.concat([Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]), Buffer.alloc(16)]),
}));
const JPEG = Buffer.concat([Buffer.from([0xff, 0xd8, 0xff, 0xe0]), Buffer.alloc(16)]);
const WEBP = Buffer.concat([Buffer.from('RIFF'), Buffer.alloc(4), Buffer.from('WEBPVP8 '), Buffer.alloc(8)]);
const SVG = Buffer.from('<svg xmlns="http://www.w3.org/2000/svg"><script>alert(1)</script></svg>');

const { writes } = vi.hoisted(() => ({ writes: [] as unknown[][] }));
vi.mock('../lib/admin-roles', async (original) => ({
  ...(await original<typeof import('../lib/admin-roles')>()),
  recordAdminAction: () => Promise.resolve(),
}));
vi.mock('../lib/organization-profiles', async (original) => ({
  ...(await original<typeof import('../lib/organization-profiles')>()),
  refreshOrganizationProfiles: () => Promise.resolve(),
}));
vi.mock('./insights-routes', () => ({ userEmail: () => 'admin@example.com' }));
vi.mock('../lib/brand-assets', async (original) => {
  const actual = await original<typeof import('../lib/brand-assets')>();
  return {
    ...actual,
    readBranding: () => Promise.resolve({ settings: {}, logoUrl: null, revision: 0 }),
    readBrandingLogo: () => Promise.resolve({ mime: 'image/png', bytes: PNG }),
    readOrganizationLogo: (_store: unknown, domain: string) =>
      Promise.resolve(domain === 'acme.example' ? { mime: 'image/png', bytes: PNG } : null),
    writeBrandingLogo: (...args: unknown[]) => {
      writes.push(['app', ...args.slice(1)]);
      return Promise.resolve();
    },
    writeOrganizationLogo: (_store: unknown, domain: string, image: unknown) => {
      writes.push(['org', domain, image]);
      return Promise.resolve(domain === 'acme.example');
    },
  };
});

type Handler = (req: unknown, res: unknown, next?: (error?: unknown) => void) => Promise<void> | void;

function mount() {
  const handlers = new Map<string, Handler[]>();
  const add =
    (method: string) =>
    (path: string, ...chain: Handler[]) =>
      handlers.set(`${method} ${path}`, chain);
  const app = { get: add('GET'), put: add('PUT'), post: add('POST'), delete: add('DELETE') };
  const appkit = { lakebase: {}, server: { extend: (register: (target: typeof app) => void) => register(app) } };
  setupBrandingRoutes(appkit as unknown as InsightsAppKit);
  return async (method: string, path: string, req: { body?: unknown; params?: Record<string, string> } = {}) => {
    let status = 200;
    let body: unknown;
    const headers: Record<string, string> = {};
    const res = {
      status: (code: number) => {
        status = code;
        return res;
      },
      json: (value: unknown) => {
        body = value;
        return res;
      },
      send: (value: unknown) => {
        body = value;
        return res;
      },
      setHeader: (name: string, value: string) => {
        headers[name.toLowerCase()] = value;
      },
    };
    const chain = handlers.get(`${method} ${path}`) ?? [];
    // The body parser is the first handler of an upload route; the test hands the bytes over directly.
    const last = chain[chain.length - 1];
    await last({ body: req.body, params: req.params ?? {} }, res);
    return { status, body, headers };
  };
}

describe('brand images', () => {
  it('accepts PNG, JPEG and WebP by their bytes, and refuses SVG and oversize files', () => {
    expect(brandImageType(PNG)).toBe('image/png');
    expect(brandImageType(JPEG)).toBe('image/jpeg');
    expect(brandImageType(WEBP)).toBe('image/webp');
    expect(() => brandImageType(SVG)).toThrow(BrandImageRefusal);
    expect(() => brandImageType(Buffer.alloc(0))).toThrow(/Choose an image/);
    expect(() => brandImageType(Buffer.concat([PNG, Buffer.alloc(MAX_BRAND_IMAGE_BYTES)]))).toThrow(/no larger/);
  });
});

describe('branding routes', () => {
  it('keep every change under the administrator gate, and reading open to signed-in people', () => {
    for (const path of [
      '/api/admin/branding',
      '/api/admin/branding/logo',
      '/api/admin/organizations/acme.example/logo',
    ]) {
      expect(isAdminRoute(path)).toBe(true);
    }
    expect(isAdminRoute('/api/branding')).toBe(false);
    expect(isAdminRoute('/api/organizations/logo/acme.example')).toBe(false);
  });

  it('serve stored logos as inert images', async () => {
    const call = mount();
    const served = await call('GET', '/api/organizations/logo/:domain', { params: { domain: 'acme.example' } });
    expect(served.headers).toMatchObject({
      'content-type': 'image/png',
      'x-content-type-options': 'nosniff',
      'content-security-policy': "default-src 'none'",
    });
    expect((await call('GET', '/api/organizations/logo/:domain', { params: { domain: 'other.example' } })).status).toBe(
      404
    );
  });

  it('refuse an SVG upload, and an organization logo before the organization is named', async () => {
    const call = mount();
    writes.length = 0;
    const svg = await call('PUT', '/api/admin/branding/logo', { body: SVG });
    expect(svg).toMatchObject({ status: 400, body: { error: 'invalid_image' } });
    expect(writes).toEqual([]);

    const unnamed = await call('PUT', '/api/admin/organizations/:domain/logo', {
      body: PNG,
      params: { domain: 'unnamed.example' },
    });
    expect(unnamed).toMatchObject({ status: 404, body: { error: 'organization_not_named' } });
    const named = await call('PUT', '/api/admin/organizations/:domain/logo', {
      body: PNG,
      params: { domain: 'Acme.Example' },
    });
    expect(named.status).toBe(200);
    expect(writes[writes.length - 1]?.[1]).toBe('acme.example');
  });

  it('refuse settings that do not validate', async () => {
    const call = mount();
    const bad = await call('PUT', '/api/admin/branding', {
      body: { revision: 0, settings: { footerLinkUrl: 'javascript:alert(1)' } },
    });
    expect(bad.status).toBe(400);
  });
});
