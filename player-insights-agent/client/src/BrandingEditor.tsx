import { useRef, useState } from 'react';
import { ImageUp, Save, Trash2 } from 'lucide-react';
import { Button, Input, Textarea } from './ui';
import { PiaBusyButtonContent } from './PiaLoader';
import { BrandingSettingsSchema } from '../../shared/branding-schema';
import {
  DEFAULT_APP_NAME,
  DEFAULT_APP_SHORT_NAME,
  MAX_EXAMPLE_QUESTIONS,
  type BrandingSettings,
} from '../../shared/branding';
import { removeBrandingLogo, saveBranding, uploadBrandingLogo, useBranding } from './branding';
import { BRAND_IMAGE_ACCEPT, brandImageProblem } from './brand-image';

type Draft = Omit<BrandingSettings, 'exampleQuestions'> & { exampleQuestions: string };

function draftFrom(settings: BrandingSettings): Draft {
  return { ...settings, exampleQuestions: settings.exampleQuestions.join('\n') };
}

/**
 * The deployment's own name, logo and words. Administrators only; stored in the
 * deployment's Lakebase, so it survives every Deploy from Git.
 */
export function BrandingEditor() {
  const branding = useBranding();
  const [draft, setDraft] = useState<Draft>(() => draftFrom(branding.settings));
  const [busy, setBusy] = useState(false);
  const [outcome, setOutcome] = useState('');
  const file = useRef<HTMLInputElement>(null);
  const field = <K extends keyof Draft>(key: K) => ({
    value: draft[key],
    disabled: busy,
    onChange: (event: { target: { value: string } }) =>
      setDraft((current) => ({ ...current, [key]: event.target.value })),
  });

  const run = async (work: () => Promise<unknown>, said: string) => {
    setBusy(true);
    setOutcome('');
    try {
      await work();
      setOutcome(said);
    } catch (cause) {
      setOutcome(cause instanceof Error ? cause.message : 'Branding was not saved.');
    } finally {
      setBusy(false);
    }
  };

  const save = () => {
    const parsed = BrandingSettingsSchema.safeParse({
      ...draft,
      exampleQuestions: draft.exampleQuestions
        .split('\n')
        .map((line) => line.trim())
        .filter(Boolean),
    });
    if (!parsed.success) {
      setOutcome(parsed.error.issues[0]?.message ?? 'Check the branding fields.');
      return;
    }
    void run(async () => {
      const saved = await saveBranding(branding.revision, parsed.data);
      setDraft(draftFrom(saved.settings));
    }, 'Branding saved. Everyone sees it on their next page load.');
  };

  return (
    <section className="settings-identity-section branding-editor" aria-labelledby="branding-editor-title">
      <h4 id="branding-editor-title" className="settings-section-title">
        Branding
      </h4>
      <p className="admin-list-note">
        Your deployment’s own name, logo and wording. They are stored with this app, so a Deploy from Git keeps them.
        Leave a field empty to use the default.
      </p>
      <div className="branding-logo">
        {branding.logoUrl ? (
          <img className="branding-logo-preview" src={branding.logoUrl} alt="Current app logo" />
        ) : (
          <span className="admin-list-note">The app shows its default mark.</span>
        )}
        <input
          ref={file}
          type="file"
          accept={BRAND_IMAGE_ACCEPT}
          hidden
          onChange={(event) => {
            const chosen = event.target.files?.[0];
            event.target.value = '';
            if (!chosen) return;
            const problem = brandImageProblem(chosen);
            if (problem) {
              setOutcome(problem);
              return;
            }
            void run(() => uploadBrandingLogo(chosen), 'Logo saved.');
          }}
        />
        <Button type="button" variant="outline" size="sm" disabled={busy} onClick={() => file.current?.click()}>
          <ImageUp aria-hidden="true" /> {branding.logoUrl ? 'Replace logo' : 'Upload logo'}
        </Button>
        {branding.logoUrl ? (
          <Button
            type="button"
            variant="ghost"
            size="sm"
            disabled={busy}
            onClick={() => void run(() => removeBrandingLogo(), 'Logo removed.')}
          >
            <Trash2 aria-hidden="true" /> Remove logo
          </Button>
        ) : null}
        <span className="admin-list-note">PNG, JPEG or WebP, up to 256 KB.</span>
      </div>
      <div className="branding-fields">
        <label>
          <span>App name</span>
          <Input {...field('appName')} placeholder={DEFAULT_APP_NAME} maxLength={60} />
        </label>
        <label>
          <span>Short name</span>
          <Input {...field('appShortName')} placeholder={DEFAULT_APP_SHORT_NAME} maxLength={12} />
        </label>
        <label>
          <span>Sign-in text</span>
          <Textarea {...field('signInText')} rows={3} maxLength={600} placeholder="Shown on the sign-in card." />
        </label>
        <label>
          <span>Home page welcome</span>
          <Input
            {...field('homeWelcome')}
            maxLength={160}
            placeholder="What would you like to understand about your players?"
          />
        </label>
        <label>
          <span>Example questions, one per line (up to {MAX_EXAMPLE_QUESTIONS})</span>
          <Textarea {...field('exampleQuestions')} rows={4} />
        </label>
        <label>
          <span>Footer text</span>
          <Input
            {...field('footerText')}
            maxLength={200}
            placeholder="For example: Questions? Contact the data team."
          />
        </label>
        <label>
          <span>Footer link label</span>
          <Input {...field('footerLinkLabel')} maxLength={60} placeholder="Support" />
        </label>
        <label>
          <span>Footer link</span>
          <Input {...field('footerLinkUrl')} maxLength={500} placeholder="https://" />
        </label>
      </div>
      <Button type="button" disabled={busy} onClick={save}>
        <PiaBusyButtonContent busy={busy} label="Save branding" busyLabel="Saving" icon={<Save />} />
      </Button>
      <p className="admin-list-note admin-list-outcome" role="status" aria-live="polite">
        {outcome}
      </p>
    </section>
  );
}
