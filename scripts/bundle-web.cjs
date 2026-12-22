const { build } = require('esbuild');
const { copyFile, mkdir, readFile, rm, writeFile } = require('node:fs/promises');
const { join } = require('node:path');

// The daemon's page (src/daemon/web/main.tsx): React, @xdev-asia/ui and xterm.js bundled into dist/daemon/web/app.js and app.css,
// which the daemon serves under /web/ (src/daemon/web-shell.ts). Like bundle-mcp.cjs it writes the licenses of what it bundled.

const outdir = 'dist/daemon/web';

async function licenseOf(directory) {
  for (const name of ['LICENSE', 'LICENSE.md', 'LICENSE.txt', 'license']) {
    try { return (await readFile(join(directory, name), 'utf8')).trim(); } catch { /* try the next name */ }
  }
  const { license } = JSON.parse(await readFile(join(directory, 'package.json'), 'utf8'));
  return `License: ${license ?? 'see the package'}`;
}

async function main() {
  await mkdir(outdir, { recursive: true });
  // The build is the only writer of these files: tsc writes the page's plain modules (paste.js, ...) beside them.
  for (const name of ['app.js', 'app.css', 'app.js.LICENSE.txt']) await rm(join(outdir, name), { force: true });
  const { metafile } = await build({
    entryPoints: { app: 'src/daemon/web/main.tsx' }, outdir, bundle: true, platform: 'browser', format: 'iife', target: ['es2022'],
    jsx: 'automatic', minify: true, metafile: true, legalComments: 'none', logLevel: 'warning',
    define: { 'process.env.NODE_ENV': '"production"' }
  });
  // The theme of the view frames is a sheet of its own: they load it, not the page (src/daemon/view-bridge.ts).
  await copyFile('src/daemon/web/view-theme.css', join(outdir, 'view-theme.css'));
  const dependencies = new Set();
  for (const output of Object.values(metafile.outputs)) {
    for (const input of Object.keys(output.inputs)) {
      const pkg = /^(.*node_modules\/(?:@[^/]+\/)?[^/]+)\//.exec(input.replace(/\\/g, '/'));
      if (pkg) dependencies.add(pkg[1]);
    }
  }
  const notices = await Promise.all([...dependencies].sort().map(async directory => `${directory.split('node_modules/').at(-1)}\n\n${await licenseOf(directory)}`));
  await writeFile(join(outdir, 'app.js.LICENSE.txt'), notices.join('\n\n---\n\n') + '\n');
}

main().catch(error => {
  console.error(error);
  process.exitCode = 1;
});
