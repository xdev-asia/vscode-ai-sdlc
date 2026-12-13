/**
 * The digest of a spec that two or more tasks of a plan name (xdevAi.squad.specDigest): a few thousand characters that
 * stand in for a long file. Pure and deterministic, with no model call and no vscode import; the files are read by the
 * caller. See docs/specs/2026-12-12-squad-token-savings-design.md, Feature 3.
 */
import { createHash } from 'node:crypto';

/** The reserved start of the name of a digest artifact, and its fixed author. */
export const digestPrefix = 'Digest: ';
export const digestAuthor = 'Squad digest';
/** Digest artifacts kept in all, per project. */
export const digestLimit = 12;
export const digestDefaults = { minLines: 120, maxChars: 3_000 } as const;

/** A name that only the digest code may save under: names are compared without case, so the check is too. */
export const isDigestName = (name: string): boolean => /^\s*digest:\s/i.test(name);
/** The artifact of one spec of one plan: the plan id (8 characters) keeps two plans that name one spec apart. */
export const digestName = (spec: string, planId: string): string => `${digestPrefix}${spec} (${planId.slice(0, 8)})`;
/** The plan a digest artifact name belongs to, or undefined for any other name. */
export const digestPlan = (name: string): string | undefined => /^Digest: .* \(([a-z0-9-]{8})\)$/i.exec(name.replace(/\s+/g, ' ').trim())?.[1];

/** The first 12 characters of the SHA-256 of the spec text: what a digest was made from. */
export const digestHash = (text: string): string => createHash('sha256').update(text).digest('hex').slice(0, 12);

/** A spec has at least `minLines` lines and more characters than the cap: a smaller one is read whole at no loss. */
export function isSpecText(text: string, minLines: number, maxChars: number): boolean {
  return text.length > maxChars && text.split('\n').length >= minLines;
}

export interface NamedSpec {
  path: string;
  /** Indexes of the briefs that name it. */
  tasks: number[];
}

const withoutFences = (brief: string): string => brief.replace(/^[ \t]*(```|~~~)[^\n]*\n[\s\S]*?(?:\n[ \t]*\1[^\n]*(?=\n|$)|$)/gm, '');
const markdownPath = /(?:^|[\s`'"(\[<])((?:[\w.-]+\/)*[\w.-]+\.md)(?=$|[\s`'")\]>,;:.!?])/g;

/**
 * The files ending .md that two or more briefs name and that `isSpec` accepts (it checks that the file exists and is long
 * enough). A path in a code fence is an example, not a reference. A path outside the repository is not a spec.
 */
export function specsNamedIn(briefs: readonly string[], isSpec: (path: string) => boolean): NamedSpec[] {
  const named = new Map<string, Set<number>>();
  for (const [index, brief] of briefs.entries()) {
    for (const path of pathsIn(brief)) (named.get(path) ?? named.set(path, new Set()).get(path)!).add(index);
  }
  return [...named].filter(([path, tasks]) => tasks.size >= 2 && isSpec(path)).map(([path, tasks]) => ({ path, tasks: [...tasks] }));
}

/** The paths ending .md that one brief names outside a code fence, without a leading ./, once each. None goes above its folder. */
export function pathsIn(brief: string): string[] {
  const found = new Set<string>();
  for (const match of withoutFences(brief).matchAll(markdownPath)) {
    const path = match[1].replace(/^(?:\.\/)+/, '');
    if (path && !path.split('/').some(part => part === '..' || part === '.' || part === '')) found.add(path);
  }
  return [...found];
}

export interface DigestOptions {
  minLines: number;
  maxChars: number;
}

/** The settings xdevAi.squad.specDigest, specDigestMinLines (default 120, least 20) and specDigestMaxChars (3,000; 500 to 20,000); undefined when it is off. */
export function digestOptions(enabled: unknown, minLines: unknown, maxChars: unknown): DigestOptions | undefined {
  if (enabled === false) return undefined;
  const lines = Number(minLines);
  const chars = Number(maxChars);
  return {
    minLines: Number.isFinite(lines) ? Math.max(20, Math.round(lines)) : digestDefaults.minLines,
    maxChars: Number.isFinite(chars) ? Math.min(20_000, Math.max(500, Math.round(chars))) : digestDefaults.maxChars
  };
}

interface Section {
  heading: string;
  /** The heading line and everything under it, without trailing blank lines. */
  text: string;
  key: boolean;
}

const keyHeading = /goal|non-goal|acceptance|open question|files and symbols|design/i;
const headingLevel = (line: string): number => /^(#{1,6})\s+\S/.exec(line)?.[1].length ?? 0;
const trimEnd = (lines: readonly string[]): string => lines.join('\n').replace(/\s+$/, '');

/** The first block of lines that are not blank, at most `limit` characters. */
function firstParagraph(lines: readonly string[], limit: number): string {
  const start = lines.findIndex(line => line.trim());
  if (start < 0) return '';
  const end = lines.findIndex((line, index) => index > start && !line.trim());
  return trimEnd(lines.slice(start, end < 0 ? undefined : end)).slice(0, limit).trimEnd();
}

/** The lines of a section that fit in `room` characters, cut at a line, with a mark that it was cut. */
function truncated(section: Section, room: number): string {
  const mark = '[…]';
  const lines = section.text.split('\n');
  const kept: string[] = [];
  let size = mark.length;
  for (const line of lines) {
    if (size + line.length + 1 > room && kept.length) break;
    kept.push(line);
    size += line.length + 1;
  }
  return kept.length >= lines.length ? section.text : trimEnd([...kept, mark]);
}

/**
 * A digest of `text` of at most `maxChars` characters: the title; the sections whose heading says goal, non-goal,
 * acceptance, open question, files and symbols, or design, whole while they fit (a long one is cut at a line, with the
 * room shared evenly); every other section reduced to its heading and its first paragraph; and `Cut: <headings>` for
 * each section that is not whole. The same text gives the same digest.
 */
export function digestSpec(text: string, maxChars: number): string {
  const lines = text.replace(/\r\n?/g, '\n').split('\n');
  let fence: string | undefined;
  const headings: { index: number; level: number }[] = [];
  for (const [index, line] of lines.entries()) {
    const marker = /^\s*(```|~~~)/.exec(line)?.[1];
    if (marker) fence = fence === undefined ? marker : fence === marker ? undefined : fence;
    else if (fence === undefined && headingLevel(line)) headings.push({ index, level: headingLevel(line) });
  }
  const titleAt = headings.find(heading => heading.level === 1);
  const below = headings.filter(heading => heading !== titleAt && (!titleAt || heading.index > titleAt.index));
  const level = Math.min(...below.map(heading => heading.level), 6);
  const starts = below.filter(heading => heading.level === level).map(heading => heading.index);
  const title = titleAt ? lines[titleAt.index].trim().slice(0, 200) : '';
  const first = starts[0] ?? lines.length;
  const preface = firstParagraph(lines.slice(titleAt ? titleAt.index + 1 : 0, first), 300);
  const sections: Section[] = starts.map((start, position) => {
    const body = lines.slice(start, starts[position + 1] ?? lines.length);
    const heading = body[0].replace(/^#+\s*/, '').trim();
    return { heading, text: trimEnd(body), key: keyHeading.test(heading) };
  });
  const head = [title, preface].filter(Boolean).join('\n\n');
  if (!sections.length) return (head || firstParagraph(lines, maxChars)).slice(0, maxChars);

  const reduced = (section: Section) => `${section.text.split('\n')[0]}\n${firstParagraph(section.text.split('\n').slice(1), 300)}`.trimEnd();
  const cutRoom = Math.min(Math.floor(maxChars * 0.15), 400);
  // Each part is joined to the next by a blank line.
  const body = Math.max(0, maxChars - head.length - cutRoom - 2 * (sections.length + 1));
  const reducedSize = sections.filter(section => !section.key).reduce((sum, section) => sum + reduced(section).length, 0);
  let keyRoom = body - Math.min(reducedSize, Math.floor(body * 0.3));
  // The key sections share the room: a short one takes what it needs, and a long one shares what is left.
  const shown = new Map<Section, string>();
  const byLength = sections.filter(section => section.key).sort((a, b) => a.text.length - b.text.length);
  for (const [position, section] of byLength.entries()) {
    const share = Math.floor(keyRoom / (byLength.length - position));
    const part = section.text.length <= share ? section.text : truncated(section, share);
    if (part.length <= keyRoom) {
      shown.set(section, part);
      keyRoom -= part.length;
    }
  }
  let left = body - [...shown.values()].reduce((sum, part) => sum + part.length, 0);
  for (const section of sections) {
    if (section.key) continue;
    const part = reduced(section);
    if (part.length <= left) {
      shown.set(section, part);
      left -= part.length;
    }
  }
  const whole = (section: Section) => shown.get(section) === section.text;
  const cut = sections.filter(section => !whole(section)).map(section => section.heading);
  // As many headings as fit in the room kept for the line; the rest are counted.
  let line = '';
  for (let count = cut.length; count > 0 && !line; count--) {
    const text = `Cut: ${cut.slice(0, count).join('; ')}${count < cut.length ? ` (+${cut.length - count} more)` : ''}`;
    if (text.length <= cutRoom || count === 1) line = text;
  }
  const parts = [head, ...sections.flatMap(section => shown.get(section) ? [shown.get(section)!] : []), line].filter(Boolean);
  const output = parts.join('\n\n');
  return output.length <= maxChars ? output : output.slice(0, maxChars).trimEnd();
}

export interface SpecDigest {
  spec: string;
  digest: string;
  sha: string;
  full_spec: string;
}

const cutMark = '\n[Cut to fit the total: read the full file.]';

/**
 * The digests of one prompt, at most `limit` characters of digest text in all (twice xdevAi.squad.specDigestMaxChars):
 * the first digests are whole, the next is cut to the room that is left, and the rest are left out.
 */
export function capDigests<T extends { digest: string }>(entries: readonly T[], limit: number): T[] {
  const kept: T[] = [];
  let left = limit;
  for (const entry of entries) {
    if (entry.digest.length <= left) {
      kept.push(entry);
      left -= entry.digest.length;
    } else if (left >= 200) {
      kept.push({ ...entry, digest: `${entry.digest.slice(0, left - cutMark.length).trimEnd()}${cutMark}` });
      left = 0;
    }
  }
  return kept;
}
