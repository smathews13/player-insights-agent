import { describe, expect, it } from 'vitest';
import { EMPTY_BRANDING } from '../../shared/branding';
import { changedFields, draftFrom, withSavedChanges } from './branding-draft';

const empty = draftFrom(EMPTY_BRANDING);
const saved = draftFrom({
  ...EMPTY_BRANDING,
  appName: 'Acme Insights',
  homeWelcome: 'Hello',
  exampleQuestions: ['a', 'b'],
});

describe('the branding form when saved branding changes', () => {
  it('fills an untouched form once branding loads after the editor opened', () => {
    expect(withSavedChanges(empty, empty, saved)).toEqual(saved);
  });

  it('keeps what the admin typed and refreshes everything else', () => {
    const typing = { ...empty, footerText: 'Ask the data team' };
    const next = withSavedChanges(typing, empty, saved);
    expect(next.footerText).toBe('Ask the data team');
    expect(next.appName).toBe('Acme Insights');
    expect(changedFields(next, saved)).toBe(1);
  });

  it('keeps an edit when someone else saved the same field meanwhile', () => {
    const editing = { ...saved, appName: 'Acme Player Insights' };
    const theirs = { ...saved, appName: 'Acme Analytics', homeWelcome: 'Welcome back' };
    const next = withSavedChanges(editing, saved, theirs);
    expect(next.appName).toBe('Acme Player Insights');
    expect(next.homeWelcome).toBe('Welcome back');
  });
});
