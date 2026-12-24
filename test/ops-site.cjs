// The operations web on a free port with a data folder of its own, for the tests of `server/`.
const assert = require('node:assert/strict');
const { mkdtempSync, rmSync } = require('node:fs');
const http = require('node:http');
const { tmpdir } = require('node:os');
const { join } = require('node:path');
const { createOps } = require('../server/ops-server.cjs');

const projectA = 'a'.repeat(16), projectB = 'b'.repeat(16);
const password = 'correct horse 1';

/** A server on a free port with its own data folder, and a clock the test moves. */
async function serve(t, dataDir = mkdtempSync(join(tmpdir(), 'xdev-ops-')), start = Date.parse('2026-12-09T08:00:00Z')) {
  const clock = { now: start };
  const ops = createOps({ dataDir, scryptN: 1024, log: () => {}, now: () => clock.now });
  const server = http.createServer(ops.handle);
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
  let stopped = false;
  const stop = async () => {
    if (stopped) return;
    stopped = true;
    try {
      ops.close();
    } finally {
      server.closeAllConnections();
      await new Promise(resolve => server.close(resolve));
    }
  };
  t.after(async () => {
    await stop();
    rmSync(dataDir, { recursive: true, force: true });
  });
  const base = `http://127.0.0.1:${server.address().port}`;
  /** One browser: keeps its cookie and sends the header the page sends. */
  const browser = () => {
    const jar = { cookie: '' };
    const call = async (path, body, method, headers = {}) => {
      const response = await fetch(base + path, {
        method: method ?? (body ? 'POST' : 'GET'),
        headers: { 'X-Requested-With': 'xdev-ops', ...(body ? { 'Content-Type': 'application/json' } : {}), ...(jar.cookie ? { Cookie: jar.cookie } : {}), ...headers },
        body: body ? JSON.stringify(body) : undefined
      });
      const set = response.headers.get('set-cookie');
      if (set) jar.cookie = set.split(';')[0];
      return { status: response.status, data: await response.json().catch(() => null), headers: response.headers };
    };
    call.jar = jar;
    return call;
  };
  /** One machine: sends with its token. */
  const machine = token => async (path, body) => {
    const response = await fetch(base + path, {
      method: body ? 'POST' : 'GET', headers: { Authorization: `Bearer ${token}`, ...(body ? { 'Content-Type': 'application/json' } : {}) }, body: body ? JSON.stringify(body) : undefined
    });
    return { status: response.status, data: await response.json().catch(() => null) };
  };
  return { ops, base, clock, dataDir, browser, machine, stop };
}

async function withAdmin(t, dataDir, start) {
  const site = await serve(t, dataDir, start);
  const admin = site.browser();
  const made = await admin('/api/setup', { code: site.ops.setupCode(), username: 'admin', name: 'Quản trị', password });
  assert.equal(made.status, 200);
  const addUser = async (username, role, projects) => {
    assert.equal((await admin('/api/admin/users', { username, name: username.toUpperCase(), role, password, ...(projects ? { projects } : {}) })).status, 200);
    const page = site.browser();
    assert.equal((await page('/api/login', { username, password })).status, 200);
    return page;
  };
  const addMachine = async (owner, label = `${owner}-pc`) => {
    const { data } = await admin('/api/admin/machines', { label, owner });
    assert.match(data.token, /^xdo_[A-Za-z0-9_-]{43}$/);
    return { id: data.machine.id, token: data.token, send: site.machine(data.token) };
  };
  return { ...site, admin, addUser, addMachine };
}

module.exports = { serve, withAdmin, projectA, projectB, password };
