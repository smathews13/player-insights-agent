import { beforeEach, describe, expect, it, vi } from 'vitest';

const { retrieveReferences, memoryRuntime, recallMemories } = vi.hoisted(() => ({
  retrieveReferences: vi.fn<(...args: unknown[]) => Promise<unknown>>(),
  memoryRuntime: vi.fn<(...args: unknown[]) => Promise<unknown>>(),
  recallMemories: vi.fn<(...args: unknown[]) => Promise<unknown>>(),
}));

vi.mock('./search-runtime', () => ({ retrieveReferences }));
vi.mock('./memory-runtime', () => ({ memoryRuntime }));
vi.mock('./memory-store', () => ({ recallMemories }));

const { gatherAskContext } = await import('./ask-context');

const client = { lakebase: {} } as never;
const input = {
  email: 'Ana@Example.com',
  persona: null,
  prompt: 'players by region',
  token: 'caller-token',
  requestId: 'req-1',
};
const on = () => Promise.resolve(true);
const references = [{ asset: 'c.s.players', title: 'c.s.players', text: 'Players.' }];
const memories = [{ id: 'm1', text: 'Prefer weekly charts.' }];

beforeEach(() => {
  retrieveReferences.mockReset().mockResolvedValue({ status: 'used', references });
  memoryRuntime.mockReset().mockResolvedValue({ status: 'on', client: {} });
  recallMemories.mockReset().mockResolvedValue({ status: 'used', memories });
});

describe('Ask context', () => {
  it('sends nothing to a model version that does not read it', async () => {
    const context = await gatherAskContext(client, input, { accepts: () => Promise.resolve(false), enabled: on });
    expect(context).toEqual({ memories: undefined, references: undefined });
    expect(retrieveReferences).not.toHaveBeenCalled();
    expect(memoryRuntime).not.toHaveBeenCalled();
  });

  it('checks reference visibility as the caller, under the same identity memory uses', async () => {
    const visible = vi.fn(() => Promise.resolve(true));
    const context = await gatherAskContext(
      client,
      { ...input, persona: { id: 'analyst', displayName: 'Analyst' } },
      { accepts: () => Promise.resolve(true), visible, enabled: on }
    );
    expect(context).toEqual({ memories, references });
    const check = retrieveReferences.mock.calls[0][2] as (asset: string) => Promise<boolean>;
    await check('c.s.players');
    expect(visible).toHaveBeenCalledWith('caller-token', 'user:ana@example.com|persona:analyst', 'c.s.players');
  });

  it('does not wait on the model config for a feature that is off', async () => {
    const accepts = vi.fn(() => Promise.resolve(true));
    const context = await gatherAskContext(client, input, { accepts, enabled: () => Promise.resolve(false) });
    expect(context).toEqual({ memories: undefined, references: undefined });
    expect(accepts).not.toHaveBeenCalled();
  });

  it('sends each kind the model reads, independently', async () => {
    const context = await gatherAskContext(client, input, {
      accepts: (kind) => Promise.resolve(kind === 'reference_context'),
      enabled: on,
    });
    expect(context).toEqual({ memories: undefined, references });
  });

  it('skips references without a caller credential to check them against', async () => {
    const context = await gatherAskContext(
      client,
      { ...input, token: null },
      { accepts: () => Promise.resolve(true), enabled: on }
    );
    expect(context.references).toBeUndefined();
    expect(retrieveReferences).not.toHaveBeenCalled();
  });

  it('never holds a question past the deadline, and a failure costs only that kind', async () => {
    retrieveReferences.mockReturnValue(new Promise(() => undefined));
    recallMemories.mockRejectedValue(new Error('store down'));
    const started = Date.now();
    const context = await gatherAskContext(client, input, {
      accepts: () => Promise.resolve(true),
      deadlineMs: 30,
      enabled: on,
    });
    expect(Date.now() - started).toBeLessThan(1_000);
    expect(context).toEqual({ memories: undefined, references: undefined });
  });
});
