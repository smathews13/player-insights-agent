// The agent sources an in-app model update runs, shipped inside build/deploy so a
// Deploy-from-Git install carries them. Turning on Agent Memory or Agent Search
// uploads this folder to the app's own workspace folder and runs it once on
// serverless compute; the code that runs is the code this app was built from.
import { cp, mkdir, readFile, readdir, writeFile } from 'node:fs/promises';
import path from 'node:path';

export const MODEL_UPDATE_DIR = 'model-update';
export const MODEL_UPDATE_REQUIREMENTS = 'update-requirements.txt';

/** The pip requirements of the update run: the served model's own plus the deploy client. */
export function updateRequirements(pyproject) {
  const block = /^dependencies = \[([\s\S]*?)^\]/m.exec(pyproject)?.[1] ?? '';
  const pins = [...block.matchAll(/"([^"]+)"/g)].map((match) => match[1]);
  if (pins.length === 0) throw new Error('agent/pyproject.toml lists no dependencies');
  return [...pins, 'databricks-agents'].join('\n') + '\n';
}

export async function copyModelUpdateSources({ root, outDir }) {
  const repo = path.resolve(root, '..');
  const agent = path.join(repo, 'agent');
  const target = path.join(outDir, MODEL_UPDATE_DIR);
  await mkdir(path.join(target, 'agent'), { recursive: true });
  await mkdir(path.join(target, 'bundle'), { recursive: true });
  const entries = await readdir(agent, { withFileTypes: true });
  for (const entry of entries) {
    if (entry.isFile() && entry.name.endsWith('.py')) {
      await cp(path.join(agent, entry.name), path.join(target, 'agent', entry.name));
    }
  }
  await cp(path.join(agent, 'knowledge'), path.join(target, 'agent', 'knowledge'), { recursive: true });
  await cp(
    path.join(repo, 'bundle', 'model-user-auth-check.py'),
    path.join(target, 'bundle', 'model-user-auth-check.py')
  );
  await writeFile(
    path.join(target, MODEL_UPDATE_REQUIREMENTS),
    updateRequirements(await readFile(path.join(agent, 'pyproject.toml'), 'utf8'))
  );
}
