import { readFileSync } from 'node:fs';
import { renderToStaticMarkup } from 'react-dom/server';
import { MemoryRouter } from 'react-router';
import { afterEach, describe, expect, it } from 'vitest';
import { AIAnalysisCaveat } from './AIAnalysisCaveat';
import { BrandFooter } from './BrandFooter';
import { BrandingEditor } from './BrandingEditor';
import { brandingSetupSentence, decodeSetupStatus, showsSetupPrompt } from './branding-setup';
import { BrandingSetupPrompt } from './BrandingSetupPrompt';
import { brandImageProblem } from './brand-image';
import { setBranding } from './branding';
import { PiaLockup } from './PiaMark';
import { EMPTY_BRANDING, compactBrandName, type BrandingSettings } from '../../shared/branding';

const SETTINGS_PAGE = readFileSync(new URL('./SettingsPage.tsx', import.meta.url), 'utf8');
const LAYOUT = readFileSync(new URL('./Layout.tsx', import.meta.url), 'utf8');
const HOME = readFileSync(new URL('./HomePage.tsx', import.meta.url), 'utf8');
const FIRST_OPEN = readFileSync(new URL('./FirstOpenGate.tsx', import.meta.url), 'utf8');

function brand(settings: Partial<BrandingSettings>, logoUrl: string | null = null): void {
  setBranding({ settings: { ...EMPTY_BRANDING, ...settings }, logoUrl, revision: 3 });
}

afterEach(() => brand({}));

describe('the product defaults, with nothing set', () => {
  it('keeps the product wordmark, mark and caveat', () => {
    brand({});
    const lockup = renderToStaticMarkup(<PiaLockup />);
    expect(lockup).toContain('Player Insights');
    expect(lockup).not.toContain('pia-lockup__logo');
    expect(renderToStaticMarkup(<AIAnalysisCaveat />)).toContain(
      'Player Insights Agent analysis. AI can make mistakes.'
    );
    expect(renderToStaticMarkup(<BrandFooter />)).toBe('');
  });
});

describe('a deployment with its own branding', () => {
  it('shows its name and uploaded logo where the product lockup was', () => {
    brand({ appName: 'Acme Insights', appShortName: 'AI' }, '/api/branding/logo?v=5');
    const full = renderToStaticMarkup(<PiaLockup />);
    expect(full).toContain('>Acme Insights<');
    expect(full).not.toContain('Player Insights');
    expect(full).toContain('src="/api/branding/logo?v=5"');
    expect(full).toContain('aria-hidden="true"');
    expect(renderToStaticMarkup(<PiaLockup seat="compact" />)).toContain('>AI<');
    const caveat = renderToStaticMarkup(<AIAnalysisCaveat />);
    expect(caveat).toContain('Acme Insights analysis. AI can make mistakes.');
    expect(caveat).not.toContain('pia-avatar');
    expect(full).toContain('title="Acme Insights"');
    expect(full).toContain('pia-lockup--custom');
  });

  it('keeps a long name on one shortened line in the header, and compact in buttons', () => {
    const long = 'Acme Interactive Player Analytics and Insights Workbench';
    brand({ appName: long });
    const header = renderToStaticMarkup(<PiaLockup />);
    expect(header).toContain('pia-wordmark--custom');
    expect(header).toContain(`title="${long}"`);
    expect(compactBrandName({ appName: long, appShortName: 'AIW' })).toBe('AIW');
    expect(compactBrandName({ appName: long, appShortName: '' })).toHaveLength(24);
    expect(compactBrandName({ appName: 'Acme Insights', appShortName: 'AI' })).toBe('Acme Insights');
  });

  it('renders the footer as text with a safe external link', () => {
    brand({
      footerText: 'Questions? Ask the data team.',
      footerLinkLabel: 'Help',
      footerLinkUrl: 'https://help.example.com',
    });
    const footer = renderToStaticMarkup(<BrandFooter />);
    expect(footer).toContain('class="brand-footer"');
    expect(footer).toContain('href="https://help.example.com"');
    expect(footer).toContain('rel="noreferrer noopener"');
    expect(footer).toContain('>Help<');
  });

  it('fills the editor with what is saved, and labels every field', () => {
    brand({ appName: 'Acme Insights', exampleQuestions: ['Weekly actives?', 'Top titles?'] }, '/api/branding/logo?v=5');
    const editor = renderToStaticMarkup(<BrandingEditor />);
    for (const label of [
      'App name',
      'Short name',
      'Sign-in text',
      'Home page welcome',
      'Example questions',
      'Footer text',
      'Link label',
      'Link',
    ]) {
      expect(editor).toContain(`<span class="runtime-field-label">${label}</span>`);
    }
    expect(editor).toContain('id="settings-branding-form"');
    expect(editor).not.toContain('Save branding');
    expect(editor).toContain('value="Acme Insights"');
    expect(editor).toContain('Weekly actives?\nTop titles?');
    expect(editor).toContain('alt="Current app logo"');
    expect(editor).toContain('Replace logo');
    expect(editor).toContain('accept="image/png,image/jpeg,image/webp"');
  });
});

describe('where branding appears', () => {
  it('has its own Settings section, saved by the shared Save and counted as unsaved changes', () => {
    expect(SETTINGS_PAGE).toContain('<BrandingEditor onSaveState={setSaveState} onDirtyChange={handlePaneDirty} />');
    expect(SETTINGS_PAGE).toMatch(/active === 'branding'\s*\?\s*BRANDING_SETTINGS_FORM_ID/);
  });

  it('links the prompt straight to the Branding section and reuses the neutral banner', () => {
    const prompt = readFileSync(new URL('./BrandingSetupPrompt.tsx', import.meta.url), 'utf8');
    expect(prompt).toContain("openSettings('branding')");
    expect(prompt).toContain('settingsFrom:');
    expect(prompt).toContain('className="storage-banner neutral setup-notice"');
    expect(prompt).toContain('busyLabel="Saving"');
  });

  it('asks administrators to set it up after a fresh deploy, under the header', () => {
    expect(LAYOUT).toMatch(
      /showsAdminSurfaces\(role\.state\) \? \(\s*<Suspense fallback=\{null\}>\s*<BrandingSetupPrompt enabled \/>/
    );
    expect(LAYOUT).toContain("lazy(() =>\n  import('./BrandingSetupPrompt')");
    expect(LAYOUT).toContain('<BrandFooter />');
    expect(brandingSetupSentence(['acme.example'])).toMatch(/People from @acme\.example show as initials/);
    expect(brandingSetupSentence([])).not.toMatch(/initials/);
  });

  it('uses the welcome line and example questions on Home, and the sign-in text on the card', () => {
    expect(HOME).toContain("branding.settings.homeWelcome || 'What would you like to understand about your players?'");
    expect(HOME).toMatch(/setDraft\(example\);\s*composerRef\.current\?\.querySelector\('textarea'\)\?\.focus\(\);/);
    expect(HOME).toContain('label={`Ask ${brandName}`}');
    expect(FIRST_OPEN).toContain('<BrandSignInText />');
  });

  it('refuses SVG and oversize logos before they are sent', () => {
    expect(brandImageProblem({ type: 'image/svg+xml', size: 10 })).toMatch(/PNG, JPEG or WebP/);
    expect(brandImageProblem({ type: 'image/png', size: 300 * 1024 })).toMatch(/no larger than 256 KB/);
    expect(brandImageProblem({ type: 'image/webp', size: 1024 })).toBe('');
  });

  it('shows the prompt only to administrators, only until branding is set up, and not after Not now', () => {
    const needed = decodeSetupStatus({ needed: true, unnamedDomains: ['acme.example', 'bad domain', 7] });
    expect(needed).toEqual({ needed: true, unnamedDomains: ['acme.example'] });
    expect(showsSetupPrompt({ enabled: true, hidden: false, status: needed })).toBe(true);
    expect(showsSetupPrompt({ enabled: false, hidden: false, status: needed })).toBe(false);
    expect(showsSetupPrompt({ enabled: true, hidden: true, status: needed })).toBe(false);
    expect(showsSetupPrompt({ enabled: true, hidden: false, status: decodeSetupStatus({ needed: false }) })).toBe(
      false
    );
    expect(showsSetupPrompt({ enabled: true, hidden: false, status: decodeSetupStatus({ error: 'x' }) })).toBe(false);
  });

  it('draws the prompt with no request in flight as nothing', () => {
    expect(
      renderToStaticMarkup(
        <MemoryRouter>
          <BrandingSetupPrompt enabled />
        </MemoryRouter>
      )
    ).toBe('');
  });
});
