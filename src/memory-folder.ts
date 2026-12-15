/**
 * The project memory folder setting `xdevAi.memory.folder` (spec 2026-12-15, part 1, D1 and D2): which value counts, and
 * what a value may be. Free of the VS Code API; the file system is passed in, so tests can stand in for it.
 * The second half of the file is the file layer of Squad memory (part 2, "(A) Squad memory as files"): the note file name and
 * format, what may reach a file, and `FolderBackend`, which reads and writes `<memory folder>/squad`. `SquadMemory` (squad-memory.ts)
 * uses it as its store when the setting resolves to a usable folder.
 */

import { createHash, randomBytes, randomUUID } from 'node:crypto';
import {
  closeSync, lstatSync, mkdirSync, openSync, readdirSync, readFileSync, realpathSync, renameSync, unlinkSync, writeSync
} from 'node:fs';
import { dirname, isAbsolute, join, relative } from 'node:path';
import { roles as knownRoles } from './squad';
import type { MemoryNote } from './squad-memory';

export const memoryFolderKey = 'xdevAi.memory.folder';
/** The longest value, in characters. */
export const memoryFolderMaxLength = 200;
/** The folder Squad → Project suggests. */
export const memoryFolderPlaceholder = 'docs/memory';
/** Why a write of the setting to the user level is refused (D1): it would be ignored there. */
export const memoryFolderUserLevelRefusal = `${memoryFolderKey} is a project setting: a value in the user settings is ignored, so it is not written there. Set it at the workspace level of the project.`;
/** The refusal of a value that is not text (a number or a list in a settings file). */
const notText = 'the value must be text, a path such as docs/memory';

// Windows also reserves COM and LPT with a superscript 1, 2 or 3, and the console names CONIN$ and CONOUT$.
const reservedNames = /^(?:con|prn|aux|nul|com[1-9¹²³]|lpt[1-9¹²³]|conin\$|conout\$)(?:\..*)?$/i;

/**
 * Why a value cannot be the memory folder, judged from its text alone; undefined when it can. The same rules check the
 * value typed in Squad → Project and the value found in a settings file. `windows` adds what Windows refuses in a name
 * (device names, a trailing dot or space, `<>:"|?*`); it is the platform of this process unless given.
 */
export function memoryFolderProblem(value: string, windows = process.platform === 'win32'): string | undefined {
  if (value.length > memoryFolderMaxLength) return `at most ${memoryFolderMaxLength} characters`;
  if (/[\u0000-\u001f\u007f]/.test(value)) return 'no control character (a NUL for example)';
  if (value.includes('\\')) return 'write the path with "/", not "\\"';
  if (value.startsWith('/')) return 'a path inside the project folder, not one that starts with "/"';
  if (/^[A-Za-z]:/.test(value)) return 'a path inside the project folder, not one that starts with a drive letter';
  const segments = value.split('/');
  for (const segment of segments) {
    if (!segment) return 'no empty folder name (a "/" at the end or "//")';
    if (segment.startsWith('.')) return `no folder name that starts with "." (${segment.length > 20 ? `${segment.slice(0, 20)}…` : segment}): this covers ".", "..", ".git", ".vscode", ".claude" and every other dot-folder`;
    if (!windows) continue;
    if (reservedNames.test(segment)) return `"${segment}" is a reserved device name on Windows`;
    if (/[. ]$/.test(segment)) return `"${segment}" ends with a dot or a space, which Windows does not allow`;
    if (/[<>:"|?*]/.test(segment)) return `"${segment}" has a character Windows does not allow in a name`;
  }
  return undefined;
}

/** What the resolver needs of a file system. */
export interface MemoryFolderFs {
  /** `lstat` of a path (a link is not followed); undefined when it does not exist. */
  lstat(path: string): { isSymbolicLink(): boolean; isDirectory(): boolean } | undefined;
  /** The real path of an existing path. */
  realpath(path: string): string;
}

export const nodeMemoryFolderFs: MemoryFolderFs = {
  lstat(path) {
    try {
      return lstatSync(path);
    } catch (error) {
      const code = (error as NodeJS.ErrnoException).code;
      if (code === 'ENOENT' || code === 'ENOTDIR') return undefined;
      throw error;
    }
  },
  realpath: path => realpathSync.native(path)
};

export type MemoryFolderResolution =
  /** No folder: the setting is empty, or ignored (`reason` says why when it is set but ignored). */
  | { status: 'off'; reason?: string }
  /** The value is set and cannot be used; `reason` says why. */
  | { status: 'refused'; reason: string }
  /** `folder` is the absolute path, `relative` the value with `/`. */
  | { status: 'ok'; folder: string; relative: string };

export interface ResolveOptions {
  /** False in an untrusted workspace: the setting is ignored. True unless given. */
  trusted?: boolean;
  /** Apply the Windows name rules. The platform of this process unless given. */
  windows?: boolean;
}

/**
 * The memory folder for a setting value and the workspace folder it was read for (D2): off when empty or when the workspace
 * is not trusted; refused with a reason when the value breaks a rule of `memoryFolderProblem`, when an existing part of the
 * path is a symbolic link, a junction or a file, or when its real location is outside the workspace folder.
 * Nothing is created. A check followed by an open can be raced by another process; this guards against a committed
 * mistake, not against a local attacker.
 */
export function resolveMemoryFolder(setting: unknown, workspaceFolder: string, fs: MemoryFolderFs = nodeMemoryFolderFs, options: ResolveOptions = {}): MemoryFolderResolution {
  if (options.trusted === false) return { status: 'off', reason: 'the workspace is not trusted' };
  if (setting === undefined || setting === null) return { status: 'off' };
  if (typeof setting !== 'string') return { status: 'refused', reason: notText };
  const value = setting.trim();
  if (!value) return { status: 'off' };
  const problem = memoryFolderProblem(value, options.windows);
  if (problem) return { status: 'refused', reason: problem };
  const segments = value.split('/');
  try {
    let current = workspaceFolder, existing = workspaceFolder;
    for (const segment of segments) {
      current = join(current, segment);
      const found = fs.lstat(current);
      if (!found) break;
      if (found.isSymbolicLink()) return { status: 'refused', reason: `"${segment}" is a symbolic link or a junction` };
      if (!found.isDirectory()) return { status: 'refused', reason: `"${segment}" is a file, not a folder` };
      existing = current;
    }
    const inside = relative(fs.realpath(workspaceFolder), fs.realpath(existing));
    if (inside.startsWith('..') || isAbsolute(inside)) return { status: 'refused', reason: 'its real location is outside the workspace folder' };
    // The dot rule holds for the real path too: on Windows a short name such as GIT~1 can be .git.
    const dotted = inside.split(/[\\/]/).find(segment => segment.startsWith('.'));
    if (dotted) return { status: 'refused', reason: `its real location is in a folder whose name starts with "." (${dotted.length > 20 ? `${dotted.slice(0, 20)}…` : dotted})` };
  } catch (error) {
    return { status: 'refused', reason: `the folder cannot be checked: ${error instanceof Error ? error.message : String(error)}` };
  }
  return { status: 'ok', folder: join(workspaceFolder, ...segments), relative: segments.join('/') };
}

/** What VS Code's `inspect()` of the setting gives, at the levels that matter here. */
export interface InspectedMemoryFolder {
  globalValue?: unknown;
  workspaceValue?: unknown;
  workspaceFolderValue?: unknown;
}

export interface MemoryFolderSetting {
  /**
   * The value to resolve with `resolveMemoryFolder`: the folder level, else the workspace level, as the settings file holds it
   * (a number or a list too, which the resolver refuses as not text); '' when none counts.
   */
  value: unknown;
  /** What the project's settings hold, used or not: for the field of Squad → Project, which never shows a user-level value. */
  shown: string;
  /** Where a value that counts comes from, or where one that does not count was found. */
  scope: 'project' | 'user' | 'default';
  /** Why a value that is set is not used. */
  ignored?: 'user setting' | 'workspace not trusted';
}

/**
 * Which value of the setting counts (D1): the workspace folder's, else the workspace's. A user-level value is never used,
 * because VS Code cannot forbid one; a project's value in an untrusted workspace is not used either.
 */
export function readMemoryFolderSetting(inspected: InspectedMemoryFolder | undefined, trusted: boolean): MemoryFolderSetting {
  const project = inspected?.workspaceFolderValue ?? inspected?.workspaceValue;
  if (project !== undefined) {
    const shown = typeof project === 'string' ? project : '';
    if (!trusted) return { value: '', shown, scope: 'project', ignored: 'workspace not trusted' };
    return { value: project, shown, scope: 'project' };
  }
  if (inspected?.globalValue !== undefined && inspected.globalValue !== '') return { value: '', shown: '', scope: 'user', ignored: 'user setting' };
  return { value: '', shown: '', scope: 'default' };
}

/**
 * Where Squad → Project saves the setting, so a save lands where the field reads it from: the workspace folder's own settings
 * when its value is there in a multi-root workspace (where it wins over the `.code-workspace` value), else the workspace.
 */
export function memoryFolderSaveLevel(inspected: InspectedMemoryFolder | undefined, multiRoot: boolean): 'workspaceFolder' | 'workspace' {
  return multiRoot && inspected?.workspaceFolderValue !== undefined ? 'workspaceFolder' : 'workspace';
}

/** The field of Squad → Project for the setting: the project's value, and the label beside it. */
export interface MemoryFolderField {
  value: string;
  /** `project`, `default`, `ignored` (a user-level value, an untrusted workspace) or `refused` (a project value that breaks a rule). */
  scope: 'project' | 'default' | 'ignored' | 'refused';
  /** The label instead of the scope's name: "ignored (user setting)", "refused: <reason>". */
  scopeLabel?: string;
}

/**
 * The field for what `readMemoryFolderSetting` decided. A saved value that cannot be used (a bad path, a link on the path, not
 * text) shows as "refused: <reason>", with the same rules as the form and `resolveMemoryFolder`; without a workspace folder on
 * disk only the text is checked.
 */
export function memoryFolderField(setting: MemoryFolderSetting, workspaceFolder: string | undefined, fs: MemoryFolderFs = nodeMemoryFolderFs, windows?: boolean): MemoryFolderField {
  if (setting.ignored) return { value: setting.shown, scope: 'ignored', scopeLabel: setting.ignored === 'user setting' ? 'ignored (user setting)' : 'ignored: workspace not trusted' };
  if (setting.scope !== 'project') return { value: setting.shown, scope: 'default' };
  const reason = memoryFolderValueProblem(setting.value, windows)
    ?? (workspaceFolder ? refusalOf(resolveMemoryFolder(setting.value, workspaceFolder, fs, { windows })) : undefined);
  return reason ? { value: setting.shown, scope: 'refused', scopeLabel: `refused: ${reason}` } : { value: setting.shown, scope: 'project' };
}

const refusalOf = (resolution: MemoryFolderResolution) => (resolution.status === 'refused' ? resolution.reason : undefined);

/**
 * `memoryFolderProblem` for a value as a settings file or a client gives it: text is trimmed and checked (empty is off, not a
 * problem); anything else but `undefined` or `null` is refused as not text.
 */
export function memoryFolderValueProblem(value: unknown, windows?: boolean): string | undefined {
  if (value === undefined || value === null) return undefined;
  if (typeof value !== 'string') return notText;
  const text = value.trim();
  return text ? memoryFolderProblem(text, windows) : undefined;
}

// ---------------------------------------------------------------------------------------------------------------------
// The file layer of Squad memory: one Markdown file per note in `<memory folder>/squad`.
// ---------------------------------------------------------------------------------------------------------------------

/** A note as a file holds it: the `MemoryNote`, the id it came with when that was regenerated, and the keys this version does not know. */
export interface StoredNote extends MemoryNote {
  /** The id a note came with when it was not UUID-shaped and was given a new one (only if it matched `^[A-Za-z0-9-]{1,64}$`). */
  from?: string;
  /** Front matter keys this code does not know, kept as they were read (a JSON value each). */
  extra?: Record<string, unknown>;
}

/** What a writer may offer for a note: anything; `noteForFile` decides what reaches a file. */
export interface NoteInput {
  id?: unknown; from?: unknown; text?: unknown; source?: unknown; pinned?: unknown; time?: unknown;
  repo?: unknown; paths?: unknown; roles?: unknown; tags?: unknown; extra?: unknown;
}

/** The fields `edit` may change; a key given as `undefined` clears an optional field. */
export type NotePatch = Partial<Pick<MemoryNote, 'text' | 'source' | 'pinned' | 'time' | 'repo' | 'paths' | 'roles' | 'tags'>>;

// `memoryTextLimit` of squad-memory.ts; not imported at run time, so that file can use this one without a cycle.
const noteTextLimit = 300;
const sourceLimit = 40;
const slugLimit = 40;
const idLimit = 200;
/** A temporary file older than this belongs to no writer that is still working. */
const staleTempMs = 60_000;
const uuidShape = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;
const fromShape = /^[A-Za-z0-9-]{1,64}$/;
const keyShape = /^[A-Za-z][A-Za-z0-9_-]*$/;
/** What may not be in a value that goes on one line of the front matter. */
const controlCharacter = new RegExp('[\\u0000-\\u001f\\u007f\\u2028\\u2029]');
const combiningMarks = new RegExp('[\\u0300-\\u036f]', 'g');
const reservedSlug = /^(?:con|prn|aux|nul|com[1-9]|lpt[1-9])$/;
const knownKeys = new Set(['id', 'from', 'source', 'pinned', 'time', 'repo', 'paths', 'roles', 'tags']);
const changedByOther = 'This memory note was changed by someone else, try again.';
const noLongerThere = 'This memory note no longer exists.';

/** The temporary file of an `edit`: `<name>.md.<8 hex>.tmp`. Any other `*.tmp` is somebody's own and is left alone. */
const ownTemp = /\.md\.[0-9a-f]{8}\.tmp$/;
const fold = (text: string) => text.replace(/\s+/g, ' ').trim();
const sameText = (text: string) => fold(text).toLowerCase();

/** What makes two notes the same note: the same words (case and spacing aside) and the same repo, paths and tags. */
export function duplicateKey(note: { text: string; repo?: string; paths?: readonly string[]; tags?: readonly string[] }): string {
  return `${sameText(note.text)}\0${JSON.stringify([note.repo ?? '', note.paths ?? [], note.tags ?? []])}`;
}
const isMissing = (error: unknown) => ['ENOENT', 'ENOTDIR'].includes((error as NodeJS.ErrnoException)?.code ?? '');
const errorCode = (error: unknown) => (error as NodeJS.ErrnoException)?.code;

/** The text of a note, by the rule of `memoryText` (1 to 300 characters, whitespace folded), and no control character. */
function checkText(input: unknown): string {
  if (typeof input !== 'string') throw new Error('Enter a memory note.');
  const text = fold(input);
  if (!text || text.length > noteTextLimit) throw new Error(`A memory note has 1 to ${noteTextLimit} characters.`);
  if (controlCharacter.test(text)) throw new Error('A memory note cannot hold a control character.');
  return text;
}

/**
 * The file name of a note: the slug of the first words of its text (`[a-z0-9-]`, at most 40 characters, `note` when none is
 * left; `note-` first when the first word is a Windows device name), then `-` and the first 8 characters of the id. The id
 * counts only when UUID-shaped; any other id gives 8 hex characters of its hash, so nothing of it reaches the name.
 */
export function noteFileName(note: { id: string; text: string }): string {
  let slug = String(note.text ?? '').toLowerCase().normalize('NFKD').replace(combiningMarks, '').replace(/[^a-z0-9]+/g, '-').replace(/^-+/, '').slice(0, slugLimit).replace(/-+$/, '');
  if (!slug) slug = 'note';
  else if (reservedSlug.test(slug.split('-')[0])) slug = `note-${slug}`;
  const id = String(note.id ?? '');
  const id8 = uuidShape.test(id) ? id.slice(0, 8) : createHash('sha1').update(id).digest('hex').slice(0, 8);
  return `${slug}-${id8}.md`;
}

const lineSeparators = new RegExp('[\\u2028\\u2029]', 'g');
const json = (value: unknown) => JSON.stringify(value).replace(lineSeparators, character => '\\u' + character.charCodeAt(0).toString(16));

/** The content of a note file: front matter of `key: JSON value` lines, then the text on one line. */
export function formatNoteFile(note: StoredNote): string {
  const lines = ['---', `id: ${json(note.id)}`];
  if (note.from) lines.push(`from: ${json(note.from)}`);
  lines.push(`source: ${json(note.source)}`, `pinned: ${note.pinned ? 'true' : 'false'}`, `time: ${json(new Date(note.time).toISOString())}`);
  if (note.repo) lines.push(`repo: ${json(note.repo)}`);
  if (note.paths?.length) lines.push(`paths: ${json(note.paths)}`);
  if (note.roles?.length) lines.push(`roles: ${json(note.roles)}`);
  if (note.tags?.length) lines.push(`tags: ${json(note.tags)}`);
  for (const [key, value] of Object.entries(note.extra ?? {})) {
    if (keyShape.test(key) && !knownKeys.has(key) && value !== undefined) lines.push(`${key}: ${json(value)}`);
  }
  lines.push('---', fold(note.text));
  return `${lines.join('\n')}\n`;
}

class NoteProblem extends Error {}
const problem = (reason: string): never => { throw new NoteProblem(reason); };

export type ParsedNote = { note: StoredNote; reason?: undefined } | { note?: undefined; reason: string };

/**
 * A note from the content of a file; a `reason` (never a throw) when the file is not a note: no front matter, no id, a value
 * that is not JSON, a time that does not parse, a body over 300 characters, conflict markers. `fallbackTime` is the time of a
 * file without a `time` line (its modified time).
 */
export function parseNoteFile(content: string, fallbackTime = 0): ParsedNote {
  try {
    return { note: parseNote(content, fallbackTime) };
  } catch (error) {
    return { reason: error instanceof NoteProblem ? error.message : `it cannot be read (${error instanceof Error ? error.message : String(error)})` };
  }
}

function parseNote(content: unknown, fallbackTime: number): StoredNote {
  if (typeof content !== 'string') return problem('it has no text');
  const text = content.startsWith('﻿') ? content.slice(1) : content;
  if (/^(?:<{7}|={7}|>{7})(?: .*)?$/m.test(text)) return problem('it has merge conflict markers');
  const lines = text.split(/\r?\n/);
  if (lines[0] !== '---') return problem('it has no front matter (the file must start with "---")');
  const end = lines.indexOf('---', 1);
  if (end < 0) return problem('the front matter has no closing "---"');
  const values = new Map<string, unknown>();
  for (const [index, line] of lines.slice(1, end).entries()) {
    const found = /^([A-Za-z][A-Za-z0-9_-]*): (.*)$/.exec(line);
    // The line number, never the line: a reason must not repeat the text of a file.
    if (!found) return problem(`a front matter line is not "key: value" (line ${index + 2})`);
    const key = found[1];
    if (key === '__proto__') return problem('a front matter key is not allowed');
    if (values.has(key)) return problem(`"${key}" is repeated`);
    try {
      values.set(key, JSON.parse(found[2]));
    } catch {
      return problem(`the value of "${key}" is not JSON (a text is written in double quotes)`);
    }
  }
  const textValue = (key: string): string | undefined => {
    const value = values.get(key);
    if (value === undefined) return undefined;
    if (typeof value !== 'string') return problem(`"${key}" must be a text`);
    if (controlCharacter.test(value)) return problem(`"${key}" has a control character`);
    return value;
  };
  const listValue = (key: string): string[] | undefined => {
    const value = values.get(key);
    if (value === undefined) return undefined;
    if (!Array.isArray(value) || value.some(item => typeof item !== 'string')) return problem(`"${key}" must be a list of texts`);
    if ((value as string[]).some(item => controlCharacter.test(item))) return problem(`"${key}" has a control character`);
    return value as string[];
  };

  const id = textValue('id');
  if (!id) return problem('it has no "id"');
  if (id.length > idLimit) return problem(`the "id" is longer than ${idLimit} characters`);
  let time = fallbackTime;
  const rawTime = textValue('time');
  if (rawTime !== undefined) {
    time = Date.parse(rawTime);
    if (!Number.isFinite(time)) return problem('the "time" is not a date');
  }
  const pinned = values.get('pinned');
  if (pinned !== undefined && typeof pinned !== 'boolean') return problem('"pinned" must be true or false');
  const body = fold(lines.slice(end + 1).join('\n'));
  if (!body) return problem('it has no text after the front matter');
  if (body.length > noteTextLimit) return problem(`the text has ${body.length} characters, at most ${noteTextLimit}`);
  if (controlCharacter.test(body)) return problem('the text has a control character');

  const note: StoredNote = { id, text: body, source: textValue('source') ?? '', pinned: pinned === true, time };
  const from = textValue('from');
  if (from && fromShape.test(from)) note.from = from;
  const repo = textValue('repo');
  if (repo) note.repo = repo;
  const paths = listValue('paths'), tags = listValue('tags');
  const noteRoles = listValue('roles')?.filter(role => (knownRoles as readonly string[]).includes(role));
  if (paths?.length) note.paths = paths;
  if (noteRoles?.length) note.roles = noteRoles as MemoryNote['roles'];
  if (tags?.length) note.tags = tags;
  const extra: Record<string, unknown> = {};
  for (const [key, value] of values) if (!knownKeys.has(key)) extra[key] = value;
  if (Object.keys(extra).length) note.extra = extra;
  return note;
}

interface NoteFields {
  source: string; pinned: boolean; time: number;
  repo?: string; paths?: string[]; roles?: MemoryNote['roles']; tags?: string[];
}

/** The fields of a note that may go in a file. A field with a control character (or of the wrong kind) is dropped and named. */
function noteFields(input: NoteInput): { fields: NoteFields; dropped: string[] } {
  const dropped: string[] = [];
  const one = (name: string, value: unknown, cut?: number): string | undefined => {
    if (value === undefined || value === null || value === '') return undefined;
    if (typeof value !== 'string') { dropped.push(name); return undefined; }
    const text = cut === undefined ? value : value.slice(0, cut);
    if (controlCharacter.test(text)) { dropped.push(name); return undefined; }
    return text;
  };
  const list = (name: string, value: unknown, clean: (item: string) => string): string[] | undefined => {
    if (value === undefined || value === null) return undefined;
    if (!Array.isArray(value) || value.some(item => typeof item !== 'string' || controlCharacter.test(item))) { dropped.push(name); return undefined; }
    const items = [...new Set((value as string[]).map(clean).filter(Boolean))];
    return items.length ? items : undefined;
  };
  const time = typeof input.time === 'number' && Number.isFinite(input.time) && Math.abs(input.time) <= 8.64e15 ? Math.trunc(input.time) : Date.now();
  const fields: NoteFields = { source: one('source', input.source, sourceLimit) ?? '', pinned: input.pinned === true, time };
  const repo = one('repo', input.repo)?.trim();
  if (repo) fields.repo = repo;
  const paths = list('paths', input.paths, item => item.trim());
  if (paths) fields.paths = paths;
  const noteRoles = list('roles', input.roles, item => item)?.filter(role => (knownRoles as readonly string[]).includes(role));
  if (noteRoles?.length) fields.roles = noteRoles as MemoryNote['roles'];
  const tags = list('tags', input.tags, item => fold(item));
  if (tags) fields.tags = tags;
  return { fields, dropped };
}

function assemble(id: string, from: string | undefined, text: string, fields: NoteFields, extra: unknown): StoredNote {
  const note: StoredNote = { id, text, source: fields.source, pinned: fields.pinned, time: fields.time };
  if (from) note.from = from;
  if (fields.repo) note.repo = fields.repo;
  if (fields.paths) note.paths = fields.paths;
  if (fields.roles) note.roles = fields.roles;
  if (fields.tags) note.tags = fields.tags;
  if (extra && typeof extra === 'object' && !Array.isArray(extra)) {
    const kept: Record<string, unknown> = {};
    for (const [key, value] of Object.entries(extra)) if (keyShape.test(key) && key !== '__proto__' && !knownKeys.has(key) && value !== undefined) kept[key] = value;
    if (Object.keys(kept).length) note.extra = kept;
  }
  return note;
}

/**
 * What of an incoming note (from sync, the library, a teammate's file or a worker) may be written: an id that is not
 * UUID-shaped is replaced by a new one, the old one kept as `from` only if it matches `^[A-Za-z0-9-]{1,64}$`; `source` is cut
 * to 40; a field with a control character is dropped and named in `dropped`. Throws when the text cannot be a note's text.
 */
export function noteForFile(incoming: NoteInput): { note: StoredNote; dropped: string[] } {
  const text = checkText(incoming.text);
  const given = typeof incoming.id === 'string' ? incoming.id : '';
  const keep = uuidShape.test(given);
  const id = keep ? given : randomUUID();
  const earlier = typeof incoming.from === 'string' && fromShape.test(incoming.from) ? incoming.from : undefined;
  const from = keep ? earlier : fromShape.test(given) ? given : undefined;
  const { fields, dropped } = noteFields(incoming);
  return { note: assemble(id, from, text, fields, incoming.extra), dropped };
}

function applyPatch(current: StoredNote, patch: NotePatch): StoredNote {
  const merged: NoteInput = { ...current, ...patch };
  const text = checkText(merged.text);
  const { fields, dropped } = noteFields(merged);
  if (dropped.length) throw new Error(`The ${dropped.join(', ')} of a memory note must be text without a control character.`);
  return assemble(current.id, current.from, text, fields, current.extra);
}

/** What `FolderBackend` needs of a file system (all synchronous, as `read()` is). */
export interface StoreFs {
  mkdirSync(path: string, options: { recursive: true }): unknown;
  openSync(path: string, flags: string): number;
  writeSync(fd: number, data: string): unknown;
  closeSync(fd: number): void;
  readFileSync(path: string, encoding: 'utf8'): string;
  readdirSync(path: string): string[];
  lstatSync(path: string): { size: number; mtimeMs: number; isSymbolicLink(): boolean; isFile(): boolean };
  renameSync(from: string, to: string): void;
  unlinkSync(path: string): void;
}

export const nodeStoreFs: StoreFs = { mkdirSync, openSync, writeSync, closeSync, readFileSync, readdirSync, lstatSync, renameSync, unlinkSync };

export interface FolderBackendOptions {
  fs?: StoreFs;
  /** The wait between two tries of `edit`; real time unless given. */
  wait?: (ms: number) => Promise<void>;
  now?: () => number;
}

export interface NotRead { file: string; reason: string }
/** A file whose text another file (`of`, the note that was kept) has too. */
export interface DuplicateNote { file: string; id: string; of: string }
/** What `reload()` found: counts of note files added, changed and gone since the last one. */
export interface ReloadReport { added: number; changed: number; removed: number; notRead: NotRead[]; duplicates: DuplicateNote[] }
export interface AddResult { note: StoredNote; file: string; dropped: string[] }

interface Entry { file: string; size: number; mtimeMs: number; note?: StoredNote; reason?: string }

const byTimeThenId = (a: StoredNote, b: StoredNote) => a.time - b.time || (a.id < b.id ? -1 : a.id > b.id ? 1 : 0);

/**
 * The notes of `<memory folder>/squad` as a cache that `read()` returns at once and `reload()` refreshes. `reload()` only
 * reads; writing is `add`, `edit`, `remove` and `prune`. The same rules as the spec: `add` creates a file with `wx` and never
 * replaces one; `edit` writes a temporary file and renames it over the note only if the note's size and modified time are those
 * it read; nothing is locked, and a file that is not an xDev note is never overwritten.
 */
export class FolderBackend {
  readonly squadFolder: string;
  /** Files of the last reload that are not notes, with the reason. */
  notRead: NotRead[] = [];
  /** Files of the last reload whose text another note has; the next write removes them. */
  duplicates: DuplicateNote[] = [];
  private readonly fs: StoreFs;
  private readonly waitFor: (ms: number) => Promise<void>;
  private readonly now: () => number;
  private entries = new Map<string, Entry>();
  private byId = new Map<string, Entry>();
  private visible: StoredNote[] = [];
  private temps: string[] = [];
  private loaded = false;
  /** Why the folder could not be read at the last reload, or undefined. */
  private folderError?: string;
  private shown: Entry[] = [];

  constructor(squadFolder: string, options: FolderBackendOptions = {}) {
    this.squadFolder = join(squadFolder);
    this.fs = options.fs ?? nodeStoreFs;
    this.waitFor = options.wait ?? (ms => new Promise(resolve => setTimeout(resolve, ms)));
    this.now = options.now ?? Date.now;
  }

  /** The notes, newest first. The first call loads the folder; after that it is the cache of the last `reload()` or write. */
  read(): readonly StoredNote[] {
    if (!this.loaded) this.reload();
    return this.visible.slice();
  }

  /** Reads the files that changed (size or modified time), drops the notes whose file is gone. Writes and deletes nothing. */
  reload(): ReloadReport {
    let names: string[];
    try {
      names = this.fs.readdirSync(this.squadFolder);
    } catch (error) {
      if (!isMissing(error)) {
        // A folder that cannot be read now (EACCES, EBUSY): the notes of the last reload stay, and the error is reported.
        this.loaded = true;
        this.folderError = `the squad folder cannot be read (${errorCode(error) ?? 'error'})`;
        this.rebuild();
        return { added: 0, changed: 0, removed: 0, notRead: this.notRead.slice(), duplicates: this.duplicates.slice() };
      }
      names = [];
    }
    this.folderError = undefined;
    const previous = this.entries;
    const next = new Map<string, Entry>();
    const temps: string[] = [];
    let added = 0, changed = 0, removed = 0;
    for (const file of names.slice().sort()) {
      if (ownTemp.test(file)) { temps.push(file); continue; }
      if (!/\.md$/i.test(file)) continue;
      if (reservedNames.test(file)) {
        next.set(file, { file, size: -1, mtimeMs: -1, reason: 'its name is a reserved Windows device name, so it is not opened' });
        continue;
      }
      let stat;
      try {
        stat = this.fs.lstatSync(this.pathFor(file, false));
      } catch (error) {
        if (isMissing(error)) continue;
        // Locked or unreadable for now: the last reading of this file stays, or it is reported by its error code.
        const old = previous.get(file);
        next.set(file, old ?? { file, size: -1, mtimeMs: -1, reason: `it cannot be read (${errorCode(error) ?? 'error'})` });
        continue;
      }
      if (stat.isSymbolicLink() || !stat.isFile()) continue;
      const old = previous.get(file);
      if (old?.note && old.size === stat.size && old.mtimeMs === stat.mtimeMs) { next.set(file, old); continue; }
      const entry = this.readEntry(file, stat);
      next.set(file, entry);
      if (entry.note) { if (old?.note) changed++; else added++; }
    }
    for (const [file, old] of previous) if (old.note && !next.get(file)?.note) removed++;
    this.entries = next;
    this.temps = temps;
    this.loaded = true;
    this.rebuild();
    return { added, changed, removed, notRead: this.notRead.slice(), duplicates: this.duplicates.slice() };
  }

  /** Creates the file of a new note (`wx`: an existing name is never replaced; a new id and another try, 3 tries in all). */
  async add(incoming: NoteInput): Promise<AddResult> {
    const prepared = noteForFile(incoming);
    let note = prepared.note;
    this.housekeeping(true);
    for (let attempt = 0; attempt < 3; attempt++) {
      const file = noteFileName(note);
      const content = formatNoteFile(note);
      try {
        this.writeNew(this.pathFor(file), content);
      } catch (error) {
        if (errorCode(error) !== 'EEXIST') throw error;
        const from = note.from ?? (fromShape.test(note.id) ? note.id : undefined);
        note = assemble(randomUUID(), from, note.text, note, note.extra);
        continue;
      }
      this.track(file, content);
      return { note, file, dropped: prepared.dropped };
    }
    throw new Error('This memory note could not be saved: its file name was taken three times, try again.');
  }

  /** Changes fields of a note: the file is read, the fields applied, a temporary file written and renamed over the note. */
  async edit(id: string, patch: NotePatch): Promise<StoredNote> {
    const waits = [50, 100, 200];
    for (let attempt = 0; attempt < 3; attempt++) {
      const outcome = this.tryEdit(id, patch);
      if ('note' in outcome) return outcome.note;
      if (attempt < 2 && outcome.wait) await this.waitFor(waits[attempt]);
    }
    throw new Error(changedByOther);
  }

  /** Deletes the file of a note; a file already gone is success. False only for an id no file has. */
  async remove(id: string): Promise<boolean> {
    const entry = this.entryOf(id);
    if (!entry) return false;
    try {
      this.fs.unlinkSync(this.pathFor(entry.file, false));
    } catch (error) {
      if (!isMissing(error)) throw error;
    }
    this.entries.delete(entry.file);
    this.rebuild();
    this.housekeeping(false);
    return true;
  }

  /**
   * Keeps `limit` notes: pinned notes all, the others newest first up to what is left; deletes the files of the rest, oldest
   * first, and returns how many. Only a write path calls it; `reload()` never does.
   */
  prune(limit = 200): number {
    this.reload();
    const notes = this.read();
    const room = Math.max(0, limit - notes.filter(note => note.pinned).length);
    const keep = new Set(notes.filter(note => !note.pinned).slice(0, room).map(note => note.id));
    let removed = 0;
    for (const note of notes.slice().reverse()) {
      if (note.pinned || keep.has(note.id)) continue;
      const entry = this.byId.get(note.id);
      if (!entry) continue;
      try {
        this.fs.unlinkSync(this.pathFor(entry.file, false));
      } catch (error) {
        if (!isMissing(error)) throw error;
      }
      this.entries.delete(entry.file);
      removed++;
    }
    this.rebuild();
    return removed;
  }

  /**
   * The path of a file in the squad folder; a name that would put it anywhere else is refused. `created` names must also have
   * the shape of a name this code writes; the files of other people (read, deleted) keep whatever name they have.
   */
  private pathFor(file: string, created = true): string {
    const path = join(this.squadFolder, file);
    if (!file || /[\\/]/.test(file) || dirname(path) !== this.squadFolder) throw new Error('A memory note file belongs in the squad folder.');
    if (created && !/^[a-z0-9-]+-[0-9a-f]{8}\.md$/.test(file) && !this.entries.has(file)) throw new Error('A memory note file name is a slug, a dash and 8 hex characters.');
    return path;
  }

  private readEntry(file: string, stat: { size: number; mtimeMs: number }): Entry {
    try {
      const parsed = parseNoteFile(this.fs.readFileSync(this.pathFor(file, false), 'utf8'), stat.mtimeMs);
      // A file that is not a note is read again at every reload: it may be a half-written file, or one git is merging.
      return parsed.note ? { file, size: stat.size, mtimeMs: stat.mtimeMs, note: parsed.note } : { file, size: -1, mtimeMs: -1, reason: parsed.reason };
    } catch (error) {
      return { file, size: -1, mtimeMs: -1, reason: `it cannot be read (${errorCode(error) ?? 'error'})` };
    }
  }

  /** The visible notes, the not-read list and the duplicates, from the entries. */
  private rebuild(): void {
    const notRead: NotRead[] = [];
    const owners = new Map<string, Entry>();
    const candidates: Entry[] = [];
    for (const entry of [...this.entries.values()].sort((a, b) => (a.file < b.file ? -1 : 1))) {
      if (!entry.note) { notRead.push({ file: entry.file, reason: entry.reason ?? 'it is not a memory note' }); continue; }
      const owner = owners.get(entry.note.id);
      if (owner) { notRead.push({ file: entry.file, reason: `it has the same id as ${owner.file}` }); continue; }
      owners.set(entry.note.id, entry);
      candidates.push(entry);
    }
    // A duplicate has the same text and the same scope (repo, paths, tags) as an earlier note and is not pinned: a pinned note
    // is a person's choice and is never one, and the same words in another scope are another note. Both are kept.
    const kept = new Map<string, Entry>();
    const shown: Entry[] = [];
    const duplicates: DuplicateNote[] = [];
    for (const entry of candidates.sort((a, b) => byTimeThenId(a.note!, b.note!))) {
      const note = entry.note!;
      const key = duplicateKey(note);
      const first = kept.get(key);
      if (!first) { kept.set(key, entry); shown.push(entry); }
      else if (note.pinned) shown.push(entry);
      else duplicates.push({ file: entry.file, id: note.id, of: first.note!.id });
    }
    this.shown = shown;
    this.byId = new Map(shown.map(entry => [entry.note!.id, entry]));
    this.visible = shown.map(entry => entry.note!).sort((a, b) => byTimeThenId(b, a));
    this.notRead = this.folderError ? [{ file: '', reason: this.folderError }, ...notRead] : notRead;
    this.duplicates = duplicates;
  }

  /** The entry of a note by its id, or by the id it came with (`from`): a note whose id was regenerated is still reached by the old one. */
  private find(id: string): Entry | undefined {
    return this.byId.get(id) ?? this.shown.find(entry => entry.note!.from === id);
  }

  private entryOf(id: string): Entry | undefined {
    if (!this.loaded) this.reload();
    let entry = this.find(id);
    if (!entry) {
      this.reload();
      entry = this.find(id);
    }
    return entry;
  }

  private deletedIds: string[] = [];

  /** The ids of the duplicate files housekeeping deleted since the last call: they were removed by us, not lost. */
  takeDeleted(): string[] {
    return this.deletedIds.splice(0);
  }

  /** What a write does first: see what others wrote, delete the duplicates reload reported and the temporary files of a writer that is gone. */
  private housekeeping(create: boolean): void {
    if (create) this.fs.mkdirSync(this.squadFolder, { recursive: true });
    this.reload();
    for (const duplicate of this.duplicates) {
      const entry = this.entries.get(duplicate.file);
      if (!entry) continue;
      try {
        const path = this.pathFor(duplicate.file, false);
        const stat = this.fs.lstatSync(path);
        if (stat.size !== entry.size || stat.mtimeMs !== entry.mtimeMs) continue;
        this.fs.unlinkSync(path);
      } catch (error) {
        if (!isMissing(error)) continue;
      }
      this.entries.delete(duplicate.file);
      this.deletedIds.push(duplicate.id);
    }
    for (const file of this.temps) {
      try {
        const path = this.pathFor(file, false);
        if (this.now() - this.fs.lstatSync(path).mtimeMs > staleTempMs) this.fs.unlinkSync(path);
      } catch {
        // Gone, or not ours to delete: the next write tries again.
      }
    }
    this.rebuild();
  }

  /** Creates `path` with `wx`, writes the whole content in that one handle and closes it. */
  private writeNew(path: string, content: string): void {
    const handle = this.fs.openSync(path, 'wx');
    try {
      this.fs.writeSync(handle, content);
    } catch (error) {
      this.fs.closeSync(handle);
      try { this.fs.unlinkSync(path); } catch { /* nothing more to do */ }
      throw error;
    }
    this.fs.closeSync(handle);
  }

  private track(file: string, content: string): void {
    try {
      const stat = this.fs.lstatSync(this.pathFor(file));
      const parsed = parseNoteFile(content, stat.mtimeMs);
      if (parsed.note) this.entries.set(file, { file, size: stat.size, mtimeMs: stat.mtimeMs, note: parsed.note });
    } catch {
      // The next reload reads it.
    }
    this.rebuild();
  }

  /** One try of `edit`: a note, or `retry` (with `wait` when the rename was refused for a moment). Throws for anything final. */
  private tryEdit(id: string, patch: NotePatch): { note: StoredNote } | { retry: true; wait: boolean } {
    const entry = this.entryOf(id);
    if (!entry) throw new Error(noLongerThere);
    const path = this.pathFor(entry.file, false);
    let before;
    try {
      before = this.fs.lstatSync(path);
    } catch (error) {
      if (!isMissing(error)) throw error;
      this.reload();
      throw new Error(noLongerThere);
    }
    const content = this.fs.readFileSync(path, 'utf8');
    const parsed = parseNoteFile(content, before.mtimeMs);
    if (!parsed.note) throw new Error(`This file is not a memory note (${parsed.reason}), so it was not changed.`);
    if (parsed.note.id !== entry.note!.id) throw new Error(noLongerThere);
    const next = applyPatch(parsed.note, patch);
    const written = formatNoteFile(next);
    if (written === content) return { note: next };

    const temp = `${path}.${randomBytes(4).toString('hex')}.tmp`;
    this.writeNew(temp, written);
    const dropTemp = () => { try { this.fs.unlinkSync(temp); } catch { /* the next write removes it */ } };
    try {
      const now = this.fs.lstatSync(path);
      if (now.size !== before.size || now.mtimeMs !== before.mtimeMs) { dropTemp(); return { retry: true, wait: false }; }
    } catch (error) {
      dropTemp();
      if (isMissing(error)) return { retry: true, wait: false };
      throw error;
    }
    try {
      this.fs.renameSync(temp, path);
    } catch (error) {
      dropTemp();
      if (['EPERM', 'EBUSY'].includes(errorCode(error) ?? '')) return { retry: true, wait: true };
      throw error;
    }
    this.track(entry.file, written);
    return { note: next };
  }
}
