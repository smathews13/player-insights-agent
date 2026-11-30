import { existsSync, mkdtempSync, readFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { describe, expect, it } from 'vitest';
import {
  MODEL_UPDATE_DIR,
  MODEL_UPDATE_REQUIREMENTS,
  copyModelUpdateSources,
  updateRequirements,
} from './model-update-sources.mjs';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');

describe('model update sources in the deploy artifact', () => {
  it("install the served model's own dependencies plus the deploy client", () => {
    const requirements = updateRequirements(readFileSync(path.join(ROOT, '..', 'agent', 'pyproject.toml'), 'utf8'));
    expect(requirements).toContain('mlflow>=');
    expect(requirements).toContain('databricks-sdk>=');
    expect(requirements.trim().split('\n').at(-1)).toBe('databricks-agents');
    expect(() => updateRequirements('[project]\nname = "x"\n')).toThrow(/no dependencies/);
  });

  it('carry the runner, what log_model.py loads, and the identity check, and no tests', async () => {
    const outDir = mkdtempSync(path.join(tmpdir(), 'pia-model-update-'));
    await copyModelUpdateSources({ root: ROOT, outDir });
    const shipped = path.join(outDir, MODEL_UPDATE_DIR);
    for (const file of [
      'agent/model_update.py',
      'agent/log_model.py',
      'agent/deploy_agent.py',
      'agent/agent.py',
      'agent/reference_context.py',
      'bundle/model-user-auth-check.py',
      MODEL_UPDATE_REQUIREMENTS,
    ]) {
      expect(existsSync(path.join(shipped, file)), file).toBe(true);
    }
    expect(existsSync(path.join(shipped, 'agent', 'knowledge'))).toBe(true);
    expect(existsSync(path.join(shipped, 'agent', 'tests'))).toBe(false);
    expect(existsSync(path.join(shipped, 'requirements.txt'))).toBe(false);
  });
});
