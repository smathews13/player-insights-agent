import type { AppMonthlySpend, AppSpendFigure } from '../../shared/ops-contract';
import type { CostRange } from './ops-billing';
import { recentCompletedMonths } from './ops-monthly-spend';

const DAY_MS = 86_400_000;
export const LIFETIME_SPEND_LOOKBACK_DAYS = 366;
export const LIFETIME_SPEND_CACHE_MS = 15 * 60_000;

type CachedLifetime = { at: number; value: AppSpendFigure } | { at: number; pending: Promise<AppSpendFigure> };

const cache = new Map<string, CachedLifetime>();
const spendPrecision = new Intl.NumberFormat('en-US', { useGrouping: false, maximumFractionDigits: 2 });

/** Keep a reporting range inside the app's actual lifetime, including a mid-day first deployment. */
export function deploymentClippedSpendRange(range: CostRange, firstDeployedAt?: string): CostRange {
  const deployedAt = firstDeployedAt ? Date.parse(firstDeployedAt) : Number.NaN;
  const rangeStart = Date.parse(`${range.from}T00:00:00Z`);
  const rangeEnd = Date.parse(`${range.to}T23:59:59.999Z`);
  if (
    !Number.isFinite(deployedAt) ||
    !Number.isFinite(rangeStart) ||
    !Number.isFinite(rangeEnd) ||
    deployedAt <= rangeStart ||
    deployedAt > rangeEnd
  ) {
    return range;
  }
  return {
    from: new Date(deployedAt).toISOString().slice(0, 10),
    to: range.to,
    fromTimestamp: new Date(deployedAt).toISOString(),
  };
}

/** System billing history is bounded; the returned range never asks beyond its available annual window. */
export function lifetimeSpendRange(throughDay: string, firstDeployedAt?: string): CostRange {
  const through = Date.parse(`${throughDay}T00:00:00Z`);
  if (!Number.isFinite(through)) return { from: throughDay, to: throughDay };
  const lookback = through - (LIFETIME_SPEND_LOOKBACK_DAYS - 1) * DAY_MS;
  const deployedAt = firstDeployedAt ? Date.parse(firstDeployedAt) : Number.NaN;
  const lowerBound = Number.isFinite(deployedAt) ? Math.max(lookback, deployedAt) : lookback;
  return {
    from: new Date(lowerBound).toISOString().slice(0, 10),
    to: throughDay,
    ...(Number.isFinite(deployedAt) && deployedAt >= lookback
      ? { fromTimestamp: new Date(deployedAt).toISOString() }
      : {}),
  };
}

/** Match the two decimals shown for both units before adding, so hidden fractions cannot move the total a cent. */
export function displayedMonthlySpend(figure: AppSpendFigure): AppSpendFigure {
  return {
    ...figure,
    amount: figure.amount === null ? null : Number(spendPrecision.format(figure.amount)),
    dbus: figure.dbus === null ? null : Number(spendPrecision.format(figure.dbus)),
  };
}

/** Walk back in batches the size of the recent-month panel, not a year's worth of simultaneous warehouse reads. */
export async function readLifetimeMonths(input: {
  range: CostRange;
  key: string;
  now: number;
  read: (range: CostRange) => Promise<AppSpendFigure>;
}) {
  const completed: AppSpendFigure[] = [];
  let recentMonthlySpend: AppMonthlySpend[] = [];
  let cursor = Date.parse(input.range.to);
  for (;;) {
    const batch = recentCompletedMonths(cursor, input.range.fromTimestamp ?? input.range.from);
    if (!batch.length) break;
    const figures = await Promise.all(
      batch.map(({ month: _month, ...range }) => {
        const key = [input.key, range.fromTimestamp ?? range.from, range.to].join('|');
        return cachedLifetimeSpend(key, input.now, () => input.read(range).then(displayedMonthlySpend)).catch(
          (): AppSpendFigure => ({
            amount: null,
            dbus: null,
            currency: '',
            sourceFrom: range.from,
            sourceThrough: '',
            completeness: 'unavailable',
            estimated: false,
          })
        );
      })
    );
    if (!completed.length) {
      recentMonthlySpend = figures.map(({ amount, dbus, currency }, index) => ({
        month: batch[index].month,
        amount,
        dbus,
        currency,
      }));
    }
    completed.push(...figures);
    cursor = Date.parse(batch[batch.length - 1].from);
  }
  return { completed, recentMonthlySpend };
}

/** Warehouse shares and model rates are range-dependent, so only the monthly readings are additive. */
export function lifetimeSpendFigure(
  range: CostRange,
  current: AppSpendFigure,
  completed: readonly AppSpendFigure[]
): AppSpendFigure {
  const months = [current, ...completed];
  const sum = (field: 'amount' | 'dbus') => {
    const values = months.map((month) => month[field]).filter((value) => value !== null);
    return values.length ? values.reduce((total, value) => total + Math.round(value * 100), 0) / 100 : null;
  };
  const currencies = new Set(months.filter((month) => month.amount !== null && month.currency).map((m) => m.currency));
  const amount = currencies.size > 1 ? null : sum('amount');
  const dbus = sum('dbus');
  const measured = amount !== null || dbus !== null;
  // The annual cutoff replaces the deployment instant when it is older or unknown.
  const partial =
    !range.fromTimestamp ||
    currencies.size > 1 ||
    months.some((month) => month.completeness !== 'complete' || month.amount === null || month.dbus === null);
  return {
    amount,
    dbus,
    currency: currencies.size > 1 ? '' : ([...currencies][0] ?? current.currency),
    sourceFrom: completed.length ? range.from : current.sourceFrom,
    sourceThrough: months.find((month) => month.sourceThrough)?.sourceThrough ?? '',
    completeness: !measured ? 'unavailable' : partial ? 'partial' : 'complete',
    estimated: measured && (partial || months.some((month) => month.estimated)),
  };
}

/** Cache completed months only: the current-month tiles can change on every read. */
export async function cachedLifetimeSpend(
  key: string,
  now: number,
  read: () => Promise<AppSpendFigure>
): Promise<AppSpendFigure> {
  const existing = cache.get(key);
  if (existing && now - existing.at < LIFETIME_SPEND_CACHE_MS) {
    return 'value' in existing ? existing.value : existing.pending;
  }
  const pending = read();
  cache.set(key, { at: now, pending });
  try {
    const value = await pending;
    cache.set(key, { at: now, value });
    return value;
  } catch (error) {
    if (cache.get(key)?.at === now) cache.delete(key);
    throw error;
  }
}

export function forgetLifetimeSpend(): void {
  cache.clear();
}
