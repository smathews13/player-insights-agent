import { describe, expect, it } from 'vitest';
import {
  MODEL_UPDATE_NOTICE,
  modelUpdateSentence,
  offersRetry,
  turningOnRunsUpdate,
  type ModelUpdate,
} from './model-update-api';

const update = (status: ModelUpdate['status'], extra: Partial<ModelUpdate> = {}): ModelUpdate => ({
  id: '1',
  status,
  requestedBy: 'admin@example.com',
  kinds: ['memory'],
  runId: '42',
  runUrl: 'https://run/42',
  fromVersion: '60',
  toVersion: null,
  detail: '',
  startedAt: '2026-11-30T20:00:00Z',
  finishedAt: null,
  ...extra,
});

describe('the model update behind Agent Memory and Agent Search', () => {
  it('tells the administrator what accepting does before anything runs', () => {
    expect(MODEL_UPDATE_NOTICE).toMatch(/keeps every current setting/);
    expect(MODEL_UPDATE_NOTICE).toMatch(/rolling back if not/);
    expect(MODEL_UPDATE_NOTICE).toMatch(/15 to 30 minutes/);
  });

  it('asks for acceptance only when an update would run', () => {
    expect(turningOnRunsUpdate(null)).toBe(true);
    expect(turningOnRunsUpdate({ accepts: false, update: null })).toBe(true);
    expect(turningOnRunsUpdate({ accepts: true, update: null })).toBe(false);
    expect(turningOnRunsUpdate({ accepts: false, update: update('running') })).toBe(false);
  });

  it('says where the update stands, only for a feature that is on', () => {
    expect(modelUpdateSentence({ accepts: false, update: update('running') }, false)).toBe('');
    expect(modelUpdateSentence({ accepts: false, update: update('running') }, true)).toMatch(
      /^Updating the agent model/
    );
    expect(modelUpdateSentence({ accepts: true, update: update('succeeded', { toVersion: '61' }) }, true)).toBe(
      'The agent model was updated to version 61 and uses this now.'
    );
    expect(modelUpdateSentence({ accepts: true, update: null }, true)).toBe('');
    expect(
      modelUpdateSentence(
        { accepts: false, update: update('blocked', { detail: 'Run the upgrade notebook once.' }) },
        true
      )
    ).toBe('The agent model update did not finish, so answers do not use this yet. Run the upgrade notebook once.');
    expect(modelUpdateSentence({ accepts: false, update: update('rolled_back', { detail: 'x' }) }, true)).toMatch(
      /rolled back/
    );
  });

  it('offers to run it again only when nothing is running and the model still needs it', () => {
    expect(offersRetry({ accepts: false, update: update('failed') }, true)).toBe(true);
    expect(offersRetry({ accepts: false, update: update('running') }, true)).toBe(false);
    expect(offersRetry({ accepts: true, update: update('failed') }, true)).toBe(false);
    expect(offersRetry({ accepts: false, update: update('failed') }, false)).toBe(false);
  });
});
