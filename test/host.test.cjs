const assert = require('node:assert/strict');
const Module = require('node:module');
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
