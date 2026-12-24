import { statSync, watch, type FSWatcher } from 'node:fs';
import { dirname } from 'node:path';

/** What tells one folder from another that took its name; undefined when there is no folder at the path. */
function folderId(path: string): string | undefined {
  try {
    const found = statSync(path, { bigint: true });
    return found.isDirectory() ? `${found.dev}:${found.ino}` : undefined;
  } catch {
    return undefined;
  }
}

/**
 * Watches the files directly in `folder` with node:fs, for the hosts without a watcher of their own. `changed` gets the name of the
 * file, or nothing when the folder itself came, went or was replaced, as `git pull` and a change of branch do. A folder that is not
 * there yet is waited for through the nearest folder above it. Watching is a convenience: a folder that cannot be watched is left alone.
 */
export function watchFolder(folder: string, changed: (name?: string) => void): { dispose(): void } {
  let watcher: FSWatcher | undefined;
  let above: FSWatcher | undefined;
  let at: string | undefined;
  let id: string | undefined;
  let disposed = false;
  const close = () => {
    watcher?.close();
    above?.close();
    watcher = above = undefined;
  };
  /** The folder to watch now: `folder`, or the nearest one above it that exists. */
  const nearest = () => {
    let path = folder;
    while (folderId(path) === undefined && dirname(path) !== path) path = dirname(path);
    return path;
  };
  const attach = () => {
    // What appears between the look and the watch gives no event, so look again until both name the same folder.
    for (let tries = 0; tries < 10 && !disposed; tries++) {
      const path = nearest();
      const found = folderId(path);
      if (watcher && path === at && found === id) return;
      close();
      at = path;
      id = found;
      const replaced = () => { if (folderId(path) !== found) seen(undefined); };
      try {
        watcher = watch(path, { persistent: false }, (_event, name) => seen(name ?? undefined));
        // A folder removed while it is watched is an error on Windows: go on from the one above it, never from the same one again.
        watcher.on('error', () => { close(); replaced(); });
        // One that is renamed tells its own watcher nothing there; the folder above it does.
        if (path === folder && dirname(path) !== path) {
          above = watch(dirname(path), { persistent: false }, replaced);
          above.on('error', () => { /* The folder's own watcher goes on. */ });
        }
      } catch {
        return;
      }
    }
  };
  const seen = (name: string | undefined) => {
    if (disposed) return;
    const before = at === folder ? id : undefined;
    attach();
    const now = at === folder ? id : undefined;
    if (before !== now) changed();
    else if (at === folder) changed(name);
  };
  attach();
  return { dispose() { disposed = true; close(); } };
}
