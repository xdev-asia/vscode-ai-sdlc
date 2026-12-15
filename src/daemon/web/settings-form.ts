import type { SettingView } from '../settings';

/**
 * The Settings page's form logic (spec part 3.7): which field a schema type gets, how the text of a field becomes the value to
 * store, what a setting may be set where. Pure, so it is tested without a page. The daemon checks every value again against
 * the schema (`DaemonSettings.check`); this only keeps a wrong value from being sent and says why.
 */

export type FieldKind = 'boolean' | 'enum' | 'integer' | 'number' | 'string' | 'json';

type Schema = Pick<SettingView, 'type' | 'enum'>;

export function fieldKind(view: Schema): FieldKind {
  if (Array.isArray(view.enum) && view.enum.length) return 'enum';
  const types = [view.type ?? []].flat().filter(type => type !== 'null');
  if (types.length !== 1) return 'json';
  switch (types[0]) {
    case 'boolean': return 'boolean';
    case 'integer': return 'integer';
    case 'number': return 'number';
    case 'string': return 'string';
    default: return 'json';
  }
}

export type ParsedSetting = { ok: true; value: unknown } | { ok: false; error: string };

/** The text of an enum option: its value as written (`"x"` shows as x). */
export function optionText(value: unknown): string {
  return typeof value === 'string' ? value : JSON.stringify(value);
}

function rangeText(view: Pick<SettingView, 'minimum' | 'maximum'>, whole: boolean): string {
  const { minimum, maximum } = view;
  const noun = whole ? 'a whole number' : 'a number';
  if (minimum !== undefined && maximum !== undefined) return `Enter ${noun} from ${minimum} to ${maximum}.`;
  if (minimum !== undefined) return `Enter ${noun} of ${minimum} or more.`;
  if (maximum !== undefined) return `Enter ${noun} of ${maximum} or less.`;
  return `Enter ${noun}.`;
}

/**
 * The value a field's input stands for. `input` is the text of a text, number, select or JSON field, or the state of a switch.
 * Empty text for a text setting is the empty string; clearing a setting (back to its default) is a separate action, not an
 * empty field.
 */
export function parseSettingInput(view: Pick<SettingView, 'type' | 'enum' | 'minimum' | 'maximum'>, input: string | boolean): ParsedSetting {
  const kind = fieldKind(view);
  if (kind === 'boolean') return typeof input === 'boolean' ? { ok: true, value: input } : { ok: false, error: 'Choose on or off.' };
  if (typeof input !== 'string') return { ok: false, error: 'Enter a value.' };
  switch (kind) {
    case 'enum': {
      const match = (view.enum ?? []).find(value => optionText(value) === input);
      return match === undefined ? { ok: false, error: 'Choose one of the listed values.' } : { ok: true, value: match };
    }
    case 'integer':
    case 'number': {
      const text = input.trim();
      const whole = kind === 'integer';
      if (!text) return { ok: false, error: rangeText(view, whole) };
      const value = Number(text);
      if (!Number.isFinite(value) || (whole && !Number.isInteger(value))) return { ok: false, error: rangeText(view, whole) };
      if ((view.minimum !== undefined && value < view.minimum) || (view.maximum !== undefined && value > view.maximum)) return { ok: false, error: rangeText(view, whole) };
      return { ok: true, value };
    }
    case 'string':
      return { ok: true, value: input };
    default: {
      if (!input.trim()) return { ok: false, error: 'Enter JSON, such as [] or {}.' };
      let value: unknown;
      try { value = JSON.parse(input); } catch { return { ok: false, error: 'This is not valid JSON.' }; }
      const types = [view.type ?? []].flat();
      const shape = Array.isArray(value) ? 'array' : value === null ? 'null' : typeof value === 'object' ? 'object' : typeof value;
      if (types.length && !types.includes(shape) && !(shape === 'number' && types.includes('integer') && Number.isInteger(value))) {
        return { ok: false, error: `Enter ${types.join(' or ')} as JSON.` };
      }
      return { ok: true, value };
    }
  }
}

/** The text a field starts with for a stored value (empty when none is set). */
export function inputText(view: Schema, value: unknown): string {
  if (value === undefined || value === null) return '';
  const kind = fieldKind(view);
  if (kind === 'enum') return optionText(value);
  if (kind === 'string') return typeof value === 'string' ? value : JSON.stringify(value);
  if (kind === 'integer' || kind === 'number') return String(value);
  return JSON.stringify(value, null, 2) ?? '';
}

/** One line for a value in a list or a confirmation. */
export function displayValue(value: unknown): string {
  if (value === undefined) return 'not set';
  if (typeof value === 'string') return value === '' ? '(empty)' : value.length > 80 ? `${value.slice(0, 80)}…` : value;
  const text = JSON.stringify(value);
  return text.length > 80 ? `${text.slice(0, 80)}…` : text;
}

export function sameValue(a: unknown, b: unknown): boolean {
  return JSON.stringify(a) === JSON.stringify(b);
}

export type SettingLevelName = 'user' | 'workspace';

/**
 * Where a setting may be written: a `machine` or `application` setting only at the user level, as VS Code reads it (part 3.7);
 * a project-only setting (`xdevAi.memory.folder`) only at the workspace level.
 */
export function levelAllowed(view: Pick<SettingView, 'scope' | 'projectOnly'>, level: SettingLevelName): boolean {
  if (level === 'user') return !view.projectOnly;
  return view.scope !== 'machine' && view.scope !== 'application';
}

/**
 * The value in force at a level: the level's own, else (workspace only) the user's, else the default. A project-only setting
 * never takes the user's value: it is ignored.
 */
export function effectiveValue(view: Pick<SettingView, 'user' | 'workspace' | 'default' | 'projectOnly'>, level: SettingLevelName): unknown {
  if (level === 'workspace' && view.workspace !== undefined) return view.workspace;
  return view.user !== undefined && !view.projectOnly ? view.user : view.default;
}

/** What the page says beside a project-only setting at the user level: it is set in a project, and a user value is ignored. */
export function projectOnlyText(view: Pick<SettingView, 'user' | 'default'>): string {
  const ignored = view.user !== undefined && !sameValue(view.user, view.default) ? ` The user value ${displayValue(view.user)} is ignored.` : '';
  return `Set at the workspace level of a project.${ignored}`;
}

/** `package.json` writes Markdown in `markdownDescription`; the page shows it as plain text. */
export function plainDescription(text: string | undefined): string {
  if (!text) return '';
  return text
    .replace(/\[([^\]]+)\]\([^)]*\)/g, '$1')
    .replace(/`([^`]*)`/g, '$1')
    .replace(/\*\*([^*]+)\*\*/g, '$1')
    .replace(/\\n/g, ' ')
    .replace(/\s+/g, ' ')
    .trim();
}

export interface SettingGroup {
  id: string;
  label: string;
  settings: SettingView[];
}

const groupNames: Record<string, string> = { mcp: 'MCP', web: 'Web', squad: 'Squad', observe: 'Observe', knowledge: 'Knowledge', quotaCapture: 'Quota capture' };

/** `xdevAi.squad.agents` is in group `squad`; a key of two parts is in `general`. */
export function groupOf(key: string): string {
  const parts = key.split('.');
  return parts.length > 2 ? parts[1] : 'general';
}

function groupLabel(id: string): string {
  if (groupNames[id]) return groupNames[id];
  const spaced = id.replace(/([a-z0-9])([A-Z])/g, '$1 $2').toLowerCase();
  return spaced.charAt(0).toUpperCase() + spaced.slice(1);
}

/** The settings whose key or description holds `query` (without case), in groups, `general` first, then by name. */
export function settingGroups(views: readonly SettingView[], query = ''): SettingGroup[] {
  const needle = query.trim().toLowerCase();
  const groups = new Map<string, SettingView[]>();
  for (const view of views) {
    if (needle && !view.key.toLowerCase().includes(needle) && !plainDescription(view.description).toLowerCase().includes(needle)) continue;
    const id = groupOf(view.key);
    groups.set(id, [...(groups.get(id) ?? []), view]);
  }
  return [...groups.entries()]
    .map(([id, settings]) => ({ id, label: groupLabel(id), settings: settings.sort((a, b) => a.key.localeCompare(b.key)) }))
    .sort((a, b) => (a.id === 'general' ? -1 : b.id === 'general' ? 1 : a.label.localeCompare(b.label)));
}
