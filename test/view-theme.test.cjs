// The reused views are written with the theme variables of VS Code; in the daemon's page they come from src/daemon/web/view-theme.css.
const assert = require('node:assert/strict');
const { readdirSync, readFileSync } = require('node:fs');
const { join } = require('node:path');
const { test } = require('node:test');

const root = join(__dirname, '..');
const read = (...names) => readFileSync(join(root, ...names), 'utf8');
/** Fonts are the same in both themes. */
const shared = ['--vscode-font-family', '--vscode-font-size', '--vscode-editor-font-family'];

test('every theme variable of the views is defined, dark and light', () => {
  const sources = [...readdirSync(join(root, 'media')).filter(name => /\.(css|js)$/.test(name)).map(name => read('media', name)), read('src', 'squad-html.ts'), read('src', 'kanban.ts')];
  const used = new Set(sources.flatMap(text => text.match(/--vscode-[A-Za-z0-9-]+/g) ?? []));
  assert.ok(used.size > 30, 'the sources were read');
  const sheet = read('src', 'daemon', 'web', 'view-theme.css');
  const block = selector => new Set(sheet.slice(sheet.indexOf(`${selector} {`)).split('}')[0].match(/--vscode-[A-Za-z0-9-]+(?=:)/g));
  const dark = block(':root'), light = block(':root[data-theme="light"]');
  assert.deepEqual([...used].filter(name => !dark.has(name)), [], 'missing in dark');
  assert.deepEqual([...dark].filter(name => !light.has(name) && !shared.includes(name)), [], 'missing in light');
  assert.deepEqual([...light].filter(name => !dark.has(name)), []);
});
