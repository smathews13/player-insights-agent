import { useState } from 'react';
import { Dialog } from './Dialog';
import { Button } from './ui';
import {
  MODEL_UPDATE_NOTICE,
  modelUpdateSentence,
  offersRetry,
  startModelUpdateAgain,
  type ModelUpdateOverview,
} from './model-update-api';

export function ModelUpdateDialog({
  feature,
  onAccept,
  onCancel,
}: {
  feature: string;
  onAccept: () => void;
  onCancel: () => void;
}) {
  return (
    <Dialog
      overlayClassName="settings-discard-overlay"
      contentClassName="settings-discard"
      labelledBy="model-update-title"
      describedBy="model-update-description"
      onDismiss={onCancel}
    >
      <h3 id="model-update-title">Turn on {feature} and update the agent model?</h3>
      <p id="model-update-description">{MODEL_UPDATE_NOTICE}</p>
      <div className="settings-discard-actions">
        <Button variant="outline" type="button" onClick={onCancel}>
          Cancel
        </Button>
        <Button type="button" onClick={onAccept}>
          Turn on and update
        </Button>
      </div>
    </Dialog>
  );
}

export function ModelUpdateLine({
  overview,
  featureOn,
  onChanged,
}: {
  overview: ModelUpdateOverview | null;
  featureOn: boolean;
  onChanged: (overview: ModelUpdateOverview | null) => void;
}) {
  const [starting, setStarting] = useState(false);
  const sentence = modelUpdateSentence(overview, featureOn);
  if (!sentence) return null;
  const runUrl = overview?.update?.status === 'running' ? overview.update.runUrl : null;
  return (
    <p className="exp-feature-live-status" role="status">
      {sentence}{' '}
      {runUrl ? (
        <a href={runUrl} target="_blank" rel="noreferrer">
          View the update run
        </a>
      ) : null}
      {offersRetry(overview, featureOn) ? (
        <Button
          variant="outline"
          size="sm"
          type="button"
          disabled={starting}
          onClick={() => {
            setStarting(true);
            void startModelUpdateAgain()
              .then((next) => {
                if (next) onChanged(next);
              })
              .catch(() => undefined)
              .finally(() => setStarting(false));
          }}
        >
          Update the agent model now
        </Button>
      ) : null}
    </p>
  );
}
