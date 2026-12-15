import type { AccountUsage } from '../../account-usage';

/**
 * The numbers behind a quota bar on the Accounts page. `used` is a percentage of the window (the extension's tree shows the
 * same), clamped to 0 to 100 for the bar; the tone follows its 70 and 90 marks.
 */

export type QuotaTone = 'ok' | 'warn' | 'danger';

export interface QuotaBar {
  /** The window as written on the page: `Week` for `7d`, the label itself otherwise (`5h`). */
  label: string;
  /** 0 to 100, one decimal at most. */
  used: number;
  tone: QuotaTone;
  /** The text after the bar: `42% used`, or `Full` at 100. */
  valueText: string;
  full: boolean;
  /** When the window resets, relative to `now`: `resets in 2 h 10 min`; empty when the reading has no reset time. */
  reset: string;
}

export interface QuotaView {
  /** `none`: no reading yet (or not a Claude account); `signedOut` and `unavailable` come from the reading itself. */
  state: 'none' | 'signedOut' | 'unavailable' | 'ok';
  bars: QuotaBar[];
  plan?: string;
}

export function quotaTone(used: number): QuotaTone {
  return used >= 90 ? 'danger' : used >= 70 ? 'warn' : 'ok';
}

export function windowLabel(label: string): string {
  return label === '7d' ? 'Week' : label;
}

/** `2 h 10 min`, `45 min`, `3 d 4 h`; under a minute reads `under 1 min`. */
export function duration(ms: number): string {
  const minutes = Math.floor(ms / 60_000);
  if (minutes < 1) return 'under 1 min';
  const days = Math.floor(minutes / 1440), hours = Math.floor((minutes % 1440) / 60), rest = minutes % 60;
  if (days > 0) return hours ? `${days} d ${hours} h` : `${days} d`;
  if (hours > 0) return rest ? `${hours} h ${rest} min` : `${hours} h`;
  return `${rest} min`;
}

export function resetText(resetsAt: number | undefined, full: boolean, now: number): string {
  if (resetsAt === undefined) return '';
  const left = resetsAt - now;
  if (left <= 0) return 'reset';
  return `${full ? 'available again in' : 'resets in'} ${duration(left)}`;
}

function rank(label: string): number {
  return label === '5h' ? 0 : label === '7d' ? 1 : 2;
}

export function quotaBars(usage: AccountUsage | undefined, now: number): QuotaView {
  if (!usage) return { state: 'none', bars: [] };
  const plan = usage.plan;
  const bars = usage.windows
    .filter(window => Number.isFinite(window.used))
    .map(window => {
      const used = Math.min(100, Math.max(0, Number(window.used.toFixed(1))));
      const full = window.used >= 100;
      return {
        label: windowLabel(window.label), used, tone: quotaTone(window.used), full,
        valueText: full ? 'Full' : `${used}% used`, reset: resetText(window.resetsAt, full, now), order: rank(window.label)
      };
    })
    .sort((a, b) => a.order - b.order)
    .map(({ order: _order, ...bar }) => bar);
  if (bars.length) return { state: 'ok', bars, ...(plan ? { plan } : {}) };
  if (usage.signedOut) return { state: 'signedOut', bars: [], ...(plan ? { plan } : {}) };
  if (usage.unavailable) return { state: 'unavailable', bars: [], ...(plan ? { plan } : {}) };
  return { state: 'none', bars: [], ...(plan ? { plan } : {}) };
}
