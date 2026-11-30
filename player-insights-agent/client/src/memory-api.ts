/** The signed-in person's saved preferences. Every call is about the caller only. */

export type MemoryStatus = 'on' | 'off' | 'unavailable';

export interface SavedMemory {
  id: string;
  text: string;
  state: 'saving' | 'active' | 'deleting';
  createdAt: string;
}

export interface MemoryOverview {
  status: MemoryStatus;
  detail: string;
  scope: string;
  recall: boolean;
  /** Whether the agent in service reads saved preferences yet. */
  applied?: boolean;
  memories: SavedMemory[];
  limit: number;
}

export class MemoryApiError extends Error {
  readonly status: number;

  constructor(message: string, status = 0) {
    super(message);
    this.name = 'MemoryApiError';
    this.status = status;
  }
}

async function call<T>(path: string, init?: RequestInit): Promise<{ status: number; body: T }> {
  let response: Response;
  try {
    response = await fetch(path, { credentials: 'same-origin', ...init });
  } catch {
    throw new MemoryApiError('The network request failed. Check your connection and try again.');
  }
  const body = (await response.json().catch(() => null)) as (T & { detail?: string }) | null;
  if (!response.ok) {
    const detail = typeof body?.detail === 'string' && body.detail ? body.detail : '';
    throw new MemoryApiError(detail || `Saved preferences answered ${response.status}.`, response.status);
  }
  if (!body) throw new MemoryApiError('Saved preferences returned an unreadable response.', response.status);
  return { status: response.status, body };
}

const JSON_HEADERS = { 'Content-Type': 'application/json' };

export async function loadMemories(): Promise<MemoryOverview> {
  const { body } = await call<MemoryOverview>('/api/memory');
  if (!Array.isArray(body.memories)) throw new MemoryApiError('Saved preferences returned an unreadable response.');
  return body;
}

/** `pending` when the store did not confirm the save either way; it may still appear. */
export async function saveMemory(text: string): Promise<SavedMemory | 'pending'> {
  const { status, body } = await call<SavedMemory>('/api/memory', {
    method: 'POST',
    headers: JSON_HEADERS,
    body: JSON.stringify({ text }),
  });
  return status === 202 ? 'pending' : body;
}

/** `pending` when the app marked it for removal and is still finishing. */
export async function forgetMemory(id: string): Promise<'removed' | 'pending'> {
  const { status } = await call<{ state: string }>(`/api/memory/${encodeURIComponent(id)}`, { method: 'DELETE' });
  return status === 202 ? 'pending' : 'removed';
}

export async function clearMemories(): Promise<{ removed: number; pending: number }> {
  return (await call<{ removed: number; pending: number }>('/api/memory', { method: 'DELETE' })).body;
}

export async function setRecall(recall: boolean): Promise<boolean> {
  return (
    await call<{ recall: boolean }>('/api/memory/preferences', {
      method: 'PUT',
      headers: JSON_HEADERS,
      body: JSON.stringify({ recall }),
    })
  ).body.recall;
}
