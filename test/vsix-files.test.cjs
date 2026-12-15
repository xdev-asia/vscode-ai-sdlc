// The extension package (VSIX) holds the extension, not the standalone web page: spec 3.11 puts the page in the separate package.
// The list comes from vsce itself (the `files` of package.json), so this checks what `vsce package` would pack.
const assert = require('node:assert/strict');
const { readdirSync } = require('node:fs');
const { join, relative, sep } = require('node:path');
const { test } = require('node:test');
const { listFiles, PackageManager } = require('@vscode/vsce');

const root = join(__dirname, '..');

function walk(folder) {
  return readdirSync(folder, { withFileTypes: true }).flatMap(entry => {
    const path = join(folder, entry.name);
    return entry.isDirectory() ? walk(path) : [relative(root, path).split(sep).join('/')];
  });
}

test('the VSIX does not hold dist/daemon/web/, and holds everything else of dist/ as before', { timeout: 120_000 }, async () => {
  const packed = (await listFiles({ cwd: root, packageManager: PackageManager.None })).map(path => path.split(sep).join('/'));
  assert.deepEqual(packed.filter(path => path.startsWith('dist/daemon/web/')), [], 'the web page belongs to the separate package');
  // The desktop app's pure modules (src/desktop) are built into dist/desktop for `node --test`; the app bundles them itself (D10).
  assert.deepEqual(packed.filter(path => path.startsWith('dist/desktop/') || path.startsWith('desktop/')), [], 'the desktop app belongs to its own installer');
  const built = walk(join(root, 'dist'));
  assert.ok(built.some(path => path.startsWith('dist/daemon/web/')), 'the page is built (npm run build)');
  assert.ok(built.some(path => path.startsWith('dist/desktop/')), 'the desktop modules are built (npm run build)');
  const expected = built.filter(path => !path.startsWith('dist/daemon/web/') && !path.startsWith('dist/desktop/')).sort();
  assert.ok(expected.includes('dist/extension.js') && expected.includes('dist/daemon/main.js'));
  assert.deepEqual(packed.filter(path => path.startsWith('dist/')).sort(), expected, 'every other file of dist/ is still packed');
  // Nothing outside the files list came in with the change.
  const top = new Set(packed.map(path => path.split('/')[0]));
  for (const name of top) assert.ok(['dist', 'media', 'CHANGELOG.md', 'LICENSE', 'package.json', 'README.md'].includes(name), name);
  assert.ok(top.has('media') && top.has('CHANGELOG.md') && top.has('LICENSE'));
});
