const assert = require('node:assert/strict');
const { join } = require('node:path');
const { test } = require('node:test');
const { URI } = require('vscode-uri');
const { daemonWorkspaceIdentity, daemonWorkspaceKey } = require('../dist/workspace-key.js');
const { workspaceKey } = require('../dist/squad-state.js');

const windows = process.platform === 'win32';
const root = windows ? 'C:\\Work' : '/work';
const sep = windows ? '\\' : '/';

test('the identity is URI.file(path).toString() and the key hashes it', () => {
  const path = join(root, 'project');
  assert.equal(daemonWorkspaceIdentity(path), URI.file(path).toString());
  assert.equal(daemonWorkspaceKey(path), workspaceKey(URI.file(path).toString()));
  assert.match(daemonWorkspaceKey(path), /^[0-9a-f]{16}$/);
});

test('a trailing separator does not change the key, and a root keeps its separator', () => {
  const path = join(root, 'project');
  assert.equal(daemonWorkspaceKey(path + sep), daemonWorkspaceKey(path));
  assert.equal(daemonWorkspaceIdentity(windows ? 'C:\\' : '/'), URI.file(windows ? 'C:\\' : '/').toString());
});

test('spaces and non-ASCII letters are percent-encoded as vscode-uri writes them', () => {
  const identity = daemonWorkspaceIdentity(join(root, 'Dự án có dấu', 'a b'));
  assert.match(identity, /^file:\/\//);
  assert.ok(!/[ ự]/.test(identity));
  assert.ok(identity.includes('%20'));
});

test('different folders get different keys', () => {
  assert.notEqual(daemonWorkspaceKey(join(root, 'a')), daemonWorkspaceKey(join(root, 'b')));
});

test('a relative path is refused', () => {
  assert.throws(() => daemonWorkspaceIdentity(join('relative', 'path')), /absolute/);
});

test('a drive letter written in either case gives one key (Windows)', { skip: !windows }, () => {
  assert.equal(daemonWorkspaceKey('C:\\Work\\project'), daemonWorkspaceKey('c:\\Work\\project'));
  assert.equal(daemonWorkspaceIdentity('C:\\Work\\project'), 'file:///c%3A/Work/project');
});
