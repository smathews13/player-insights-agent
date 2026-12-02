import { useEffect, useMemo, useRef, useState } from 'react';
import { ImageOff, ImageUp, RotateCcw } from 'lucide-react';
import { Button, Input, Textarea } from './ui';
import { PiaBusyButtonContent, PiaLoader } from './PiaLoader';
import { BrandingSettingsSchema } from '../../shared/branding-schema';
import { DEFAULT_APP_NAME, DEFAULT_APP_SHORT_NAME, MAX_EXAMPLE_QUESTIONS } from '../../shared/branding';
import { loadBranding, useBranding, useBrandingLoadState } from './branding';
import { BrandingConflictError, removeBrandingLogo, saveBranding, uploadBrandingLogo } from './branding-admin';
import { BRAND_IMAGE_ACCEPT, brandImageProblem } from './brand-image';
import type { SettingsSaveState } from './settings-save-state';
import {
  changedFields,
  draftFrom,
  withSavedChanges,
  type BrandingDraft as Draft,
  type BrandingDraftField as TextField,
} from './branding-draft';

export const BRANDING_SETTINGS_FORM_ID = 'settings-branding-form';

/**
 * The deployment's own name, logo and words. Administrators only; stored in the
 * deployment's Lakebase, so it survives every Deploy from Git.
 *
 * The text fields are a form the Settings footer saves, so unsaved edits count
 * as unsaved changes. The logo, like Identity's rows, saves the moment it is
 * chosen.
 */
export function BrandingEditor({
  onSaveState = () => undefined,
  onDirtyChange = () => undefined,
}: {
  onSaveState?: (state: SettingsSaveState) => void;
  onDirtyChange?: (count: number) => void;
}) {
  const branding = useBranding();
  const load = useBrandingLoadState();
  const saved = useMemo(() => draftFrom(branding.settings), [branding.settings]);
  const [draft, setDraft] = useState<Draft>(saved);
  const [saving, setSaving] = useState(false);
  const [logoBusy, setLogoBusy] = useState(false);
  const [logoOutcome, setLogoOutcome] = useState('');
  const file = useRef<HTMLInputElement>(null);
  const previousSaved = useRef(saved);
  const reportDirty = useRef(onDirtyChange);
  const dirty = changedFields(draft, saved);

  useEffect(() => {
    if (!load.loaded && !load.error) void loadBranding();
  }, [load.loaded, load.error]);
  // Newly loaded or saved branding (first load, another tab, the setup prompt)
  // replaces every field the admin has not touched, and keeps the ones they have.
  useEffect(() => {
    const before = previousSaved.current;
    previousSaved.current = saved;
    setDraft((current) => withSavedChanges(current, before, saved));
  }, [saved]);
  useEffect(() => onDirtyChange(load.loaded ? dirty : 0), [dirty, load.loaded, onDirtyChange]);
  useEffect(() => {
    reportDirty.current = onDirtyChange;
  }, [onDirtyChange]);
  useEffect(() => () => reportDirty.current(0), []);

  const field = (key: TextField) => ({
    value: draft[key],
    disabled: !load.loaded || saving,
    onChange: (event: { target: { value: string } }) => {
      setDraft((current) => ({ ...current, [key]: event.target.value }));
      onSaveState({ kind: 'idle' });
    },
  });

  const submit = async () => {
    if (saving) return;
    const parsed = BrandingSettingsSchema.safeParse({
      ...draft,
      exampleQuestions: draft.exampleQuestions
        .split('\n')
        .map((line) => line.trim())
        .filter(Boolean),
    });
    if (!parsed.success) {
      onSaveState({ kind: 'failed', message: parsed.error.issues[0]?.message ?? 'Check the branding fields.' });
      return;
    }
    setSaving(true);
    onSaveState({ kind: 'saving' });
    try {
      const document = await saveBranding(branding.revision, parsed.data);
      setDraft(draftFrom(document.settings));
      onDirtyChange(0);
      onSaveState({ kind: 'saved', count: Math.max(1, dirty) });
    } catch (cause) {
      if (cause instanceof BrandingConflictError) {
        void loadBranding();
        onSaveState({
          kind: 'failed',
          message:
            'Someone else saved branding meanwhile. Their changes now show where you had not edited; check and Save again.',
        });
      } else {
        onSaveState({ kind: 'failed', message: cause instanceof Error ? cause.message : 'Branding was not saved.' });
      }
    } finally {
      setSaving(false);
    }
  };

  const logo = async (work: () => Promise<unknown>, said: string) => {
    setLogoBusy(true);
    setLogoOutcome('');
    try {
      await work();
      setLogoOutcome(said);
    } catch (cause) {
      setLogoOutcome(cause instanceof Error ? cause.message : 'The logo was not saved.');
    } finally {
      setLogoBusy(false);
    }
  };

  if (!load.loaded) {
    return (
      <div className="branding-editor">
        {load.error ? (
          <>
            <p className="admin-list-error" role="alert">
              {load.error}
            </p>
            <Button type="button" variant="outline" size="sm" onClick={() => void loadBranding()}>
              <RotateCcw aria-hidden="true" /> Try again
            </Button>
          </>
        ) : (
          <PiaLoader variant="inline" label="Reading branding" className="admin-list-note" />
        )}
      </div>
    );
  }

  return (
    <form
      id={BRANDING_SETTINGS_FORM_ID}
      className="branding-editor"
      onSubmit={(event) => {
        event.preventDefault();
        void submit();
      }}
    >
      <p className="settings-row-note">
        Your deployment’s own name, logo and wording. They are stored with this app, so a Deploy from Git keeps them.
        Leave a field empty to use the default. Organization names and logos are under Identity.
      </p>

      <section className="runtime-section" aria-labelledby="branding-logo-label">
        <p id="branding-logo-label" className="runtime-section-label">
          Logo
        </p>
        <div className="branding-logo">
          {branding.logoUrl ? (
            <img className="branding-logo-preview" src={branding.logoUrl} alt="Current app logo" />
          ) : (
            <span className="runtime-control-note">The app shows its default mark.</span>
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
                setLogoOutcome(problem);
                return;
              }
              void logo(() => uploadBrandingLogo(chosen), 'Logo saved.');
            }}
          />
          <Button
            type="button"
            variant="outline"
            size="sm"
            disabled={logoBusy}
            aria-describedby="branding-logo-help"
            onClick={() => file.current?.click()}
          >
            <PiaBusyButtonContent
              busy={logoBusy}
              label={branding.logoUrl ? 'Replace logo' : 'Upload logo'}
              busyLabel="Saving"
              icon={<ImageUp />}
            />
          </Button>
          {branding.logoUrl ? (
            <Button
              type="button"
              variant="ghost"
              size="sm"
              disabled={logoBusy}
              title="Remove this logo and show the default mark"
              onClick={() => void logo(() => removeBrandingLogo(), 'Logo removed.')}
            >
              <ImageOff aria-hidden="true" /> Remove logo
            </Button>
          ) : null}
        </div>
        <span id="branding-logo-help" className="runtime-control-note">
          PNG, JPEG or WebP, up to 256 KB, that reads on light and dark backgrounds. Saved as soon as it is chosen.
        </span>
        <p className="admin-list-note admin-list-outcome" role="status" aria-live="polite">
          {logoOutcome}
        </p>
      </section>

      <section className="runtime-section" aria-labelledby="branding-name-label">
        <p id="branding-name-label" className="runtime-section-label">
          Name
        </p>
        <div className="branding-fields">
          <label className="runtime-field">
            <span className="runtime-field-label">App name</span>
            <Input {...field('appName')} placeholder={DEFAULT_APP_NAME} maxLength={60} />
          </label>
          <label className="runtime-field">
            <span className="runtime-field-label">Short name</span>
            <span id="branding-short-name-help" className="runtime-control-note">
              Used where space is tight.
            </span>
            <Input
              {...field('appShortName')}
              placeholder={DEFAULT_APP_SHORT_NAME}
              maxLength={12}
              aria-describedby="branding-short-name-help"
            />
          </label>
        </div>
      </section>

      <section className="runtime-section" aria-labelledby="branding-words-label">
        <p id="branding-words-label" className="runtime-section-label">
          Wording
        </p>
        <div className="branding-fields">
          <label className="runtime-field">
            <span className="runtime-field-label">Sign-in text</span>
            <Textarea {...field('signInText')} rows={3} maxLength={600} placeholder="Shown on the sign-in card." />
          </label>
          <label className="runtime-field">
            <span className="runtime-field-label">Home page welcome</span>
            <Input
              {...field('homeWelcome')}
              maxLength={160}
              placeholder="What would you like to understand about your players?"
            />
          </label>
          <label className="runtime-field">
            <span className="runtime-field-label">Example questions</span>
            <span id="branding-examples-help" className="runtime-control-note">
              One per line, up to {MAX_EXAMPLE_QUESTIONS}. Clicking one puts it in the question box.
            </span>
            <Textarea
              {...field('exampleQuestions')}
              rows={MAX_EXAMPLE_QUESTIONS}
              aria-describedby="branding-examples-help"
            />
          </label>
        </div>
      </section>

      <section className="runtime-section" aria-labelledby="branding-footer-label">
        <p id="branding-footer-label" className="runtime-section-label">
          Footer
        </p>
        <div className="branding-fields">
          <label className="runtime-field">
            <span className="runtime-field-label">Footer text</span>
            <Input
              {...field('footerText')}
              maxLength={200}
              placeholder="For example: Questions? Contact the data team."
            />
          </label>
          <label className="runtime-field">
            <span className="runtime-field-label">Link label</span>
            <Input {...field('footerLinkLabel')} maxLength={60} placeholder="Support" />
          </label>
          <label className="runtime-field">
            <span className="runtime-field-label">Link</span>
            <span id="branding-link-help" className="runtime-control-note">
              A full https:// address. Opens in a new tab.
            </span>
            <Input
              {...field('footerLinkUrl')}
              maxLength={500}
              placeholder="https://"
              aria-describedby="branding-link-help"
            />
          </label>
        </div>
      </section>
    </form>
  );
}
