/**
 * The daemon's settings (docs/specs/2026-12-12-standalone-web-design.md, part 3.7), read and written as JSON with comments
 * (`jsonc-parser`) so a write keeps what the person typed:
 * - user level: `settings.json` in the data folder;
 * - workspace level: `.vscode/settings.json` of a project folder, or the `settings` of a `.code-workspace` file.
 * A setting whose scope in package.json is `machine` or `application` is read from the user level only, as VS Code does, so a
 * committed `.vscode/settings.json` cannot set `xdevAi.claudeExecutable`. A key package.json does not list is treated like a
 * `machine` one.
 * VS Code's own user `settings.json` is not read; `importSettings` copies its `xdevAi.*` keys once.
 */
import { chmodSync, lstatSync, mkdirSync, readFileSync, renameSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { applyEdits, modify, parse, type ParseError } from 'jsonc-parser';
import { makeDataFolder } from './paths';
import { checkSettingValue, lockedSetting, type SettingSchema } from '../mcp-settings';
import { memoryFolderKey, memoryFolderUserLevelRefusal } from '../memory-folder';
import { emitter } from '../host-event';

export const userSettingsFile = 'settings.json';

export interface SettingInfo {
  scope: string;
  default?: unknown;
  /** The schema of package.json: type, enum, minimum, maximum, description. */
  schema: SettingSchema & { description?: string; markdownDescription?: string };
}

/** A refusal with the HTTP status the API answers with. */
export class SettingsError extends Error {
  constructor(readonly status: number, message: string) { super(message); }
}

export type SettingLevel = 'user' | 'workspace';

/** A setting as the page sees it: its schema, and its value at each level (absent when that level does not set it). */
export interface SettingView {
  key: string;
  scope: string;
  type?: string | string[];
  enum?: unknown[];
  minimum?: number;
  maximum?: number;
  default?: unknown;
  /** The `description` of package.json, or its `markdownDescription` (Markdown source). */
  description?: string;
  /** Read from the project only (`xdevAi.memory.folder`): the user level is not written, and a value there is ignored. */
  projectOnly?: boolean;
  /** Names a program to run, MCP, observe, or knowledge: the page should say what changing it means. */
  locked: boolean;
  user?: unknown;
  workspace?: unknown;
}

/** The scope and default of every setting in `contributes.configuration` of package.json (an object or a list of objects). */
export function readScopes(packageJson = join(__dirname, '..', '..', 'package.json')): Map<string, SettingInfo> {
  const scopes = new Map<string, SettingInfo>();
  try {
    const configuration = (JSON.parse(readFileSync(packageJson, 'utf8')) as { contributes?: { configuration?: unknown } }).contributes?.configuration;
    for (const section of Array.isArray(configuration) ? configuration : [configuration]) {
      const properties = (section as { properties?: Record<string, SettingSchema & { default?: unknown; description?: string; markdownDescription?: string }> } | undefined)?.properties ?? {};
      for (const [key, schema] of Object.entries(properties)) {
        scopes.set(key, { scope: typeof schema.scope === 'string' ? schema.scope : 'window', schema, ...(schema.default === undefined ? {} : { default: schema.default }) });
      }
    }
  } catch { /* no package.json beside the daemon: every key is user level only */ }
  return scopes;
}

/** The setting that fixes the port of the terminal streams (docs/specs/2026-12-22-standalone-server-design.md, part 2). */
export const terminalPortKey = 'xdevAi.web.terminalPort';

/** The setting that names the program `Open folder` starts, with the folder as its last argument. */
export const editorCommandKey = 'xdevAi.web.editorCommand';

/** Settings of the daemon alone. They are not in package.json, so VS Code does not list settings that mean nothing there. */
const daemonSettings: [string, SettingInfo][] = [
  [terminalPortKey, {
    scope: 'machine', default: 0,
    schema: {
      type: 'integer', minimum: 0, maximum: 65_535,
      description: 'The port of the terminal streams on 127.0.0.1. 0 takes a free one at each start of the terminal host. Set it to reach this daemon through an SSH tunnel. Used after `xdev-ai stop --terminals` and `xdev-ai start`.'
    }
  }],
  [editorCommandKey, {
    scope: 'machine', default: '',
    schema: {
      type: 'string',
      description: 'The program that opens the folder of a run on this computer, such as `code` or `cursor`: a name on the PATH or an absolute path, without arguments. The folder is its only argument. Empty: folders are not opened.'
    }
  }]
];

const keyPattern = /^xdevAi\.[A-Za-z0-9_-]+(\.[A-Za-z0-9_-]+)*$/;

export function validSettingKey(key: unknown): key is string {
  return typeof key === 'string' && key.length <= 200 && keyPattern.test(key);
}

type Level = Record<string, unknown>;

function parseLevel(text: string): { value: Level; valid: boolean; object: boolean } {
  const errors: ParseError[] = [];
  const value = parse(text, errors, { allowTrailingComma: true, disallowComments: false }) as unknown;
  if (errors.length) return { value: {}, valid: false, object: false };
  const object = !!value && typeof value === 'object' && !Array.isArray(value);
  return { value: object ? value as Level : {}, valid: true, object };
}

/** Refuses a path that is a symbolic link or a junction (`lstat` reports both); a path that does not exist is fine. */
function refuseLink(path: string): void {
  let link = false;
  try { link = lstatSync(path).isSymbolicLink(); } catch { /* it does not exist yet */ }
  if (link) throw new SettingsError(400, `${path} is a link (symlink or junction); settings are not written through a link.`);
}

/** The permission bits of an existing file, or undefined when it does not exist. */
function fileMode(file: string): number | undefined {
  try { return statSync(file).mode & 0o777; } catch { return undefined; }
}

function readText(file: string): string | undefined {
  try { return readFileSync(file, 'utf8'); } catch { return undefined; }
}

export interface DaemonSettingsOptions {
  dataFolder: string;
  /** package.json with the settings' scopes; the one beside the daemon by default. */
  packageJson?: string;
}

/** An object over another one, as VS Code joins the levels of a setting: a key of the upper level wins, and the others stay. */
function joined(under: unknown, over: unknown): unknown {
  if (over === undefined) return under;
  if (!isObject(under) || !isObject(over)) return over;
  const result: Record<string, unknown> = { ...under };
  for (const [key, value] of Object.entries(over)) result[key] = Object.hasOwn(under, key) ? joined(under[key], value) : value;
  return result;
}

const isObject = (value: unknown): value is Record<string, unknown> => !!value && typeof value === 'object' && !Array.isArray(value);

export interface DaemonSettingChange {
  key: string;
  level: SettingLevel;
  /** The project whose workspace level changed: a folder, or a `.code-workspace` file. */
  project?: string;
}

export class DaemonSettings {
  private readonly changes = emitter<DaemonSettingChange>();
  /** A setting written through this object. A file edited by hand is read at the next `get`, without an event. */
  readonly onDidChange = this.changes.event;
  private readonly scopes: Map<string, SettingInfo>;
  private readonly file: string;

  constructor(options: DaemonSettingsOptions) {
    this.file = join(options.dataFolder, userSettingsFile);
    this.scopes = new Map([...readScopes(options.packageJson), ...daemonSettings]);
  }

  /**
   * The workspace value if the setting may have one, else the user value, else the default; `undefined` when none is set. The levels of
   * an object are joined key by key, as VS Code does.
   */
  get<T = unknown>(key: string, project?: string): T | undefined {
    const { workspace, user, default: fallback } = this.inspect(key, project);
    return joined(joined(fallback, user), workspace) as T | undefined;
  }

  /**
   * `xdevAi.memory.folder` of a project, as its workspace level holds it, for `resolveMemoryFolder`; '' when not set. A value that
   * is not text is returned as it is, so the resolver refuses it with "must be text" instead of treating it as off. A value in
   * the user's `settings.json` is ignored (spec 2026-12-15, D1), because the project decides. Whether the project is trusted is
   * the caller's to check.
   */
  memoryFolder(project?: string): unknown {
    const { workspace } = this.inspect(memoryFolderKey, project);
    return workspace === undefined ? '' : workspace;
  }

  /** `xdevAi.web.terminalPort`; 0 (a free port) for a value in a settings file edited by hand that is no port. */
  terminalPort(): number {
    const value = this.get(terminalPortKey);
    return typeof value === 'number' && Number.isInteger(value) && value > 0 && value <= 65_535 ? value : 0;
  }

  /** Why `terminalPort` is not what the settings file seems to say, for `xdev-ai status`; undefined when it is. */
  terminalPortProblem(): string | undefined {
    const text = readText(this.file) ?? '';
    if (!text.trim()) return undefined;
    const { value, valid } = parseLevel(text);
    if (!valid) return `${this.file} is not valid JSON with comments; settings in it may be ignored.`;
    const port = value[terminalPortKey];
    if (port === undefined || port === this.terminalPort()) return undefined;
    return `${terminalPortKey} is ${JSON.stringify(port)}, not a whole number from 0 to 65535, so the terminals take a free port.`;
  }

  /** Each level's own value. `project` is a folder, or a `.code-workspace` file. */
  inspect(key: string, project?: string): { default?: unknown; user?: unknown; workspace?: unknown } {
    const info = this.scopes.get(key);
    const user = this.userLevel().value[key];
    const workspace = project && info && info.scope !== 'machine' && info.scope !== 'application' ? this.workspaceLevel(project)[key] : undefined;
    return { default: info?.default, user, workspace };
  }

  /**
   * The value to store for `key`, checked against its schema in package.json (type, enum, range); throws when it does not fit or the
   * key is unknown. `undefined` means the default again. A locked key is checked too; asking the user about it is the caller's part.
   */
  check(key: string, value: unknown): unknown {
    const info = this.scopes.get(key);
    return checkSettingValue(info ? { [key]: info.schema } : {}, key, value, true);
  }

  /**
   * Every `xdevAi.*` setting of package.json with its schema and its value at the user level and, for `project` (a folder or a
   * `.code-workspace` file), at the workspace level. A `machine` or `application` setting has no workspace value.
   */
  list(project?: string): SettingView[] {
    const user = this.userLevel().value;
    const workspace = project ? this.workspaceLevel(project) : {};
    const views: SettingView[] = [];
    for (const [key, info] of this.scopes) {
      if (!validSettingKey(key)) continue;
      const { type, enum: values, minimum, maximum } = info.schema;
      // package.json gives the text as `description`, or as `markdownDescription` (Markdown source, as the settings editor shows it).
      const description = info.schema.description ?? info.schema.markdownDescription;
      views.push({
        key, scope: info.scope,
        ...(type === undefined ? {} : { type }), ...(values === undefined ? {} : { enum: values }),
        ...(minimum === undefined ? {} : { minimum }), ...(maximum === undefined ? {} : { maximum }),
        ...(info.default === undefined ? {} : { default: info.default }), ...(description === undefined ? {} : { description }),
        locked: lockedSetting(key),
        ...(key === memoryFolderKey ? { projectOnly: true } : {}),
        ...(user[key] === undefined ? {} : { user: user[key] }),
        ...(this.workspaceAllowed(key) && workspace[key] !== undefined ? { workspace: workspace[key] } : {}),
      });
    }
    return views;
  }

  /**
   * One change from the page: `{ key, value, level: 'user' | 'workspace' }`, `project` already checked by the caller (an existing
   * folder or `.code-workspace` file; the workspace level needs it). The value is checked as `check` does (a locked key too: the
   * page is the user); `null` puts the default back. Returns the setting as `list` gives it.
   */
  async apply(body: Record<string, unknown>, project?: string): Promise<{ setting: SettingView }> {
    const { key, level } = body;
    if (!validSettingKey(key) || !this.scopes.has(key)) throw new SettingsError(400, 'key must be an xdevAi.* setting that the daemon knows.');
    if (level !== 'user' && level !== 'workspace') throw new SettingsError(400, 'level must be user or workspace.');
    if (!('value' in body)) throw new SettingsError(400, 'value is required; null puts the default back.');
    if (level === 'user' && key === memoryFolderKey && body.value !== null) throw new SettingsError(400, memoryFolderUserLevelRefusal);
    if (level === 'workspace') {
      if (!project) throw new SettingsError(400, 'The workspace level needs a project.');
      if (!this.workspaceAllowed(key)) throw new SettingsError(400, `${key} is read from the user level only (scope ${this.scopes.get(key)!.scope}).`);
    }
    let value: unknown;
    try { value = this.check(key, body.value); } catch (error) { throw new SettingsError(400, error instanceof Error ? error.message : String(error)); }
    await this.set(key, value, level, project);
    return { setting: this.list(project).find(setting => setting.key === key)! };
  }

  /**
   * Writes a value at the user level, or at the workspace level of `project`, keeping the comments and the other keys of the
   * file; `undefined` removes the key. A `machine` or `application` setting has no workspace level. `xdevAi.memory.folder` has no
   * user level: a value is refused there, and only removing one (`undefined`) is done.
   */
  async set(key: string, value: unknown, level: SettingLevel = 'user', project?: string): Promise<void> {
    if (!validSettingKey(key)) throw new SettingsError(400, 'Only xdevAi.* settings can be written.');
    if (level === 'user' && key === memoryFolderKey && value !== undefined) throw new SettingsError(400, memoryFolderUserLevelRefusal);
    if (level === 'user') this.write(this.file, [key], value);
    else {
      if (!project) throw new SettingsError(400, 'The workspace level needs a project.');
      if (!this.workspaceAllowed(key)) throw new SettingsError(400, `${key} is read from the user level only.`);
      if (isWorkspaceFile(project)) this.write(project, ['settings', key], value, true);
      else this.write(join(project, '.vscode', 'settings.json'), [key], value, true);
    }
    this.changes.fire({ key, level, ...(level === 'workspace' ? { project } : {}) });
  }

  /** The schemas of the settings of package.json, for the settings tools of MCP. The daemon's own settings are the person's alone. */
  schemas(): Record<string, SettingSchema> {
    const own = new Set(daemonSettings.map(([key]) => key));
    return Object.fromEntries([...this.scopes].filter(([key]) => !own.has(key)).map(([key, { schema }]) => [key, schema]));
  }

  /** Whether the setting may be set in a workspace: package.json lists it and its scope is not `machine` or `application`. */
  private workspaceAllowed(key: string): boolean {
    const info = this.scopes.get(key);
    return !!info && info.scope !== 'machine' && info.scope !== 'application';
  }

  private write(file: string, path: string[], value: unknown, workspace = false): void {
    const text = readText(file) ?? '';
    const parsed = text.trim() ? parseLevel(text) : undefined;
    if (parsed && !parsed.valid) throw new SettingsError(409, `${file} is not valid JSON with comments; fix it before a setting is written.`);
    if (path[0] === 'settings' && parsed) {
      const settings = parsed.value.settings;
      if (settings !== undefined && (!settings || typeof settings !== 'object' || Array.isArray(settings))) throw new SettingsError(409, `The settings of ${file} are not an object.`);
    }
    // A project is a folder someone else may have committed: a link there could point a write at any file of this user.
    if (workspace) for (const path of file.endsWith('settings.json') ? [dirname(file), file] : [file]) refuseLink(path);
    // A workspace file that does not exist has nothing to remove, and removing must not make one.
    if (workspace && value === undefined && !parsed) return;
    const edits = modify(text.trim() ? text : '{}', path, value, { formattingOptions: { insertSpaces: true, tabSize: 2, eol: '\n' } });
    const next = applyEdits(text.trim() ? text : '{}', edits);
    if (file === this.file) makeDataFolder(dirname(file)); else mkdirSync(dirname(file), { recursive: true });
    const temporary = `${file}.${process.pid}.tmp`;
    try {
      writeFileSync(temporary, next.endsWith('\n') ? next : `${next}\n`);
      // The rewrite keeps the mode of the file it replaces (Windows has no mode bits to keep).
      const mode = process.platform === 'win32' ? undefined : fileMode(file);
      if (mode !== undefined) chmodSync(temporary, mode);
      renameSync(temporary, file);
    } catch (error) {
      rmSync(temporary, { force: true });
      throw error;
    }
  }

  /** The files read so far by the `together` that runs now. */
  private held?: Map<string, ReturnType<typeof parseLevel>>;

  /** Runs `read`, which does not wait for anything, with each settings file read once: every value and level of it is of one text. */
  together<T>(read: () => T): T {
    if (this.held) return read();
    this.held = new Map();
    try {
      return read();
    } finally {
      this.held = undefined;
    }
  }

  private level(file: string): ReturnType<typeof parseLevel> {
    const level = this.held?.get(file) ?? parseLevel(readText(file) ?? '');
    this.held?.set(file, level);
    return level;
  }

  /** Whether each folder of a `.code-workspace` file has its own value of the setting. */
  perFolder(key: string): boolean {
    return this.scopes.get(key)?.scope === 'resource';
  }

  private userLevel(): { value: Level } {
    return this.level(this.file);
  }

  private workspaceLevel(project: string): Level {
    if (isWorkspaceFile(project)) {
      const settings = this.level(project).value.settings;
      return settings && typeof settings === 'object' && !Array.isArray(settings) ? settings as Level : {};
    }
    return this.level(join(project, '.vscode', 'settings.json')).value;
  }
}

const isWorkspaceFile = (project: string) => /\.code-workspace$/i.test(project);

export interface ImportResult {
  /** Keys written to the daemon's settings. */
  copied: string[];
  /** Locked keys that `confirm` did not accept (or that could not be asked about). */
  declined: string[];
  /** Keys whose value does not fit the setting's schema in package.json, or that it does not list; not copied. */
  invalid: string[];
  /** Keys that are never written at the user level (`xdevAi.memory.folder`), with the reason; not copied. */
  refused: { key: string; reason: string }[];
}

/**
 * Copies the `xdevAi.*` keys of a VS Code user `settings.json` into the daemon's, once. A key that `lockedSetting` names (a
 * program to run, MCP, observe, knowledge) is copied only when `confirm` answers yes; keys outside `xdevAi.` are never read.
 */
export async function importSettings(
  file: string, target: DaemonSettings, confirm: (key: string, value: unknown) => boolean | Promise<boolean>
): Promise<ImportResult> {
  let text: string;
  try { text = readFileSync(file, 'utf8'); } catch (error) { throw new Error(`Could not read ${file}: ${(error as Error).message}`); }
  const { value, object } = parseLevel(text);
  if (!object) throw new Error(`${file} is not a VS Code settings file (a JSON object).`);
  const result: ImportResult = { copied: [], declined: [], invalid: [], refused: [] };
  for (const key of Object.keys(value)) {
    if (!validSettingKey(key)) continue;
    // The import writes the user level, where a project setting would be ignored (spec 2026-12-15, D1).
    if (key === memoryFolderKey) { result.refused.push({ key, reason: memoryFolderUserLevelRefusal }); continue; }
    // A value that does not fit the schema (or a key package.json does not list) is skipped before anyone is asked about it.
    let checked: unknown;
    try { checked = target.check(key, value[key]); } catch { result.invalid.push(key); continue; }
    if (lockedSetting(key) && !(await confirm(key, value[key]))) { result.declined.push(key); continue; }
    await target.set(key, checked);
    result.copied.push(key);
  }
  return result;
}
