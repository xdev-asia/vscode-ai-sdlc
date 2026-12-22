const assert = require('node:assert/strict');
const { readdirSync, readFileSync } = require('node:fs');
const { join } = require('node:path');
const { test } = require('node:test');

// Files of src/ that may import 'vscode' (type-only imports included), each with the phase of
// docs/specs/2026-12-12-standalone-web-design.md that removes it. A file not on this list must not
// import 'vscode'. Remove a file from the list when its phase lands. Add one only for the VS Code view of a larger file that leaves
// the list in the same change (phase 2 plan, question 3).
const allowed = new Map([
  // Stay for good: the VS Code entry and adapters, and what the daemon does not port (part 2.2).
  ['extension.ts', 'stays: the VS Code entry'],
  ['host-vscode.ts', 'stays: the VS Code adapter of the ports in host.ts'],
  ['mcp-vscode.ts', 'stays: the VS Code UI of MCP (phase 2 plan, part 4.4)'],
  ['squad-view.ts', 'stays: the VS Code view of Squad (webview, board panel, commands)'],
  ['command-agreement-command.ts', 'stays: the two VS Code commands of command-agreement-ask.ts'],
  ['knowledge-command.ts', 'stays: the VS Code commands of knowledge-manage.ts'],
  ['observe-command.ts', 'stays: the VS Code commands of observe-link.ts'],
  ['chat-model-provider.ts', 'not ported'],
  ['squad-tools.ts', 'not ported'],
  ['xdev-participant.ts', 'not ported'],
  // Phase 0a, later steps: ports and splits.
  ['ai-terminal.ts', '0a: the tree view, status bar, commands, profile providers, input boxes, dialogs, withProgress, and openExternal stay; launch options are in terminal-launch.ts, the rest goes over the ports'],
  ['usage-status.ts', '0a: the status bar, commands, and window focus stay; settings, state, trust, terminals, and notify go over the ports'],
  // Phase 3: the rest.
  ['notion-command.ts', 'phase 3'],
  ['overview-command.ts', 'phase 3'],
  ['panel.ts', 'phase 3'],
  ['remote-review-command.ts', 'phase 3'],
  ['spec-kit-command.ts', 'phase 3'],
  ['stale-window.ts', 'phase 3'],
]);

const pattern = /(?:from|import)\s+['"]vscode['"]|import\(\s*['"]vscode['"]\s*\)|require\(\s*['"]vscode['"]\s*\)/;

function sources(dir) {
  return readdirSync(dir, { withFileTypes: true }).flatMap(entry =>
    entry.isDirectory() ? sources(join(dir, entry.name)).map(file => join(entry.name, file)) : /\.(ts|tsx|cts|mts)$/.test(entry.name) ? [entry.name] : []);
}

test('only files on the written list import vscode', () => {
  const src = join(__dirname, '..', 'src');
  const importing = sources(src).filter(file => pattern.test(readFileSync(join(src, file), 'utf8'))).map(file => file.replace(/\\/g, '/'));
  const unlisted = importing.filter(file => !allowed.has(file));
  assert.deepEqual(unlisted, [], `these files import 'vscode' and are not on the allowlist: ${unlisted.join(', ')}`);
});

test('every file on the list still imports vscode', () => {
  const src = join(__dirname, '..', 'src');
  const stale = [...allowed.keys()].filter(file => { try { return !pattern.test(readFileSync(join(src, file), 'utf8')); } catch { return true; } });
  assert.deepEqual(stale, [], `remove these from the allowlist: ${stale.join(', ')}`);
});

test('the pattern catches each way to import vscode', () => {
  for (const line of ["import * as vscode from 'vscode';", "import 'vscode';", "import type { Memento } from 'vscode';", "const v = await import('vscode');", "const v = require('vscode');", 'typeof import("vscode")']) {
    assert.ok(pattern.test(line), line);
  }
  assert.ok(!pattern.test("{ from: 'vscode', auto: true }"));
});

// Spec check 0a.3: every compiled module whose source is not on the list loads with require('vscode') made to throw. This catches
// only what loads at start; a require inside a function is caught by the source check above.
test('every module of dist/ that is not on the list loads without vscode', () => {
  const Module = require('node:module');
  const dist = join(__dirname, '..', 'dist');
  const compiled = (dir) => readdirSync(dir, { withFileTypes: true }).flatMap(entry =>
    entry.isDirectory() ? compiled(join(dir, entry.name)).map(file => join(entry.name, file)) : entry.name.endsWith('.js') ? [entry.name] : []);
  // daemon/web/app.js is the page's browser bundle (scripts/bundle-web.cjs): it needs `document`, so Node cannot load it, and it
  // holds no node or vscode code (its modules in src/daemon/web/ are checked above and load here as plain modules).
  const modules = compiled(dist).map(file => file.replace(/\\/g, '/')).filter(file => file !== 'daemon/web/app.js' && !allowed.has(file.replace(/\.js$/, '.ts')));
  assert.ok(modules.length > 50, `expected many modules, found ${modules.length}`);
  const original = Module._load;
  Module._load = function (request, ...rest) {
    if (request === 'vscode') throw new Error("require('vscode') while loading a module that is not on the allowlist");
    return original.call(this, request, ...rest);
  };
  const failures = [];
  try {
    for (const file of modules) {
      // A fresh load per module, so a module that an earlier one loaded is checked too.
      for (const key of Object.keys(require.cache)) if (key.startsWith(dist)) delete require.cache[key];
      try { require(join(dist, file)); } catch (error) { failures.push(`${file}: ${error.message}`); }
    }
  } finally {
    Module._load = original;
    for (const key of Object.keys(require.cache)) if (key.startsWith(dist)) delete require.cache[key];
  }
  assert.deepEqual(failures, []);
});
