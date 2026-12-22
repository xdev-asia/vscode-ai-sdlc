/**
 * Takes the folders of this computer out of what is sent to the operations web: a title, a question or an error can name one, and with it
 * the person's user name or the folder of an AI account (docs/specs/2026-12-23-team-store-plan.md, choice 19).
 */
import { realpathSync } from 'node:fs';

/** A folder and what the web reads in its place. */
export interface HiddenFolder { path: string; as: string }

const windows = process.platform === 'win32';
const parts = (path: string) => path.split(windows ? /[\\/]+/ : /\/+/).filter(Boolean);
const escaped = (text: string) => text.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');

/** Each folder under every name it has: a link in its path makes git and the tools name another one. Longest first, so a folder inside another is itself. */
function named(folders: readonly HiddenFolder[]): HiddenFolder[] {
  const all = new Map<string, HiddenFolder>();
  for (const { path, as } of folders) {
    let real = path;
    try { real = realpathSync.native(path); } catch { /* gone: the name it had is hidden */ }
    // The root of a disk is in every path, and hiding it would hide nothing.
    for (const name of [path, real]) if (parts(name).length > (windows ? 1 : 0) && !all.has(name)) all.set(name, { path: name, as });
  }
  return [...all.values()].sort((a, b) => b.path.length - a.path.length);
}

/**
 * Replaces each folder in a text. A folder is found with either separator on Windows, also doubled as JSON writes it, and only as a
 * whole name: `/home/lin` is not in `/home/linh`, and `/data` not in `src/data`. A text that was cut in the middle of a folder, which its
 * last character says, loses the part that is left.
 */
export function hideFolders(folders: readonly HiddenFolder[]): (text: string) => string {
  const known = named(folders).map(({ path, as }) => {
    const separator = windows ? '[\\\\/]+' : '/+', names = parts(path).map(escaped).join(separator);
    return { path, as, whole: new RegExp(`(?<![\\w.~-])${windows ? '' : separator}${names}(?![\\w-]|\\.\\w)`, windows ? 'gi' : 'g') };
  });
  return text => {
    let hidden = text;
    for (const { whole, as } of known) hidden = hidden.replace(whole, () => as);
    if (!hidden.endsWith('…')) return hidden;
    for (const { path } of known) {
      const start = hidden.lastIndexOf(windows ? path.slice(0, 3) : `/${parts(path)[0].slice(0, 1)}`);
      const left = start < 0 ? '' : hidden.slice(start, -1);
      if (left && path.startsWith(left) && !/[\w.~-]/.test(hidden[start - 1] ?? ' ')) return `${hidden.slice(0, start)}…`;
    }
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
