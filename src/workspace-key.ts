import { isAbsolute, parse } from 'node:path';
import { URI } from 'vscode-uri';
import { workspaceKey } from './squad-state';

/**
 * The workspace identity for a folder or a .code-workspace file, as the daemon computes it: the same string
 * `workspaceIdentity` in squad-settings.ts gets from VS Code (`Uri.toString()`), so both hosts hash to the same key.
 * The path is taken as VS Code takes it: it must be absolute, keeps the platform's separators, loses a trailing
 * separator, and is never resolved through symlinks or junctions. This file must not import `vscode`.
 */
export function daemonWorkspaceIdentity(pathOrWorkspaceFile: string): string {
  if (!isAbsolute(pathOrWorkspaceFile)) throw new Error(`A workspace path must be absolute: ${pathOrWorkspaceFile}`);
  let path = pathOrWorkspaceFile;
  const root = parse(path).root;
  while (path.length > root.length && /[\\/]$/.test(path)) path = path.slice(0, -1);
  return URI.file(path).toString();
}

/** The key of the Squad state of a folder or a .code-workspace file, the same one the extension computes. */
export function daemonWorkspaceKey(pathOrWorkspaceFile: string): string {
  return workspaceKey(daemonWorkspaceIdentity(pathOrWorkspaceFile));
}
