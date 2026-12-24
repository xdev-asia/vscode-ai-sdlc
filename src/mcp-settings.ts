/** Which xDev AI settings an MCP client may change, to what value, and where a change is written. */

import { memoryFolderKey, memoryFolderValueProblem } from './memory-folder';

export interface SettingSchema {
  type?: string | string[];
  enum?: unknown[];
  minimum?: number;
  maximum?: number;
  /** Where VS Code reads the setting from, such as "application". */
  scope?: string;
}

/**
 * Where a change of a setting is written: the workspace when a folder is open, else the user's settings. A setting of
 * application scope, such as xdevAi.gitBashHolder, is read from the user's settings only, and VS Code refuses to
 * write it to a workspace.
 */
export function settingTarget(schema: SettingSchema | undefined, folderOpen: boolean, key?: string): 'user' | 'workspace' {
  // A project's memory folder is never written to the user's settings, where it would be ignored (spec 2026-12-15, D1).
  if (key === memoryFolderKey) return 'workspace';
  return folderOpen && schema?.scope !== 'application' ? 'workspace' : 'user';
}

/**
 * Settings an MCP client may read but never change: what clients may do, which programs xDev AI starts, and what
 * is sent to the operations web, which kinds of approval one approve-all yes covers, and whether approvals need a person at all. Changing them would let a client raise its own access, run a program of its
 * choice, or send the project's data somewhere and take instructions from there.
 */
export function lockedSetting(key: string): boolean {
  return /^xdevAi\.(mcp|observe|knowledge)\./.test(key) || /(Executable|Cli|editorCommand)$/.test(key) || key === 'xdevAi.squad.codegraphIndex' || key === 'xdevAi.squad.approveAllKinds' || key === 'xdevAi.squad.autoApprove';
}

/**
 * Checks a setting change from a client and returns the value to store; undefined puts the default back. `allowLocked` is for the
 * user's own import (the daemon's `import-settings`), which asks the user about each locked key itself.
 */
export function checkSettingValue(schemas: Record<string, SettingSchema>, key: string, value: unknown, allowLocked = false): unknown {
  const schema = Object.hasOwn(schemas, key) ? schemas[key] : undefined;
  if (!schema) throw new Error('Unknown setting. Call xdev_settings_get.');
  if (!allowLocked && lockedSetting(key)) throw new Error('This setting decides what MCP clients may do, which program runs, or what leaves this machine. Only the user changes it, in VS Code.');
  if (value === null || value === undefined) return undefined;
  const kind = Array.isArray(value) ? 'array' : typeof value;
  const allowed = [schema.type ?? []].flat();
  const fits = allowed.includes(kind) || (kind === 'number' && allowed.includes('integer') && Number.isInteger(value));
  if (allowed.length && !fits) throw new Error(`This setting takes ${allowed.join(' or ')}.`);
  if (schema.enum && !schema.enum.includes(value)) throw new Error(`Use one of: ${schema.enum.join(', ')}.`);
  if (typeof value === 'number' && ((schema.minimum !== undefined && value < schema.minimum) || (schema.maximum !== undefined && value > schema.maximum))) {
    throw new Error(`Use a number from ${schema.minimum ?? '−∞'} to ${schema.maximum ?? '∞'}.`);
  }
  if (JSON.stringify(value).length > 20_000) throw new Error('The value is too long.');
  if (key === memoryFolderKey) {
    // The rules of the Squad → Project field (spec 2026-12-15, D2), so a client cannot save a value the form refuses.
    const problem = memoryFolderValueProblem(value);
    if (problem) throw new Error(`Memory folder: ${problem}.`);
    return (value as string).trim();
  }
  return value;
}
