import { describe, expect, it } from 'vitest';
import { BrandingSettingsSchema } from './branding-schema';
import {
  DEFAULT_APP_NAME,
  brandAppName,
  brandShortName,
  brandingFromResponse,
  visibleExampleQuestions,
} from './branding';

describe('branding settings', () => {
  it('keeps text plain: no markup, no control characters, trimmed', () => {
    const parsed = BrandingSettingsSchema.parse({
      appName: '  Acme <b>Insights</b>\u0007 ',
      signInText: 'Line one\r\n\r\n\r\n\r\nLine <two>',
      exampleQuestions: ['  Weekly actives by title? '],
    });
    expect(parsed.appName).toBe('Acme b Insights /b');
    expect(parsed.signInText).toBe('Line one\n\nLine two');
    expect(parsed.exampleQuestions).toEqual(['Weekly actives by title?']);
  });

  it('accepts only https links and bounded lists', () => {
    expect(BrandingSettingsSchema.safeParse({ footerLinkUrl: 'javascript:alert(1)' }).success).toBe(false);
    expect(BrandingSettingsSchema.safeParse({ footerLinkUrl: 'http://example.com' }).success).toBe(false);
    expect(BrandingSettingsSchema.parse({ footerLinkUrl: ' https://help.example.com/pia ' }).footerLinkUrl).toBe(
      'https://help.example.com/pia'
    );
    expect(BrandingSettingsSchema.safeParse({ exampleQuestions: Array(7).fill('q') }).success).toBe(false);
    expect(BrandingSettingsSchema.safeParse({ appName: 'x'.repeat(61) }).success).toBe(false);
  });

  it('falls back to the product name and drops blank examples', () => {
    expect(brandAppName(BrandingSettingsSchema.parse({}))).toBe(DEFAULT_APP_NAME);
    expect(brandShortName(BrandingSettingsSchema.parse({ appName: 'Acme Insights' }))).toBe('Acme Insights');
    expect(brandShortName(BrandingSettingsSchema.parse({ appName: 'Acme Insights', appShortName: 'AI' }))).toBe('AI');
    expect(visibleExampleQuestions({ exampleQuestions: [' a ', '', '  '] })).toEqual(['a']);
  });

  it('trusts only a same-origin, versioned logo URL from the server', () => {
    expect(brandingFromResponse({ settings: {}, logoUrl: '/api/branding/logo?v=12', revision: 3 })).toEqual({
      settings: BrandingSettingsSchema.parse({}),
      logoUrl: '/api/branding/logo?v=12',
      revision: 3,
    });
    expect(brandingFromResponse({ settings: {}, logoUrl: 'https://evil.example/logo.png' })?.logoUrl).toBeNull();
    expect(brandingFromResponse({ settings: { unknown: 1 } })).toBeNull();
    expect(brandingFromResponse({ settings: { footerLinkUrl: 'javascript:alert(1)' } })).toBeNull();
    expect(brandingFromResponse({ settings: { appName: 'x'.repeat(61) } })).toBeNull();
  });
});
