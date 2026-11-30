/**
 * Saved memories, for the signed-in person only.
 *
 * Every route works on the caller's own memories and nobody else's. Whose
 * memories those are is decided by memory-scope.ts from the verified caller and
 * the persona, if any, a Super admin assigned them. No body field, path segment
 * or query names a person, an actor or a store.
 *
 * Not an admin surface, on purpose: these are a person's own preferences, and
 * hiding their controls behind Settings would leave people unable to see or
 * remove what the app remembers about them.
 */
import type { Request, Response } from 'express';
import { z } from 'zod';
import { servedModelAcceptsContext } from '../lib/baked-model-config';
import { attachedExecution } from '../lib/execution-credential';
import { memoryScopeFor, type MemoryScope } from '../lib/memory-scope';
import { AGENT_MEMORY_OFF } from '../lib/managed-memory';
import { MEMORY_OFF_DETAIL, memoryRuntime, type MemoryRuntime, type MemoryRuntimeDeps } from '../lib/memory-runtime';
import {
  MEMORY_TEXT_MAX,
  MemoryRefusal,
  MemorySavePending,
  clearMemories,
  forgetMemory,
  listMemories,
  readRecallEnabled,
  saveMemory,
  writeRecallEnabled,
  MEMORY_ENTRIES_TABLE,
} from '../lib/memory-store';
import { userEmail, type InsightsAppKit } from './insights-routes';

const SaveBody = z.strictObject({ text: z.string().max(MEMORY_TEXT_MAX * 2) });
const RecallBody = z.strictObject({ recall: z.boolean() });
const MEMORY_ID = /^[0-9a-f-]{36}$/;

/** The caller's memory scope, from the verified caller and their assigned persona only. */
export function requestMemoryScope(req: Request): MemoryScope | null {
  let email = '';
  try {
    email = userEmail(req);
  } catch {
    return null;
  }
  const credential = attachedExecution(req);
  const persona = credential?.kind === 'assigned_service_principal' ? credential.persona : null;
  return memoryScopeFor(email, persona);
}

function crossSite(req: Request): boolean {
  return (req.header('sec-fetch-site') ?? '').trim().toLowerCase() === 'cross-site';
}

function refuseUnidentified(res: Response): void {
  res.status(401).json({ error: 'identity_required', detail: 'Sign in to see your saved preferences.' });
}

export const MEMORY_UNAVAILABLE =
  'Saved preferences are unavailable right now. An administrator can find the reason in the app logs.';

/** What a person may read about why memory is not on: the two actionable reasons, and nothing raw. */
function publicDetail(runtime: MemoryRuntime): string {
  if (runtime.status === 'on') return '';
  const detail = runtime.detail;
  if (detail === MEMORY_OFF_DETAIL || detail === AGENT_MEMORY_OFF) return detail;
  if (detail) console.warn(`[memory] Saved preferences are unavailable: ${detail}`);
  return MEMORY_UNAVAILABLE;
}

function storeFailure(res: Response, action: string, error: unknown): void {
  console.warn(`[memory] ${action} failed: ${(error as Error).message}`);
  res.status(503).json({ error: 'memory_unavailable', detail: `${action} failed. Nothing was changed; try again.` });
}

export function setupMemoryRoutes(
  appkit: InsightsAppKit,
  deps: MemoryRuntimeDeps & { applied?: () => Promise<boolean> } = {}
): void {
  const applied = deps.applied ?? (() => servedModelAcceptsContext('memory_context'));
  appkit.server.extend((app) => {
    app.get('/api/memory', async (req, res) => {
      const scope = requestMemoryScope(req);
      if (!scope) return refuseUnidentified(res);
      const email = scope.email;
      try {
        const held = await appkit.lakebase.query(
          `SELECT 1 FROM ${MEMORY_ENTRIES_TABLE} WHERE user_email = $1 LIMIT 1`,
          [email]
        );
        const runtime = await memoryRuntime(appkit, deps, { storeWhenOff: held.rows.length > 0 });
        const memories = runtime.client ? await listMemories(appkit.lakebase, runtime.client, scope, email) : [];
        res.json({
          status: runtime.status,
          detail: publicDetail(runtime),
          scope: scope.label,
          recall: await readRecallEnabled(appkit.lakebase, email),
          // False until the served model version reads saved preferences.
          applied: await applied().catch(() => false),
          memories,
          limit: MEMORY_TEXT_MAX,
        });
      } catch (error) {
        storeFailure(res, 'Reading your saved preferences', error);
      }
    });

    app.post('/api/memory', async (req, res) => {
      if (crossSite(req)) {
        res.status(403).json({ error: 'cross_site', detail: 'Cross-site requests are not accepted.' });
        return;
      }
      const scope = requestMemoryScope(req);
      if (!scope) return refuseUnidentified(res);
      const parsed = SaveBody.safeParse(req.body);
      if (!parsed.success) {
        res.status(400).json({ error: 'invalid_memory', detail: 'Send the preference as text.' });
        return;
      }
      const email = scope.email;
      const runtime = await memoryRuntime(appkit, deps);
      if (runtime.status !== 'on') {
        res.status(409).json({ error: 'memory_off', detail: publicDetail(runtime) });
        return;
      }
      try {
        res.status(201).json(await saveMemory(appkit.lakebase, runtime.client, scope, email, parsed.data.text));
      } catch (error) {
        if (error instanceof MemorySavePending) {
          res.status(202).json({ state: 'pending', detail: error.message });
          return;
        }
        if (error instanceof MemoryRefusal) {
          res.status(400).json({ error: 'memory_refused', detail: error.message });
          return;
        }
        storeFailure(res, 'Saving the preference', error);
      }
    });

    app.put('/api/memory/preferences', async (req, res) => {
      if (crossSite(req)) {
        res.status(403).json({ error: 'cross_site', detail: 'Cross-site requests are not accepted.' });
        return;
      }
      const scope = requestMemoryScope(req);
      if (!scope) return refuseUnidentified(res);
      const parsed = RecallBody.safeParse(req.body);
      if (!parsed.success) {
        res.status(400).json({ error: 'invalid_preference', detail: 'Send recall as true or false.' });
        return;
      }
      const email = scope.email;
      try {
        await writeRecallEnabled(appkit.lakebase, email, parsed.data.recall);
        res.json({ recall: parsed.data.recall });
      } catch (error) {
        storeFailure(res, 'Saving the preference', error);
      }
    });

    app.delete('/api/memory/:memoryId', async (req, res) => {
      if (crossSite(req)) {
        res.status(403).json({ error: 'cross_site', detail: 'Cross-site requests are not accepted.' });
        return;
      }
      const scope = requestMemoryScope(req);
      if (!scope) return refuseUnidentified(res);
      const memoryId = String(req.params.memoryId ?? '').toLowerCase();
      if (!MEMORY_ID.test(memoryId)) {
        res.status(404).json({ error: 'not_found', detail: 'That saved preference was not found.' });
        return;
      }
      try {
        const runtime = await memoryRuntime(appkit, deps, { storeWhenOff: true });
        if (!runtime.client) {
          res.status(503).json({ error: 'memory_unavailable', detail: publicDetail(runtime) });
          return;
        }
        const outcome = await forgetMemory(appkit.lakebase, runtime.client, scope, memoryId);
        if (outcome === 'not_found') {
          res.status(404).json({ error: 'not_found', detail: 'That saved preference was not found.' });
          return;
        }
        res.status(outcome === 'removed' ? 200 : 202).json({ state: outcome });
      } catch (error) {
        storeFailure(res, 'Removing the preference', error);
      }
    });

    app.delete('/api/memory', async (req, res) => {
      if (crossSite(req)) {
        res.status(403).json({ error: 'cross_site', detail: 'Cross-site requests are not accepted.' });
        return;
      }
      const scope = requestMemoryScope(req);
      if (!scope) return refuseUnidentified(res);
      const email = scope.email;
      try {
        const runtime = await memoryRuntime(appkit, deps, { storeWhenOff: true });
        const outcome = await clearMemories(appkit.lakebase, runtime.client, email, { actorId: scope.actorId });
        res.status(outcome.pending > 0 ? 202 : 200).json(outcome);
      } catch (error) {
        storeFailure(res, 'Clearing your saved preferences', error);
      }
    });
  });
}
