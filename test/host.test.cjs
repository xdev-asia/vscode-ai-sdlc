const assert = require('node:assert/strict');
const { readFileSync } = require('node:fs');
const Module = require('node:module');
const { join } = require('node:path');
const { test } = require('node:test');

test('host.ts and host-types.ts load with require("vscode") made to throw', t => {
  const originalLoad = Module._load;
  t.mock.method(Module, '_load', function (name, ...args) {
    if (name === 'vscode') throw new Error('vscode must not load');
    return originalLoad.call(this, name, ...args);
  });
  for (const file of ['../dist/host.js', '../dist/host-types.js']) {
    const path = require.resolve(file);
    delete require.cache[path];
    assert.doesNotThrow(() => require(path), file);
    delete require.cache[path];
  }
});

// The members of an interface of src/host.ts, by name; an optional one ends with `?`.
function membersOf(source, name) {
  const body = new RegExp(`export interface ${name} \\{\\n([^]*?)\\n\\}`).exec(source)[1].replace(/\/\*\*[^]*?\*\//g, '');
  return new Set([...body.matchAll(/^  (?:readonly )?(\w+\??)\s*[(:<]/gm)].map(match => match[1]));
}

test('the stub host of the tests has every member of the ports, and no other', () => {
  const { stubHost } = require('./stub-host.cjs');
  const source = readFileSync(join(__dirname, '..', 'src', 'host.ts'), 'utf8').replace(/\r\n/g, '\n');
  const host = stubHost();
  const ports = { settings: 'HostSettings', workspace: 'HostWorkspace', store: 'HostStore', paths: 'HostPaths', terminals: 'HostTerminals', ui: 'HostUi', secrets: 'HostSecrets', commands: 'HostCommands' };
  assert.deepEqual([...membersOf(source, 'Host')].sort(), Object.keys(ports).sort());
  for (const [port, name] of Object.entries(ports)) {
    const required = [...membersOf(source, name)].filter(member => !member.endsWith('?')).sort();
    assert.ok(required.length > 1, name);
    assert.deepEqual(Object.keys(host[port]).sort(), required, name);
  }
});

test('the stub host answers as a test tells it, and records what was asked', async () => {
  const { stubHost } = require('./stub-host.cjs');
  const host = stubHost({ settings: { 'xdevAi.a': 1 }, folders: [{ name: 'app', path: '/w' }], answers: { notify: 'Yes', pick: items => items[1] } });
  assert.equal(host.settings.get('xdevAi.a', 0), 1);
  assert.equal(host.settings.get('xdevAi.b', 0), 0);
  const changed = [];
  host.settings.onDidChange(event => changed.push([event.affects('xdevAi'), event.affects('xdevAi.b'), event.affects('xdevAi.bc')]));
  await host.settings.update('xdevAi.b', 2, 'folder', 'file:///w');
  assert.deepEqual(changed, [[true, true, false]]);
  assert.equal(host.settings.inspect('xdevAi.b', 'file:///w').workspaceFolderValue, 2);
  assert.equal(host.settings.get('xdevAi.b', 0), 0, 'the workspace level is read');
  assert.equal(host.workspace.identity(), 'file:///w');
  assert.equal(await host.ui.notify('warning', 'Sure?', { modal: true }), 'Yes');
  assert.equal((await host.ui.pick([{ label: 'a' }, { label: 'b' }])).label, 'b');
  assert.equal(await host.ui.input({ title: 'T' }), undefined);
  assert.deepEqual(host.asked('notify'), [['warning', 'Sure?', { modal: true }]]);
});
