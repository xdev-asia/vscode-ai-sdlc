// One command makes a backup of the operations web and one restores it: check 11 of docs/specs/2026-12-22-standalone-server-design.md.
const assert = require('node:assert/strict');
const { spawn, spawnSync } = require('node:child_process');
const { createHash } = require('node:crypto');
const { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, statSync, symlinkSync, truncateSync, writeFileSync } = require('node:fs');
const { tmpdir } = require('node:os');
const { join, relative } = require('node:path');
const { test } = require('node:test');
const { setTimeout: wait } = require('node:timers/promises');
const { gzipSync } = require('node:zlib');
const { backupLimits, createBackup, restoreBackup, tarHeader } = require('../server/backup.cjs');
const { artifactHash } = require('../server/library.cjs');
const { Store, limits: storeLimits } = require('../server/store.cjs');
const { projectA, projectB, serve, withAdmin } = require('./ops-site.cjs');

const program = join(__dirname, '..', 'server', 'ops-server.cjs');
const run = (...args) => new Promise(resolve => {
  const child = spawn(process.execPath, [program, ...args], { stdio: ['ignore', 'pipe', 'pipe'] });
  let out = '', err = '';
  child.stdout.on('data', data => { out += data; });
  child.stderr.on('data', data => { err += data; });
  child.on('close', code => resolve({ code, out, err }));
});

function temporary(t) {
  const root = mkdtempSync(join(tmpdir(), 'xdev-ops-backup-'));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  return root;
}
/** Every file below a folder with its bytes. */
const files = dir => Object.fromEntries(readdirSync(dir, { recursive: true, withFileTypes: true }).filter(entry => entry.isFile())
  .map(entry => join(entry.parentPath, entry.name)).sort().map(file => [relative(dir, file).replace(/\\/g, '/'), readFileSync(file).toString('base64')]));

const picture = (now, project, index = 0) => ({
  v: 1, extension: '0.50.0', project: { id: project, name: 'shop-api' }, planTasks: 0,
  runs: [{ id: 'run-1', title: 'Add /healthz', status: 'active', state: 'working', step: 0, startedAt: new Date(now - 600_000).toISOString(), steps: [{ role: 'Implement', status: 'running', attempts: 1, costUsd: 1, tokens: 10 + index, ms: 5 }] }],
  workflow: { id: 'wf-1', title: 'Readiness', stages: ['Requirements', 'Design'], stage: 1, runs: ['run-1'] },
  accounts: [], audit: [{ at: new Date(now - 1000 + index).toISOString(), source: 'user', action: `action_${index}`, ok: true }],
  live: [{ run: 'run-1', step: 0, role: 'Implement', since: now - 300_000, counts: {}, items: [{ n: index + 1, kind: 'read', text: `src/${index}.ts`, time: now }] }],
  documents: [{ workflow: 'wf-1', name: 'Requirements', text: `# Requirements ${index}` }]
});

/** When the library of these files was restored, and the files without that. */
const marked = found => JSON.parse(Buffer.from(found['library.json'], 'base64')).restored;
const unmarked = found => {
  const { restored, ...library } = JSON.parse(Buffer.from(found['library.json'], 'base64'));
  return { ...found, 'library.json': Buffer.from(JSON.stringify(library)).toString('base64') };
};

/** A server with a team, and something of every kind it keeps. */
async function team(t, dataDir) {
  const site = await withAdmin(t, dataDir);
  const linh = await site.addUser('linh', 'Member'), pc = await site.addMachine('linh');
  assert.equal((await pc.send('/api/ingest', picture(site.clock.now, projectA))).status, 200);
  const change = body => pc.send('/api/machine/library', { v: 1, project: { id: projectA, name: 'shop-api' }, ...body });
  await change({ skills: { upsert: [{ name: 'API rules', description: '', instructions: 'Đúng chuẩn.' }] }, memory: { upsert: [{ id: 'n-1', text: 'Use pnpm' }] }, artifacts: { upsert: [{ name: 'Design', kind: 'markdown', content: '# v1' }] } });
  await change({ artifacts: { upsert: [{ name: 'Design', kind: 'markdown', content: '# Thiết kế v2' }] }, memory: { remove: ['n-1'] } });
  await linh(`/api/artifact?project=${projectA}&name=Design`);
  return { ...site, linh, pc, change };
}

test('a backup restored into an empty data folder gives the same library, documents, users and audit entries', { timeout: 60_000 }, async t => {
  const root = temporary(t), source = join(root, 'source'), target = join(root, 'target'), file = join(root, 'team.tar.gz');
  mkdirSync(source);
  const site = await team(t, source);
  // The server runs while the backup is made; what it still holds in memory is written within a second.
  await wait(1100);
  const made = await run('backup', file, '--data', source);
  assert.deepEqual([made.code, made.err], [0, '']);
  assert.match(made.out, /team\.tar\.gz/);
  assert.match(made.out, /passwords|tokens/i, 'it says what is in it');
  if (process.platform !== 'win32') assert.equal(statSync(file).mode & 0o777, 0o600);

  const shown = async page => {
    const { now, storage, machines, ...state } = (await page('/api/state')).data;
    return {
      state, storage: { ...storage, bytes: 0 }, machines: machines.map(({ last, ...machine }) => machine), library: (await page('/api/library')).data,
      document: (await page(`/api/document?workflow=${encodeURIComponent(`${projectA}/linh/wf-1`)}&name=Requirements`)).data,
      artifact: (await page(`/api/artifact?project=${projectA}&name=Design`)).data, versions: (await page(`/api/library/versions?shelf=${projectA}&kind=artifact&key=Design`)).data,
      gone: (await page(`/api/library/versions?shelf=${projectA}&kind=note&key=n-1`)).data, users: (await page('/api/admin')).data
    };
  };
  const before = await shown(site.admin);
  assert.equal(before.artifact.artifact.content, '# Thiết kế v2');
  assert.equal(before.document.text, '# Requirements 0');
  assert.equal(before.state.audit.length, 1);
  await site.stop();

  const restored = await run('restore', file, '--data', target);
  assert.deepEqual([restored.code, restored.err], [0, '']);
  const again = await serve(t, target);
  assert.equal(again.ops.setupCode(), undefined, 'its people are there: no setup');
  const admin = again.browser();
  assert.equal((await admin('/api/login', { username: 'admin', password: 'correct horse 1' })).status, 200);
  const strip = ({ users: { users, ...rest }, ...value }) => ({ ...value, users: { ...rest, users: users?.map(({ last, seen, ...user }) => user) } });
  assert.deepEqual(strip(await shown(admin)), strip(before));
  // The machine goes on with its token, and the record of reads came along.
  assert.equal((await again.machine(site.pc.token)('/api/ingest', picture(again.clock.now, projectA, 1))).status, 200);
  assert.match(Object.values(files(join(target, 'access'))).map(text => Buffer.from(text, 'base64').toString()).join(''), /"user":"linh"/);
  await again.stop();
});

test('the files come back byte for byte, private, and a leftover of a write is not taken along', async t => {
  const root = temporary(t), source = join(root, 'source'), target = join(root, 'target'), file = join(root, 'team.tar.gz');
  mkdirSync(source);
  const site = await team(t, source);
  await site.stop();
  writeFileSync(join(source, 'library.json.tmp'), 'half');
  writeFileSync(join(source, 'notes.txt'), 'of the person who runs the server');
  const { warnings, files: count } = await createBackup(source, file);
  assert.deepEqual(warnings, []);
  await restoreBackup(file, target);
  const { 'library.json.tmp': _tmp, 'notes.txt': _own, ...expected } = files(source);
  assert.deepEqual(unmarked(files(target)), expected);
  assert.ok(marked(files(target)) > 0, 'the library says when it was restored, for the machines');
  assert.equal(count, Object.keys(expected).length);
  assert.ok(Object.keys(expected).some(name => /^library\/a+\/history\//.test(name)));
  if (process.platform !== 'win32') {
    for (const name of Object.keys(expected)) assert.equal(statSync(join(target, name)).mode & 0o077, 0, name);
    assert.equal(statSync(target).mode & 0o777, 0o700);
  }
});

test('a backup made while machines send all the time holds documents that fit their records', { timeout: 60_000 }, async t => {
  const root = temporary(t), source = join(root, 'source'), file = join(root, 'team.tar.gz'), target = join(root, 'target');
  mkdirSync(source);
  const child = spawn(process.execPath, [program, '--port', '0', '--data', source], { stdio: ['ignore', 'pipe', 'pipe'] });
  t.after(() => child.kill());
  let out = '', told = '';
  child.stdout.on('data', data => { out += data; });
  child.stderr.on('data', data => { told += data; });
  while (!/setup code: \S+/.test(out)) await wait(20);
  const base = /http:\/\/\S+:\d+/.exec(out)[0], code = /setup code: (\S+)/.exec(out)[1];
  let cookie = '';
  const page = async (path, body) => {
    const response = await fetch(base + path, { method: 'POST', headers: { 'X-Requested-With': 'xdev-ops', 'Content-Type': 'application/json', Cookie: cookie }, body: JSON.stringify(body) });
    cookie = response.headers.get('set-cookie')?.split(';')[0] ?? cookie;
    return response.json();
  };
  await page('/api/setup', { code, username: 'admin', name: 'Admin', password: 'correct horse 1' });
  const { token } = await page('/api/admin/machines', { label: 'pc', owner: 'admin' });
  const send = async (path, body) => { const response = await fetch(base + path, { method: 'POST', headers: { Authorization: `Bearer ${token}`, 'Content-Type': 'application/json' }, body: JSON.stringify(body) }); assert.equal(response.status, 200, `${path}: ${response.status}. The server says: ${told}`); };
  let going = true, sent = 0;
  const sending = (async () => {
    const big = 'x'.repeat(150_000);
    for (; going; sent++) {
      await send('/api/machine/library', { v: 1, project: { id: projectA, name: 'a' }, artifacts: { upsert: [{ name: 'Design', kind: 'text', content: `${sent} ${big}` }, { name: 'Other', kind: 'text', content: `other ${sent} ${big}` }] } });
      // A document every 400 ms: the record of it follows within a second.
      if (sent % 40 === 0) await send('/api/ingest', picture(Date.now(), projectB, sent));
      await wait(10);
    }
  })();
  await wait(300);
  for (let index = 0; index < 3; index++) {
    const { warnings } = await createBackup(source, `${file}.${index}`);
    assert.deepEqual(warnings, []);
  }
  going = false;
  await sending;
  assert.ok(sent > 5, `the machine sent ${sent} times`);
  for (let index = 0; index < 3; index++) {
    await restoreBackup(`${file}.${index}`, `${target}${index}`);
    const { ops, stop } = await serve(t, `${target}${index}`);
    for (const { name, hash } of ops.library.index(projectA).artifacts) {
      assert.equal(artifactHash('text', '', ops.library.artifact(projectA, name).content), hash, name);
    }
    await stop();
  }
});

test('a document that is newer than its record gets its record, and one that has no file is left out and named', { timeout: 60_000 }, async t => {
  const root = temporary(t), source = join(root, 'source'), file = join(root, 'team.tar.gz');
  mkdirSync(source);
  const site = await team(t, source);
  await site.stop();
  const doc = String(readdirSync(join(source, 'docs'), { recursive: true }).find(name => String(name).endsWith('.md')));
  // The server stopped between the document and the record of it.
  writeFileSync(join(source, 'docs', doc), '# Requirements, newer');
  assert.deepEqual((await createBackup(source, file)).warnings, []);
  await restoreBackup(file, join(root, 'one'));
  const docs = target => JSON.parse(readFileSync(join(root, target, 'store.json'), 'utf8')).workflows[0].docs;
  assert.equal(readFileSync(join(root, 'one', 'docs', doc), 'utf8'), '# Requirements, newer');
  assert.deepEqual(docs('one').map(({ name, size, hash }) => [name, size, hash]), [['Requirements', 21, createHash('sha256').update('# Requirements, newer').digest('hex').slice(0, 16)]]);
  rmSync(join(source, 'docs', doc));
  const { warnings } = await createBackup(source, `${file}.2`);
  assert.deepEqual(warnings, ['“Requirements” of the workflow “Readiness” has no file and is not in the backup.']);
  await restoreBackup(`${file}.2`, join(root, 'two'));
  assert.deepEqual(docs('two'), []);
});

test('nothing is written over: a backup file that exists, a data folder with records, and a folder that is no data folder are refused', async t => {
  const root = temporary(t), source = join(root, 'source'), file = join(root, 'team.tar.gz');
  mkdirSync(source);
  const site = await team(t, source);
  await site.stop();
  await createBackup(source, file);
  const bytes = readFileSync(file);
  const second = await run('backup', file, '--data', source);
  assert.equal(second.code, 1);
  assert.match(second.err, /exists/);
  assert.deepEqual(readFileSync(file), bytes);

  const kept = files(source), over = await run('restore', file, '--data', source);
  assert.equal(over.code, 1);
  assert.match(over.err, /already holds/);
  assert.deepEqual(files(source), kept);
  for (const name of ['store.json', 'users.json', 'library.json', 'push.json', 'vapid.json', 'docs/x/Report.md', 'logs/a.jsonl', 'access/2026-12.jsonl']) {
    const target = join(root, name.replace(/\W/g, '-'));
    mkdirSync(join(target, name, '..'), { recursive: true });
    writeFileSync(join(target, name), '{}');
    await assert.rejects(restoreBackup(file, target), /already holds/, name);
    assert.deepEqual(Object.keys(files(target)), [name]);
  }
  // The folders a server makes at its start hold nothing yet.
  const fresh = join(root, 'fresh');
  for (const name of ['docs', 'logs', 'library', 'access', 'lost+found']) mkdirSync(join(fresh, name), { recursive: true });
  await restoreBackup(file, fresh);
  assert.deepEqual(unmarked(files(fresh)), kept);

  const nothing = await run('backup', join(root, 'other.tar.gz'), '--data', join(root, 'nowhere'));
  assert.equal(nothing.code, 1);
  assert.match(nothing.err, /nowhere/);
  assert.equal(existsSync(join(root, 'nowhere')), false, 'a wrong path makes no data folder');
  assert.equal(existsSync(join(root, 'other.tar.gz')), false);
  for (const args of [['backup'], ['restore'], ['restore', join(root, 'missing.tar.gz'), '--data', join(root, 'x')], ['backup', file, 'more']]) {
    const answer = await run(...args);
    assert.equal(answer.code, 1, args.join(' '));
    assert.notEqual(answer.err.trim(), '');
  }
});

test('a cut, a changed or a hostile file changes nothing', async t => {
  const root = temporary(t), source = join(root, 'source'), file = join(root, 'team.tar.gz'), outside = join(root, 'outside.json');
  mkdirSync(source);
  const site = await team(t, source);
  await site.stop();
  await createBackup(source, file);
  const refused = async (bytes, reason) => {
    const target = join(root, 'target'), bad = join(root, 'bad.tar.gz');
    writeFileSync(bad, bytes);
    await assert.rejects(restoreBackup(bad, target), reason);
    assert.deepEqual(existsSync(target) ? readdirSync(target) : [], []);
    assert.equal(existsSync(outside), false);
  };
  const whole = readFileSync(file);
  await refused(whole.subarray(0, whole.length / 2), /not a whole backup|cut|damaged/);
  await refused(Buffer.from('not a backup'), /not a (whole )?backup|damaged/);
  await refused(Buffer.alloc(0), /backup/);
  const damaged = Buffer.from(whole);
  damaged[Math.floor(whole.length / 2)] ^= 0xff;
  await refused(damaged, /damaged|backup/);

  /** An archive as the command makes it, with these entries. */
  const archive = (entries, list = entries) => gzipSync(Buffer.concat([
    ...[...entries, { name: 'backup.json', content: JSON.stringify({ v: 1, files: list.map(({ name, content = '' }) => ({ path: name, size: Buffer.byteLength(content), sha256: createHash('sha256').update(content).digest('hex') })) }) }]
      .flatMap(({ name, content = '', type }) => { const body = Buffer.from(content); return [tarHeader(name, body.length, 0, type), body, Buffer.alloc((512 - body.length % 512) % 512)]; }), Buffer.alloc(1024)]));
  const fine = { name: 'users.json', content: '{}' };
  const accepted = join(root, 'accepted'), good = join(root, 'good.tar.gz');
  writeFileSync(good, archive([fine]));
  await restoreBackup(good, accepted);
  assert.deepEqual(Object.keys(files(accepted)).sort(), ['library.json', 'users.json'], 'the archive this test makes is one the command takes; the library it had not is marked');
  for (const name of ['../outside.json', 'docs/../../outside.json', '/etc/outside.json', 'C:\\outside.json', 'docs\\..\\..\\outside.json', 'other.json', 'server/ops-server.cjs', 'docs/', 'library', 'docs/./x.md', 'docs//x.md', 'docs/x/.hidden', 'docs/con\u0000/x.md']) {
    await refused(archive([fine, { name, content: '{}' }]), /backup/);
  }
  for (const type of ['1', '2', '3', '5', 'x']) await refused(archive([fine, { name: 'docs/link', type }]), /backup/);
  await refused(archive([fine, fine]), /backup/);
  await refused(archive([fine, { name: 'store.json', content: '{}' }], [fine]), /backup/);
  await refused(archive([fine], [fine, { name: 'store.json', content: '{}' }]), /backup/);
  await refused(archive([fine], [{ name: 'users.json', content: '[]' }]), /backup/);
  // One file named twice does not make up for one that is not named.
  await refused(archive([fine, { name: 'store.json', content: '{}' }], [fine, fine]), /its files do not fit its list/);
  await refused(gzipSync(Buffer.concat([tarHeader('docs/a/x.md', 1024 ** 3 + 1, 0), Buffer.alloc(1024)])), /larger than 1 GiB/);
  const { total } = backupLimits;
  backupLimits.total = 3;
  try {
    await refused(archive([fine, { name: 'store.json', content: '{}' }]), /more than/);
    await assert.rejects(createBackup(source, join(root, 'large.tar.gz')), /more than/);
  } finally {
    backupLimits.total = total;
  }
  assert.deepEqual(readdirSync(root).filter(name => /large/.test(name)), []);
  await refused(gzipSync(Buffer.concat([tarHeader('users.json', 2, 0), Buffer.from('{}'), Buffer.alloc(510), Buffer.alloc(1024)])), /backup/);
});

test('a link in the data folder is not followed, neither for a backup nor for a restore', { skip: process.platform === 'win32' && 'links need a right on Windows' }, async t => {
  const root = temporary(t), source = join(root, 'source'), file = join(root, 'team.tar.gz'), secret = join(root, 'secret');
  mkdirSync(source);
  mkdirSync(secret);
  writeFileSync(join(secret, 'id_rsa.md'), 'private');
  const site = await team(t, source);
  await site.stop();
  symlinkSync(secret, join(source, 'docs', 'linked'));
  symlinkSync(join(secret, 'id_rsa.md'), join(source, 'logs', 'linked.jsonl'));
  await createBackup(source, file);
  const target = join(root, 'target');
  await restoreBackup(file, target);
  assert.ok(!Object.keys(files(target)).some(name => /linked/.test(name)));
  // A data folder whose `docs` is a link to somewhere else.
  const other = join(root, 'other'), empty = join(root, 'empty');
  mkdirSync(other);
  mkdirSync(empty);
  symlinkSync(empty, join(other, 'docs'));
  await assert.rejects(restoreBackup(file, other), /link/);
  assert.deepEqual(readdirSync(empty), []);
  writeFileSync(join(other, 'users.json'), '{}');
  await assert.rejects(createBackup(other, join(root, 'other.tar.gz')), /link/);
});

test('a file that a restore would refuse stops the backup, which names it', async t => {
  const root = temporary(t), source = join(root, 'source'), file = join(root, 'team.tar.gz');
  mkdirSync(join(source, 'logs'), { recursive: true });
  writeFileSync(join(source, 'users.json'), '{}');
  writeFileSync(join(source, 'logs', 'large.jsonl'), '');
  truncateSync(join(source, 'logs', 'large.jsonl'), 1024 ** 3 + 1);
  await assert.rejects(createBackup(source, file), /large\.jsonl.*1 GiB/);
  assert.deepEqual(readdirSync(root), ['source']);
});

test('a restore that fails while it puts the files in place leaves the folder as it was, and one that was cut off is named', async t => {
  const root = temporary(t), source = join(root, 'source'), file = join(root, 'team.tar.gz'), target = join(root, 'target');
  mkdirSync(source);
  const site = await team(t, source);
  await site.stop();
  await createBackup(source, file);
  for (const last of ['docs', 'library', 'store.json', 'users.json']) {
    const code = `const fs = require('node:fs'), real = fs.renameSync;
      fs.renameSync = (from, to) => { if (require('node:path').basename(to) === ${JSON.stringify(last)}) throw Object.assign(new Error('EBUSY: busy'), { code: 'EBUSY' }); return real(from, to); };
      require(${JSON.stringify(join(__dirname, '..', 'server', 'backup.cjs'))}).restoreBackup(${JSON.stringify(file)}, ${JSON.stringify(target)}).then(() => process.exit(3), error => { console.error(error.message); });`;
    const answer = spawnSync(process.execPath, ['-e', code], { encoding: 'utf8' });
    assert.deepEqual([answer.status, /EBUSY/.test(answer.stderr)], [0, true], answer.stderr);
    assert.equal(existsSync(target), false, last);
  }
  // The computer went off in the middle: what is there is not whole, and the message says what to do.
  mkdirSync(join(target, '.restore-00000000'), { recursive: true });
  mkdirSync(join(target, 'docs', 'x'), { recursive: true });
  writeFileSync(join(target, 'docs', 'x', 'Report.md'), 'x');
  await assert.rejects(restoreBackup(file, target), /cut off/);
  await restoreBackup(file, join(root, 'other'));
});

test('a step log that is cut to its newest lines is replaced in one step, so a backup never reads half of it', { skip: process.platform === 'win32' && 'a file has no lasting number there' }, t => {
  const store = new Store(temporary(t)), run = {}, key = 'a/linh/run-1', file = store.logFile(key);
  const add = (from, count) => store.appendLog(key, run, { step: 0, role: 'Implement', since: 1, counts: {}, items: Array.from({ length: count }, (_, index) => ({ n: from + index, k: 'read', x: `line ${from + index}`, t: 1 })) }, 2);
  add(1, storeLimits.logFile - 1);
  const before = statSync(file).ino;
  add(storeLimits.logFile, 1);
  assert.notEqual(statSync(file).ino, before, 'another file took its place');
  const lines = readFileSync(file, 'utf8').trim().split('\n').map(line => JSON.parse(line));
  assert.deepEqual([lines.length, lines.at(-1).x], [storeLimits.logFile / 2, `line ${storeLimits.logFile}`]);
  assert.deepEqual(readdirSync(join(file, '..')).filter(name => name.endsWith('.tmp')), []);
});
