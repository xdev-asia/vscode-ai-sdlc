/**
 * Loads the terminal library for the pty host (docs/specs/2026-12-12-standalone-web-design.md, part 3.11): `@lydell/node-pty`, which
 * ships prebuilt binaries for win32, darwin and linux on x64 and arm64, then `node-pty` (what the extension's tests use; not a
 * dependency of the package, so the fallback helps only a source checkout). Both are `external` to the package bundle
 * (scripts/pack-web.cjs), so the `require` calls below run in the installed package.
 */

type NodePty = typeof import('node-pty');

/** In the order they are tried. */
export const ptyLibraries = ['@lydell/node-pty', 'node-pty'] as const;

export type PtyLibrary = typeof ptyLibraries[number];

const issuesUrl = 'https://github.com/xdev-asia/vscode-ai-sdlc/issues';

const hiddenMark = Symbol.for('xdev.windowsHideFork');

/**
 * On Windows node-pty kills a pty by forking its console list agent with `child_process.fork` and no `windowsHide`. The pty host
 * runs detached, without a console, so each fork would open a visible console window (a Windows Terminal tab). This wraps `fork`
 * on the given module so it adds `windowsHide: true` unless the caller set `windowsHide`. Done once; other platforms are left alone.
 */
export function hideForkWindows(childProcess: { fork: (...args: any[]) => any }, platform: string = process.platform): void {
  if (platform !== 'win32') return;
  const original = childProcess.fork as ((...args: any[]) => any) & { [hiddenMark]?: boolean };
  if (original[hiddenMark]) return;
  const wrapper = function (this: unknown, modulePath: unknown, ...rest: any[]): any {
    // fork(m, args?, options?): args may be an array or null/undefined; options is then the 3rd argument.
    const hasArgs = Array.isArray(rest[0]) || rest[0] === null || (rest[0] === undefined && rest.length > 1);
    const args = hasArgs ? [rest[0]] : [];
    const options = rest[hasArgs ? 1 : 0];
    const given = options && typeof options === 'object' ? options : {};
    return original.call(this, modulePath, ...args, { ...given, windowsHide: given.windowsHide ?? true });
  } as typeof original;
  wrapper[hiddenMark] = true;
  childProcess.fork = wrapper;
}

/**
 * Literal names, so a bundler sees both and leaves them external. `XDEV_TEST_PTY_MODULES=none` is for tests only: it makes every
 * library fail to load, so a test can start the pty host as on a platform without one.
 */
function requireLibrary(name: string): unknown {
  if (process.env.XDEV_TEST_PTY_MODULES === 'none') throw new Error(`not loaded: XDEV_TEST_PTY_MODULES=none (tests only)`);
  /* eslint-disable @typescript-eslint/no-require-imports */
  hideForkWindows(require('node:child_process'), process.platform);
  return name === '@lydell/node-pty' ? require('@lydell/node-pty') : require('node-pty');
  /* eslint-enable @typescript-eslint/no-require-imports */
}

function firstLine(error: unknown): string {
  return String((error as Error)?.message ?? error).split(/\r?\n/)[0];
}

/** The first of `ptyLibraries` that loads, with its name; throws one Error that names the platform when none does. `load` and `target` are for tests. */
export function findNodePty(
  load: (name: string) => unknown = requireLibrary,
  target: { platform?: string; arch?: string } = {}
): { name: PtyLibrary; pty: NodePty } {
  const reasons: string[] = [];
  for (const name of ptyLibraries) {
    try {
      return { name, pty: load(name) as NodePty };
    } catch (error) {
      reasons.push(`${name}: ${firstLine(error)}`);
    }
  }
  throw new Error(
    `Terminals need a pty library, and none loads on ${target.platform ?? process.platform}-${target.arch ?? process.arch}. ` +
    `Prebuilt binaries cover win32, darwin and linux on x64 and arm64. ` +
    `Install without --omit=optional, or report this with the text below at ${issuesUrl}.\n${reasons.join('\n')}`
  );
}

/** The first of `ptyLibraries` that loads (see `findNodePty`). */
export function loadNodePty(
  load: (name: string) => unknown = requireLibrary,
  target: { platform?: string; arch?: string } = {}
): NodePty {
  return findNodePty(load, target).pty;
}
