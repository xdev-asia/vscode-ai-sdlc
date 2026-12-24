/** The lines two texts share and the ones that differ, for the read-only diff of the page. */
export interface DiffLine {
  kind: 'same' | 'added' | 'removed';
  text: string;
}

/** Above this many cells (lines of one side times lines of the other) the part that differs is shown as removed, then added. */
const cellLimit = 4_000_000;

const linesOf = (text: string): string[] => {
  const lines = text.split(/\r\n|\n/);
  if (lines.at(-1) === '') lines.pop();
  return lines;
};

export function lineDiff(left: string, right: string): DiffLine[] {
  const a = linesOf(left), b = linesOf(right);
  let start = 0, aEnd = a.length, bEnd = b.length;
  while (start < aEnd && start < bEnd && a[start] === b[start]) start++;
  while (aEnd > start && bEnd > start && a[aEnd - 1] === b[bEnd - 1]) { aEnd--; bEnd--; }
  const same = (lines: string[]): DiffLine[] => lines.map(text => ({ kind: 'same', text }));
  return [...same(a.slice(0, start)), ...changed(a.slice(start, aEnd), b.slice(start, bEnd)), ...same(a.slice(aEnd))];
}

function changed(a: string[], b: string[]): DiffLine[] {
  const removed = a.map((text): DiffLine => ({ kind: 'removed', text })), added = b.map((text): DiffLine => ({ kind: 'added', text }));
  if (!a.length || !b.length || a.length * b.length > cellLimit) return [...removed, ...added];
  // Longest common subsequence: common[i][j] of the lines from i and from j on.
  const width = b.length + 1;
  const common = new Uint32Array((a.length + 1) * width);
  for (let i = a.length - 1; i >= 0; i--) {
    for (let j = b.length - 1; j >= 0; j--) {
      common[i * width + j] = a[i] === b[j] ? common[(i + 1) * width + j + 1] + 1 : Math.max(common[(i + 1) * width + j], common[i * width + j + 1]);
    }
  }
  const result: DiffLine[] = [];
  let i = 0, j = 0;
  while (i < a.length && j < b.length) {
    if (a[i] === b[j]) { result.push({ kind: 'same', text: a[i] }); i++; j++; }
    else if (common[(i + 1) * width + j] >= common[i * width + j + 1]) result.push(removed[i++]);
    else result.push(added[j++]);
  }
  return [...result, ...removed.slice(i), ...added.slice(j)];
}

/** The diff with long unchanged parts left out: `context` lines stay around each change. */
export function folded(lines: readonly DiffLine[], context = 3): (DiffLine | { kind: 'skipped'; count: number })[] {
  const keep = new Uint8Array(lines.length);
  lines.forEach(({ kind }, index) => {
    if (kind !== 'same') for (let near = Math.max(0, index - context); near <= Math.min(lines.length - 1, index + context); near++) keep[near] = 1;
  });
  const result: (DiffLine | { kind: 'skipped'; count: number })[] = [];
  lines.forEach((line, index) => {
    const last = result.at(-1);
    if (keep[index]) result.push(line);
    else if (last?.kind === 'skipped') last.count++;
    else result.push({ kind: 'skipped', count: 1 });
  });
  return result;
}
