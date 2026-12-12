const assert = require('node:assert/strict');
const { readdirSync, readFileSync } = require('node:fs');
const { join } = require('node:path');
const { test } = require('node:test');

// Files of src/ that may import 'vscode' (type-only imports included), each with the phase of
// docs/specs/2026-12-12-standalone-web-design.md that removes it. A file not on this list must not
// import 'vscode'. Remove a file from the list when its phase lands; never add one.
const allowed = new Map([
  // Stay for good: the VS Code entry and adapters, and what the daemon does not port (part 2.2).
  ['extension.ts', 'stays: the VS Code entry'],
  ['host-vscode.ts', 'stays: the VS Code adapter of the ports in host.ts'],
  ['chat-model-provider.ts', 'not ported'],
  ['squad-tools.ts', 'not ported'],
  ['xdev-participant.ts', 'not ported'],
  // Phase 0a, later steps: ports and splits.
  ['ai-terminal.ts', '0a: the tree view, status bar, commands, profile providers, input boxes, dialogs, withProgress, and openExternal stay; launch options are in terminal-launch.ts, the rest goes over the ports'],
  ['usage-status.ts', '0a: the status bar, commands, and window focus stay; settings, state, trust, terminals, and notify go over the ports'],
  // Phase 2: Squad and MCP.
  ['mcp.ts', 'phase 2'],
  ['mcp-shared.ts', 'phase 2 (only `typeof import("vscode")` in mcpContext; follows mcp.ts; not named in part 2.2)'],
  ['squad-host.ts', 'phase 2'],
  ['squad-messages.ts', 'phase 2'],
  ['squad-settings.ts', 'phase 2'],
  ['squad-view.ts', 'phase 2'],
  // Phase 3: the rest.
  ['command-agreement-command.ts', 'phase 3'],
  ['knowledge-command.ts', 'phase 3'],
  ['notion-command.ts', 'phase 3'],
  ['observe-command.ts', 'phase 3'],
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
