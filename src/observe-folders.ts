/**
 * Takes the folders of this computer out of what is sent to the operations web: a title, a question or an error can name one, and with it
 * the person's user name or the folder of an AI account (docs/specs/2026-12-23-team-store-plan.md, choice 19).
 */
import { realpathSync } from 'node:fs';

/** A folder and what the web reads in its place. */
export interface HiddenFolder {
  path: string;
  as: string;
  /** What a path from another folder calls it: `any` where it comes after `../`, `start` where a path begins with it, as `quarry/src`. */
  names?: { any: readonly string[]; start: readonly string[] };
}

const onWindows = process.platform === 'win32';
const split = (path: string, windows: boolean) => path.split(windows ? /[\\/]+/ : /\/+/).filter(Boolean);
const escaped = (text: string) => text.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');

/** Each folder under every name it has: a link in its path makes git and the tools name another one. Longest first, so a folder inside another is itself. */
function named(folders: readonly HiddenFolder[], windows: boolean): HiddenFolder[] {
  const all = new Map<string, HiddenFolder>();
  for (const { path, as, names } of folders) {
    let real = path;
    try { real = realpathSync.native(path); } catch { /* gone: the name it had is hidden */ }
    // The root of a disk is in every path, and hiding it would hide nothing.
    for (const name of [path, real]) if (split(name, windows).length > (windows ? 1 : 0) && !all.has(name)) all.set(name, { path: name, as, names });
  }
  return [...all.values()].sort((a, b) => b.path.length - a.path.length);
}

/** A separator, also doubled as JSON writes it or as an address does. At most a few: a long row of them is not tried at each of its places. */
const separator = '(?:[\\\\/]|%2F|%2f|%5C|%5c){1,4}';
/** A name starts here: after nothing of a longer path, but also after an option as `-I`, a character of an address, a line break written as `\n`, or a colour of a terminal. */
const start = '(?:(?<![\\w.~-])|(?<=(?<![\\w-])-[A-Za-z])|(?<=%[0-9A-Fa-f]{2})|(?<=\\\\[nrt])|(?<=\\x1b\\[[\\d;]{0,20}m))';
/** Nothing of a path comes before. */
const pathStarts = '(?<![\\\\/]|%2[Ff]|%5[Cc])';
/** Where a text was cut, as this code and other programs say it. */
const cutHere = '(?=…|\\.\\.\\.|\\s?[[(][Tt]runcated[\\])])';
/** No letter goes on here, with an accent or not. */
const nameEnds = '(?![\\w\\u00c0-\\u024f\\u0300-\\u036f\\u1e00-\\u1eff-]|\\.\\w)';
/** What follows, as far as it goes: `abc` gives the pattern of ``, `a`, `ab` and `abc`. */
const upTo = (units: readonly string[]) => units.reduceRight((rest, unit) => `(?:${unit}${rest})?`, '');
/** The same for a name, of which at least one character is there. One with an accent can be cut inside its code: `%E1%BA`, `\\u1e`. */
const partOf = (names: readonly string[]) => names.flatMap(name => ['/', ...name]).slice(1).reduceRight((rest, unit) => {
  if (unit === '/') return `(?:${separator}${rest})?`;
  if (/[\w.-]/.test(unit) || /\p{Surrogate}/u.test(unit)) return `(?:${escaped(unit)}${rest})?`;
  const codes = [unit.normalize('NFC'), unit.normalize('NFD')].flatMap(form => [...addresses(form), ...escapes(form)]).filter(code => code !== unit);
  const whole = new Set([unit, unit.normalize('NFC'), unit.normalize('NFD'), ...(unit === ' ' ? ['\\ '] : []), ...codes]);
  return `(?:(?:${[...whole].map(escaped).join('|')})${rest}|${[...new Set(codes)].map(code => escaped(code[0]) + upTo([...code.slice(1)].map(escaped))).join('|')})?`;
}, '').slice(0, -1);

/** The disk of a Windows path as its programs write it: `C:`, `\\?\C:`, `/c` of Git Bash, `/mnt/c` of WSL, `/c%3A` of an address. */
function disk(name: string): string {
  const letter = escaped(name[0]);
  return `(?:(?:${separator}(?:[?.]${separator})?)?${letter}(?::|%3A)|${separator}(?:(?:mnt|cygdrive)${separator})?${letter})`;
}

/** Text as an address may write it: with `%20` for a space, in capitals or not. */
const addresses = (text: string) => [encodeURI(text), encodeURIComponent(text)].flatMap(coded => [coded, coded.replace(/%../g, part => part.toLowerCase())]);

/** Text as JSON of some programs writes it: `\\u1ea7` for a letter with an accent, in capitals or not. */
const escapes = (text: string) => ['toLowerCase', 'toUpperCase'].map(way => text.replace(/[^\x20-\x7e]/g, unit => `\\u${unit.charCodeAt(0).toString(16).padStart(4, '0')[way as 'toLowerCase']()}`));

/**
 * A name of a path in the ways programs write it: with its accents in one character or two, as in an address, with `\\ ` for a space as in a
 * shell, and as Windows shortened it, `LINHNG~1`.
 */
function written(name: string, windows: boolean): string {
  if (/^[\w.-]+$/.test(name) && !(windows && name.length > 8)) return escaped(name);
  const forms = [name.normalize('NFC'), name.normalize('NFD'), name], ways = new Set(forms.flatMap(form => [form, form.replace(/ /g, '\\ '), ...escapes(form), ...(/\p{Surrogate}/u.test(form) ? [] : addresses(form))]).map(escaped));
  if (windows) ways.add(`${escaped(name.replace(/[^\w-]/g, '').slice(0, 6))}~\\d`);
  return `(?:${[...ways].join('|')})`;
}

/**
 * Replaces each folder in a text, however programs write it, and only as a whole name: `/home/lin` is not in `/home/linh`, and
 * `/data` not in `src/data`. A path that was cut in the middle of a folder, which `…`, `...` or `[truncated]` says, loses the part that is left. The name that
 * Claude Code gives the folder of a project, `-home-linh-shop`, is one of its names. A folder at the root of the disk, such as `/app` in a
 * container, is hidden only in a path into it: by itself it reads as an address of the app, and it says nothing about the person.
 * One with `names` is hidden too where a path from another folder leads into it: `../quarry/a.ts` and `quarry/a.ts`, not `src/quarry/a.ts`.
 */
export function hideFolders(folders: readonly HiddenFolder[], windows = onWindows): (text: string) => string {
  const flags = windows ? 'gi' : 'g';
  const oneOf = (names: readonly string[]) => `(?:${names.map(name => split(name, windows).map(part => written(part, windows)).join(separator)).join('|')})`;
  const known = named(folders, windows).map(({ path, as, names: called }) => {
    const names = split(path, windows), drive = windows && /^[A-Za-z]:$/.test(names[0]), first = drive ? disk(names[0]) : separator + written(names[0], windows), rest = names.slice(1);
    const whole = [first, ...rest.map(name => written(name, windows))].join(separator);
    const plain = path.replace(/[\\/]+$/, '').replace(/[^A-Za-z0-9]/g, '-'), coded = escaped(plain);
    // The name of Claude Code, cut: only from its second part on, as `-h` alone can be an option.
    const sure = plain.length - names.slice(1).join('-').length;
    const root = !drive && names.length === 1;
    // `../../work/quarry`: from above, a path comes down through the folders that this one lies in.
    const down = names.slice(drive ? 1 : 0, -1).reduce((above, name) => `(?:${above}${written(name, windows)}${separator})?`, '');
    return {
      as,
      whole: [
        new RegExp(`${start}${whole}${root ? `(?=${separator}[\\w.])` : nameEnds}`, flags), ...(root ? [] : [new RegExp(`(?<![A-Za-z0-9])${coded}(?![A-Za-z0-9])`, flags)]),
        // Only from the first `..` of a row, so that a long row is read once.
        ...(called?.any.length ? [new RegExp(`(?<![\\w.]|\\.\\.${separator})(?:\\.\\.${separator})+${down}${oneOf(called.any)}${nameEnds}`, flags)] : []),
        ...(called?.start.length ? [new RegExp(`${pathStarts}${start}(?:\\.${separator})?${oneOf(called.start)}(?=${separator})`, flags)] : [])
      ],
      cut: root ? [] : [
        // Only from its second part on too: `/home/…` says nothing about the person, and can be an address.
        new RegExp(`${start}${first}${separator}${partOf(rest)}${cutHere}`, flags),
        new RegExp(`(?<![A-Za-z0-9])${escaped(plain.slice(0, sure + 1))}${upTo([...plain.slice(sure + 1)].map(escaped))}${cutHere}`, flags)
      ]
    };
  });
  return text => {
    let hidden = text;
    for (const { whole, as } of known) for (const pattern of whole) hidden = hidden.replace(pattern, () => as);
    if (/…|\.\.\.|[[(][Tt]runcated/.test(hidden)) for (const { cut } of known) for (const pattern of cut) hidden = hidden.replace(pattern, '');
    return hidden;
  };
}

/** A copy of `value` with `change` applied to every text in it. */
export function mapTexts<T>(value: T, change: (text: string) => string): T {
  if (typeof value === 'string') return change(value) as T;
  if (Array.isArray(value)) return value.map(item => mapTexts(item as unknown, change)) as T;
  if (value && typeof value === 'object') return Object.fromEntries(Object.entries(value).map(([key, item]) => [key, mapTexts(item as unknown, change)])) as T;
  return value;
}
