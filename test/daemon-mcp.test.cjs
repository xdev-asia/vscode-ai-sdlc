// Check 2.3 of the phase 2 plan with real terminals: a terminal of a trusted project has the address and the token of the MCP server of that project,
// and one of a project that is not trusted has none. The rest of 2.3, and 2.4, is in test/daemon-project-core.test.cjs.
const assert = require('node:assert/strict');
const { chmodSync, existsSync, readFileSync, writeFileSync } = require('node:fs');
const { join } = require('node:path');
const { test } = require('node:test');
const { open, until } = require('./daemon-page.cjs');
const { findPtyHost } = require('../dist/daemon/pty-client.js');

test('a terminal reaches the MCP server of its own project', { timeout: 120_000 }, async t => {
  const { api, daemon, data, folder, project } = await open(t, { ptyHost: undefined });
  // The host of the terminals outlives the daemon; its record is in the data folder, which `open` removes first.
  let host;
  t.after(() => { if (host) try { process.kill(host); } catch { /* gone */ } });
  const bin = folder('bin'), script = join(bin, 'show.cjs'), windows = process.platform === 'win32', cli = join(bin, windows ? 'claude.cmd' : 'claude');
  // The stand-in for the CLI writes what it was given into its folder, and stays open as a session does.
  writeFileSync(script, "require('node:fs').writeFileSync('given.json', JSON.stringify({ url: process.env.XDEV_AI_MCP_URL ?? null, token: process.env.XDEV_AI_MCP_TOKEN ?? null })); setInterval(() => {}, 60000);\n");
  writeFileSync(cli, windows ? `@"${process.execPath}" "${script}"\r\n` : `#!/bin/sh\nexec "${process.execPath}" "${script}"\n`);
  if (!windows) chmodSync(cli, 0o755);
  await api('/api/settings/set', { key: 'xdevAi.claudeExecutable', value: cli, level: 'user' });
  await api('/api/settings/set', { key: 'xdevAi.mcp.autoStart', value: true, level: 'user' });
  const account = await api('/api/accounts/add', { provider: 'claude', name: 'One' });
  const given = async path => {
    const { terminal } = await api('/api/accounts/open', { account: account.id, cwd: path, project: path });
    const file = join(path, 'given.json');
    host = findPtyHost(data)?.pid;
    await until(() => existsSync(file) && readFileSync(file, 'utf8'), 'the start of the terminal', 30_000);
    await api('/api/terminals/close', { terminal: terminal.id });
    return JSON.parse(readFileSync(file, 'utf8'));
  };
  const paths = [await project('one'), await project('two')];
  const [one, two] = [await given(paths[0]), await given(paths[1])];
  const connections = await Promise.all(paths.map(async path => (await daemon.cores.open(path)).mcp.connection()));
  assert.deepEqual([one, two].map(({ url, token }) => ({ url, Authorization: `Bearer ${token}` })), connections.map(({ url, headers }) => ({ url, Authorization: headers.Authorization })));
  assert.notEqual(one.token, two.token);
  assert.deepEqual(await given(await project('other', false)), { url: null, token: null });
});
