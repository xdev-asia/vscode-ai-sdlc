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
import { mkdirSync, readFileSync, renameSync, rmSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { applyEdits, modify, parse, type ParseError } from 'jsonc-parser';
import { checkSettingValue, lockedSetting, type SettingSchema } from '../mcp-settings';

export const userSettingsFile = 'settings.json';

export interface SettingInfo {
  scope: string;
  default?: unknown;
  /** The schema of package.json: type, enum, minimum, maximum. */
  schema: SettingSchema;
}

/** The scope and default of every setting in `contributes.configuration` of package.json (an object or a list of objects). */
export function readScopes(packageJson = join(__dirname, '..', '..', 'package.json')): Map<string, SettingInfo> {
  const scopes = new Map<string, SettingInfo>();
  try {
    const configuration = (JSON.parse(readFileSync(packageJson, 'utf8')) as { contributes?: { configuration?: unknown } }).contributes?.configuration;
    for (const section of Array.isArray(configuration) ? configuration : [configuration]) {
      const properties = (section as { properties?: Record<string, SettingSchema & { default?: unknown }> } | undefined)?.properties ?? {};
      for (const [key, schema] of Object.entries(properties)) {
        scopes.set(key, { scope: typeof schema.scope === 'string' ? schema.scope : 'window', schema, ...(schema.default === undefined ? {} : { default: schema.default }) });
      }
    }
  } catch { /* no package.json beside the daemon: every key is user level only */ }
  return scopes;
}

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

function readText(file: string): string | undefined {
  try { return readFileSync(file, 'utf8'); } catch { return undefined; }
}

export interface DaemonSettingsOptions {
  dataFolder: string;
  /** package.json with the settings' scopes; the one beside the daemon by default. */
  packageJson?: string;
}

export class DaemonSettings {
  private readonly scopes: Map<string, SettingInfo>;
  private readonly file: string;

  constructor(options: DaemonSettingsOptions) {
    this.file = join(options.dataFolder, userSettingsFile);
    this.scopes = readScopes(options.packageJson);
  }

  /** The workspace value if the setting may have one, else the user value, else the default; `undefined` when none is set. */
  get<T = unknown>(key: string, project?: string): T | undefined {
    const { workspace, user, default: fallback } = this.inspect(key, project);
    return (workspace !== undefined ? workspace : user !== undefined ? user : fallback) as T | undefined;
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

  /** Writes a user value, keeping the comments and the other keys of the file; `undefined` removes the key. */
  async set(key: string, value: unknown): Promise<void> {
    if (!validSettingKey(key)) throw new Error('Only xdevAi.* settings can be written.');
    const text = readText(this.file) ?? '';
    if (text.trim() && !parseLevel(text).valid) throw new Error(`${this.file} is not valid JSON with comments; fix it before a setting is written.`);
    const edits = modify(text.trim() ? text : '{}', [key], value, { formattingOptions: { insertSpaces: true, tabSize: 2, eol: '\n' } });
    const next = applyEdits(text.trim() ? text : '{}', edits);
    mkdirSync(dirname(this.file), { recursive: true });
    const temporary = `${this.file}.${process.pid}.tmp`;
    try {
      writeFileSync(temporary, next.endsWith('\n') ? next : `${next}\n`);
      renameSync(temporary, this.file);
    } catch (error) {
      rmSync(temporary, { force: true });
      throw error;
    }
  }

  private userLevel(): { value: Level } {
    return parseLevel(readText(this.file) ?? '');
  }

  private workspaceLevel(project: string): Level {
    if (/\.code-workspace$/i.test(project)) {
      const settings = parseLevel(readText(project) ?? '').value.settings;
      return settings && typeof settings === 'object' && !Array.isArray(settings) ? settings as Level : {};
    }
    return parseLevel(readText(join(project, '.vscode', 'settings.json')) ?? '').value;
  }
}

export interface ImportResult {
  /** Keys written to the daemon's settings. */
  copied: string[];
  /** Locked keys that `confirm` did not accept (or that could not be asked about). */
  declined: string[];
  /** Keys whose value does not fit the setting's schema in package.json, or that it does not list; not copied. */
  invalid: string[];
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
  const result: ImportResult = { copied: [], declined: [], invalid: [] };
  for (const key of Object.keys(value)) {
    if (!validSettingKey(key)) continue;
    // A value that does not fit the schema (or a key package.json does not list) is skipped before anyone is asked about it.
    let checked: unknown;
    try { checked = target.check(key, value[key]); } catch { result.invalid.push(key); continue; }
    if (lockedSetting(key) && !(await confirm(key, value[key]))) { result.declined.push(key); continue; }
    await target.set(key, checked);
    result.copied.push(key);
  }
  return result;
}
