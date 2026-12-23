import type { UsageWindow } from './account-usage';

/** A quota window as a row to show. `idle`: it has reset, and no request has started it again. */
export type QuotaRow = UsageWindow & { idle?: boolean };

/**
 * The rows of a reading, the 5h window first. Claude Code leaves a window out of a reading once it has reset, so one of `labels`
 * that is missing reads 0% until the next request starts it. No imports but types: the daemon's page bundles this file.
 */
export function quotaRows(windows: readonly UsageWindow[], labels: readonly string[] = ['5h', '7d']): QuotaRow[] {
  const missing = labels.filter(label => !windows.some(window => window.label === label));
  return [...missing.map(label => ({ label, used: 0, idle: true })), ...windows].sort((a, b) => rank(a.label) - rank(b.label));
}

function rank(label: string): number {
  return label === '5h' ? 0 : label === '7d' ? 1 : 2;
}
