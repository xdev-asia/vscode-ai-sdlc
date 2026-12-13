/** The tokens of a Claude Code run by kind. Pure: no `vscode`, so the tests run it as it is. */
export interface TokenCounts {
  /** New input the model read. */
  input: number;
  /** Input written to the prompt cache. */
  cacheCreation: number;
  /** Input read from the prompt cache. */
  cacheRead: number;
  output: number;
}

export const noCounts: TokenCounts = { input: 0, cacheCreation: 0, cacheRead: 0, output: 0 };

const keys = ['input', 'cacheCreation', 'cacheRead', 'output'] as const;

export function addCounts(a: TokenCounts | undefined, b: TokenCounts | undefined): TokenCounts {
  return {
    input: (a?.input ?? 0) + (b?.input ?? 0),
    cacheCreation: (a?.cacheCreation ?? 0) + (b?.cacheCreation ?? 0),
    cacheRead: (a?.cacheRead ?? 0) + (b?.cacheRead ?? 0),
    output: (a?.output ?? 0) + (b?.output ?? 0)
  };
}

export const totalOf = (counts: TokenCounts): number => counts.input + counts.cacheCreation + counts.cacheRead + counts.output;

/**
 * The share of what the model read that came from the prompt cache. Output is never cached, so it is not in it.
 * `undefined` when nothing was read.
 */
export function cacheHitRate(counts: TokenCounts): number | undefined {
  const read = counts.input + counts.cacheCreation + counts.cacheRead;
  return read > 0 ? counts.cacheRead / read : undefined;
}

/**
 * Counts from a stored or received value. A key that is missing is 0 (a usage with only `output_tokens` is counts of
 * 0, 0, 0 and n, as `tokenUsage` reads it); `undefined` when no key is there or one is not a non-negative number.
 */
export function readCounts(value: unknown): TokenCounts | undefined {
  if (!value || typeof value !== 'object') return undefined;
  const record = value as Record<string, unknown>;
  const counts = { ...noCounts };
  let found = false;
  for (const key of keys) {
    const count = record[key];
    if (count === undefined) continue;
    if (typeof count !== 'number' || !Number.isFinite(count) || count < 0) return undefined;
    counts[key] = Math.round(count);
    found = true;
  }
  return found ? counts : undefined;
}

/** Adds the counts of one step or gate to a run, and to the account that ran it. Nothing is added without counts. */
export function addRunUsage(run: { usage?: TokenCounts; usageByAccount?: Record<string, TokenCounts> }, accountId: string, usage: TokenCounts | undefined): void {
  if (!usage) return;
  run.usage = addCounts(run.usage, usage);
  run.usageByAccount = { ...run.usageByAccount, [accountId]: addCounts(run.usageByAccount?.[accountId], usage) };
}

/** The counts and their cache hit rate, as the MCP views and the overview report them; the rate is left out when nothing was read. */
export function withRate(counts: TokenCounts): TokenCounts & { cacheHitRate?: number } {
  return { ...counts, ...rateField(counts) };
}

/** `{ cacheHitRate }` rounded to 4 digits, or nothing when nothing was read: the one place a reported rate is rounded. */
export function rateField(counts: TokenCounts): { cacheHitRate?: number } {
  const rate = cacheHitRate(counts);
  return rate === undefined ? {} : { cacheHitRate: Number(rate.toFixed(4)) };
}

/** A rate as a whole percent, 87 for 0.87. */
export const percent = (rate: number): number => Math.round(rate * 100);

/**
 * The counts of a set of steps, and how many of the steps that used tokens had counts. A step that used none (it never
 * ran) is not counted, so it does not make "2 of 3 steps" of a run whose third step is still waiting.
 */
export function sumCounts(records: Iterable<{ usage?: TokenCounts; tokens?: number }>): { usage?: TokenCounts; stepsWithCounts: number; steps: number } {
  let usage: TokenCounts | undefined;
  let steps = 0;
  let stepsWithCounts = 0;
  for (const record of records) {
    if (!record.usage && !(record.tokens && record.tokens > 0)) continue;
    steps += 1;
    if (!record.usage) continue;
    stepsWithCounts += 1;
    usage = addCounts(usage, record.usage);
  }
  return { ...(usage ? { usage } : {}), stepsWithCounts, steps };
}
