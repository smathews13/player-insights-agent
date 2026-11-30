/**
 * Browser-safe Experimental settings contract.
 *
 * Layout imports this on the initial Ask path, so this module deliberately has
 * no runtime dependency. The Zod schemas live in experimental-settings.ts and
 * are imported only by the server and lazy Settings code.
 */
export interface ExperimentalFeatures {
  aiGateway: boolean;
  benchmarkLab: boolean;
  contractObservatory?: boolean;
  egressControls: boolean;
  forecasting: boolean;
  genieCodeMcp?: boolean;
  memory?: boolean;
  notebookAgentSync: boolean;
  search?: boolean;
}

export const EXPERIMENTAL_FEATURE_KEYS = [
  'aiGateway',
  'benchmarkLab',
  'contractObservatory',
  'egressControls',
  'forecasting',
  'genieCodeMcp',
  'memory',
  'notebookAgentSync',
  'search',
] as const;

export const NO_EXPERIMENTS: Readonly<ExperimentalFeatures> = {
  aiGateway: true,
  benchmarkLab: false,
  contractObservatory: false,
  egressControls: false,
  forecasting: false,
  genieCodeMcp: false,
  memory: true,
  notebookAgentSync: false,
  search: true,
};

function record(value: unknown): Record<string, unknown> | null {
  return value !== null && typeof value === 'object' && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : null;
}

/**
 * Decode the complete server response shape Layout needs.
 *
 * Exact booleans and a nonnegative integer are the full contract. Unknown
 * response fields are ignored for forward compatibility. Missing known flags
 * take their default, matching the authoritative server schema for legacy rows:
 * AI Gateway, Memory and Search on, everything else off.
 */
export function decodeExperimentalSettingsDocument(
  value: unknown
): { settings: ExperimentalFeatures; revision: number } | null {
  const document = record(value);
  const settings = record(document?.settings);
  const revision = document?.revision;
  if (
    !settings ||
    !EXPERIMENTAL_FEATURE_KEYS.every((key) => settings[key] === undefined || typeof settings[key] === 'boolean') ||
    !Number.isInteger(revision) ||
    Number(revision) < 0
  ) {
    return null;
  }
  return {
    settings: {
      aiGateway: settings.aiGateway !== false,
      benchmarkLab: settings.benchmarkLab === true,
      contractObservatory: settings.contractObservatory === true,
      egressControls: settings.egressControls === true,
      forecasting: settings.forecasting === true,
      genieCodeMcp: settings.genieCodeMcp === true,
      memory: settings.memory !== false,
      notebookAgentSync: settings.notebookAgentSync === true,
      search: settings.search !== false,
    },
    revision: Number(revision),
  };
}
