/**
 * The validating schema for branding edits. Server and the Settings editor only:
 * kept apart from shared/branding.ts so the first screen loads no schema library.
 */
import { z } from 'zod';
import { MAX_EXAMPLE_QUESTIONS, type BrandingSettings } from './branding';

/** Plain text on one line: no markup, no control characters, trimmed. */
function line(max: number) {
  return z
    .string()
    .max(max * 2)
    .transform((value) =>
      value
        .replace(/<[^<>]*>/g, ' ')
        .replace(/[\p{Cc}\p{Cf}<>]/gu, ' ')
        .replace(/\s+/g, ' ')
        .trim()
    )
    .pipe(z.string().max(max));
}

/** Plain text that may keep line breaks, as typed. */
function paragraph(max: number) {
  return z
    .string()
    .max(max * 2)
    .transform((value) =>
      value
        .replace(/\r\n?/g, '\n')
        .replace(/<[^<>]*>/g, ' ')
        .replace(/[<>]/g, ' ')
        .replace(/[^\S\n]+/g, ' ')
        .replace(/[\p{Cc}\p{Cf}]/gu, (character) => (character === '\n' ? '\n' : ''))
        .replace(/\n{3,}/g, '\n\n')
        .trim()
    )
    .pipe(z.string().max(max));
}

const httpsUrl = z
  .string()
  .max(500)
  .transform((value) => value.trim())
  .refine((value) => {
    if (!value) return true;
    try {
      return new URL(value).protocol === 'https:';
    } catch {
      return false;
    }
  }, 'Use a full https:// link.');

export const BrandingSettingsSchema = z.strictObject({
  appName: line(60).default(''),
  appShortName: line(12).default(''),
  signInText: paragraph(600).default(''),
  homeWelcome: line(160).default(''),
  exampleQuestions: z.array(line(200)).max(MAX_EXAMPLE_QUESTIONS).default([]),
  footerText: line(200).default(''),
  footerLinkLabel: line(60).default(''),
  footerLinkUrl: httpsUrl.default(''),
});

/** Compile-time check that the schema and the plain interface agree. */
export type BrandingSettingsFromSchema = z.infer<typeof BrandingSettingsSchema>;
const _agrees: BrandingSettings = {} as BrandingSettingsFromSchema;
void _agrees;
