import { beforeEach, describe, expect, it, vi } from 'vitest';

import type { AppSpendFigure } from '../../shared/ops-contract';
import type { CostRange } from './ops-billing';
import {
  cachedLifetimeSpend,
  deploymentClippedSpendRange,
  displayedMonthlySpend,
  forgetLifetimeSpend,
  LIFETIME_SPEND_CACHE_MS,
  lifetimeSpendFigure,
  lifetimeSpendRange,
  readLifetimeMonths,
} from './ops-lifetime-spend';

const FIGURE: AppSpendFigure = {
  amount: 500,
  dbus: 1_000,
  currency: 'USD',
  sourceFrom: '2026-08-04',
  sourceThrough: '2026-09-02',
  completeness: 'complete',
  estimated: true,
};

describe('lifetime app spend', () => {
  beforeEach(forgetLifetimeSpend);

  it('bounds the lifetime query to available annual billing history', () => {
    expect(lifetimeSpendRange('2026-09-02')).toEqual({ from: '2025-09-02', to: '2026-09-02' });
  });

  it('starts at the exact first deployment instant instead of billing the earlier part of that day', () => {
    expect(lifetimeSpendRange('2026-09-23', '2026-08-04T17:42:10.000Z')).toEqual({
      from: '2026-08-04',
      to: '2026-09-23',
      fromTimestamp: '2026-08-04T17:42:10.000Z',
    });
  });

  it('clips a current-month range to the exact first deployment instant', () => {
    expect(deploymentClippedSpendRange({ from: '2026-09-01', to: '2026-09-23' }, '2026-09-08T17:42:10.000Z')).toEqual({
      from: '2026-09-08',
      to: '2026-09-23',
      fromTimestamp: '2026-09-08T17:42:10.000Z',
    });
  });

  it('keeps a current-month range intact when the app predates it', () => {
    expect(deploymentClippedSpendRange({ from: '2026-09-01', to: '2026-09-23' }, '2026-08-04T17:42:10.000Z')).toEqual({
      from: '2026-09-01',
      to: '2026-09-23',
    });
  });

  it('counts months older than the three visible rows and clips only the deployment month', async () => {
    const range = lifetimeSpendRange('2026-02-13', '2025-10-02T15:00:00Z');
    const read = vi.fn(({ from, to }: CostRange) =>
      Promise.resolve({ ...FIGURE, sourceFrom: from, sourceThrough: to })
    );
    const { completed, recentMonthlySpend } = await readLifetimeMonths({ range, read, key: 'app', now: 1_000 });
    expect(read.mock.calls.map(([month]) => month)).toEqual([
      { from: '2026-01-01', to: '2026-01-31' },
      { from: '2025-12-01', to: '2025-12-31' },
      { from: '2025-11-01', to: '2025-11-30' },
      { from: '2025-10-02', to: '2025-10-31', fromTimestamp: '2025-10-02T15:00:00.000Z' },
    ]);
    expect(recentMonthlySpend.map((row) => row.month)).toEqual(['2026-01', '2025-12', '2025-11']);
    const current = { ...FIGURE, sourceFrom: '2026-02-01', sourceThrough: '2026-02-12', amount: 10, dbus: 20 };
    expect(lifetimeSpendFigure(range, current, completed)).toEqual({
      ...FIGURE,
      sourceFrom: '2025-10-02',
      sourceThrough: '2026-02-12',
      amount: 2_010,
      dbus: 4_020,
    });
  });

  it('adds the two-decimal readings the Cost tab shows, including fractional allocations', async () => {
    const range = lifetimeSpendRange('2026-09-02', '2026-08-04T17:42:10Z');
    const { completed, recentMonthlySpend } = await readLifetimeMonths({
      range,
      key: 'app',
      now: 1_000,
      read: () => Promise.resolve({ ...FIGURE, amount: 1.005, dbus: 2.004 }),
    });
    const current = displayedMonthlySpend({ ...FIGURE, amount: 3.005, dbus: 4.004 });
    expect(recentMonthlySpend[0]).toMatchObject({ amount: 1.01, dbus: 2 });
    expect(lifetimeSpendFigure(range, current, completed)).toMatchObject({ amount: 4.02, dbus: 6 });
  });

  it('keeps measured months when one read fails and retries just that month', async () => {
    const range = lifetimeSpendRange('2026-09-02', '2026-07-01T00:00:00Z');
    const read = vi
      .fn<() => Promise<AppSpendFigure>>()
      .mockRejectedValueOnce(new Error('timeout'))
      .mockResolvedValue(FIGURE);
    const input = { range, read, key: 'app', now: 1_000 };
    const { completed, recentMonthlySpend } = await readLifetimeMonths(input);
    expect(recentMonthlySpend.map((row) => row.amount)).toEqual([null, 500]);
    expect(lifetimeSpendFigure(range, FIGURE, completed)).toMatchObject({
      amount: 1_000,
      dbus: 2_000,
      completeness: 'partial',
    });
    const refreshed = await readLifetimeMonths(input);
    expect(read).toHaveBeenCalledTimes(3);
    expect(lifetimeSpendFigure(range, FIGURE, refreshed.completed)).toMatchObject({
      amount: 1_500,
      dbus: 3_000,
      completeness: 'complete',
    });
  });

  it('carries partial coverage through the sum and distinguishes zero spend from no reading', () => {
    const range = lifetimeSpendRange('2026-09-02', '2026-08-04T17:42:10Z');
    const partial = { ...FIGURE, completeness: 'partial' as const };
    expect(lifetimeSpendFigure(range, FIGURE, [partial])).toMatchObject({
      amount: 1_000,
      dbus: 2_000,
      completeness: 'partial',
    });
    const missing = { ...FIGURE, amount: null, dbus: null, completeness: 'unavailable' as const };
    expect(lifetimeSpendFigure(range, missing, [{ ...partial, amount: 0, dbus: null }])).toMatchObject({
      amount: 0,
      dbus: null,
      completeness: 'partial',
    });
    expect(lifetimeSpendFigure(range, missing, [missing])).toMatchObject({
      amount: null,
      dbus: null,
      completeness: 'unavailable',
    });
  });

  it('coalesces concurrent reads and reuses the completed snapshot until expiry', async () => {
    const read = vi.fn(() => Promise.resolve(FIGURE));
    const [first, second] = await Promise.all([
      cachedLifetimeSpend('caller|workspace|2026-09-02', 1_000, read),
      cachedLifetimeSpend('caller|workspace|2026-09-02', 1_000, read),
    ]);
    expect(first).toEqual(FIGURE);
    expect(second).toEqual(FIGURE);
    await cachedLifetimeSpend('caller|workspace|2026-09-02', 1_000 + LIFETIME_SPEND_CACHE_MS - 1, read);
    expect(read).toHaveBeenCalledTimes(1);
    await cachedLifetimeSpend('caller|workspace|2026-09-02', 1_000 + LIFETIME_SPEND_CACHE_MS, read);
    expect(read).toHaveBeenCalledTimes(2);
  });
});
