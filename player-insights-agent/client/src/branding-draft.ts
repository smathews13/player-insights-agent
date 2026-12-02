import type { BrandingSettings } from '../../shared/branding';

/** The editor's form: example questions are one textarea, one per line. */
export type BrandingDraft = Omit<BrandingSettings, 'exampleQuestions'> & { exampleQuestions: string };
export type BrandingDraftField = keyof BrandingDraft;

export function draftFrom(settings: BrandingSettings): BrandingDraft {
  return { ...settings, exampleQuestions: settings.exampleQuestions.join('\n') };
}

export function changedFields(draft: BrandingDraft, saved: BrandingDraft): number {
  return (Object.keys(saved) as BrandingDraftField[]).filter((key) => draft[key].trim() !== saved[key].trim()).length;
}

/**
 * The form after saved branding changed from `before` to `saved`: every field
 * the admin left as it was takes the new value, and every edit is kept.
 */
export function withSavedChanges(current: BrandingDraft, before: BrandingDraft, saved: BrandingDraft): BrandingDraft {
  const next = { ...current };
  for (const key of Object.keys(saved) as BrandingDraftField[]) {
    if (current[key].trim() === before[key].trim()) next[key] = saved[key];
  }
  return next;
}
