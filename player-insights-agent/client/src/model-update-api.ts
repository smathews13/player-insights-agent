export type ModelUpdateStatus = 'starting' | 'running' | 'succeeded' | 'failed' | 'rolled_back' | 'blocked';

export interface ModelUpdate {
  id: string;
  status: ModelUpdateStatus;
  requestedBy: string;
  kinds: string[];
  runId: string | null;
  runUrl: string | null;
  fromVersion: string | null;
  toVersion: string | null;
  detail: string;
  startedAt: string;
  finishedAt: string | null;
}

export interface ModelUpdateOverview {
  /** Null when the app could not read the served model's configuration. */
  accepts: boolean | null;
  update: ModelUpdate | null;
}

export const MODEL_UPDATE_NOTICE =
  'The agent model can only use this after an update. When you save, the app updates its own agent model in your ' +
  'workspace: it keeps every current setting, changes only the agent code to this app’s version, and checks that ' +
  'questions still run with each person’s own access, rolling back if not. It takes about 15 to 30 minutes, and ' +
  'answers keep working while it runs.';

export function updateInProgress(overview: ModelUpdateOverview | null): boolean {
  return overview?.update?.status === 'running' || overview?.update?.status === 'starting';
}

/** Whether turning on Agent Memory or Agent Search runs an update the administrator must accept. */
export function turningOnRunsUpdate(overview: ModelUpdateOverview | null): boolean {
  if (!overview) return true;
  return overview.accepts === false && !updateInProgress(overview);
}

export async function fetchModelUpdateOverview(): Promise<ModelUpdateOverview | null> {
  try {
    const response = await fetch('/api/admin/model-update', { credentials: 'same-origin' });
    return response.ok ? ((await response.json()) as ModelUpdateOverview) : null;
  } catch {
    return null;
  }
}

export async function startModelUpdateAgain(): Promise<ModelUpdateOverview | null> {
  const response = await fetch('/api/admin/model-update', {
    method: 'POST',
    credentials: 'same-origin',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ accepted: true }),
  });
  return response.ok ? ((await response.json()) as ModelUpdateOverview) : null;
}

/** One sentence for administrators about the update behind a turned-on feature, or '' when there is nothing to say. */
export function modelUpdateSentence(overview: ModelUpdateOverview | null, featureOn: boolean): string {
  if (!overview || !featureOn) return '';
  const update = overview.update;
  if (update?.status === 'running' || update?.status === 'starting') {
    return 'Updating the agent model so it can use this. Answers keep working meanwhile.';
  }
  if (overview.accepts) {
    return update?.status === 'succeeded' && update.toVersion
      ? `The agent model was updated to version ${update.toVersion} and uses this now.`
      : '';
  }
  if (overview.accepts === null) {
    return 'The app cannot read the agent model’s configuration right now, so it cannot tell whether answers use this yet.';
  }
  if (update?.status === 'rolled_back') {
    return `The agent model update was rolled back, so answers do not use this yet. ${update.detail}`.trim();
  }
  if (update?.status === 'failed' || update?.status === 'blocked') {
    return `The agent model update did not finish, so answers do not use this yet. ${update.detail}`.trim();
  }
  return 'Answers do not use this until the agent model is updated.';
}

/** Whether to offer starting the update again. */
export function offersRetry(overview: ModelUpdateOverview | null, featureOn: boolean): boolean {
  return Boolean(overview && featureOn && overview.accepts === false && !updateInProgress(overview));
}
