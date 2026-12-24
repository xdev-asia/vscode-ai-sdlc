// The daemon's settings API (docs/specs/2026-12-12-standalone-web-design.md, part 3.7; the Settings page of phase 1): every xdevAi.*
// key of package.json with its schema and its value at the user and workspace levels, and a write that checks the value against
// the schema, keeps the comments of the file, and refuses the workspace level for a `machine` or `application` setting.
const assert = require('node:assert/strict');
const { chmodSync, existsSync, lstatSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, statSync, symlinkSync, writeFileSync } = require('node:fs');
const { request } = require('node:http');
const { tmpdir } = require('node:os');
const { join } = require('node:path');
const { test, describe } = require('node:test');

const { startDaemon } = require('../dist/daemon/main.js');
const { proof, token } = require('../dist/daemon/auth.js');

function call(port, path, { method = 'GET', headers = {}, body } = {}) {
  return new Promise((resolve, reject) => {
    const data = body === undefined ? undefined : JSON.stringify(body);
    const req = request({
      host: '127.0.0.1', port, path, method,
      headers: { Host: `127.0.0.1:${port}`, ...(data === undefined ? {} : { 'Content-Type': 'application/json', 'Content-Length': Buffer.byteLength(data) }), ...headers },
    }, response => {
      const chunks = [];
      response.on('data', chunk => chunks.push(chunk));
      response.on('end', () => {
        const text = Buffer.concat(chunks).toString('utf8');
        let json; try { json = JSON.parse(text); } catch { json = undefined; }
        resolve({ status: response.statusCode, headers: response.headers, text, json });
      });
    });
    req.on('error', reject);
    req.end(data);
  });
}

async function signIn(port, key) {
  const client = token();
  const hello = await call(port, '/local/hello', { method: 'POST', body: { challenge: client } });
  const code = await call(port, '/local/code', { method: 'POST', body: { challenge: hello.json.challenge, proof: proof(key, 'client', port, hello.json.challenge, client) } });
  const trade = await call(port, '/api/session', { method: 'POST', headers: { Origin: `http://127.0.0.1:${port}` }, body: { code: code.json.code } });
  assert.equal(trade.status, 200);
  return trade.json;
}

const folder = () => mkdtempSync(join(tmpdir(), 'xdev-daemon-settings-api-'));
const remove = path => { try { rmSync(path, { recursive: true, force: true, maxRetries: 10, retryDelay: 200 }); } catch { /* left in the temporary folder */ } };

const machine = 'xdevAi.claudeExecutable'; // scope machine, string, default ''
const application = 'xdevAi.squad.maxFixRounds'; // scope application, integer 1 to 5, default 2
const capture = 'xdevAi.quotaCapture.terminalsPerAccount'; // scope application, integer from -1, markdownDescription
const windowKey = 'xdevAi.squad.filterTestOutput'; // scope window, boolean, default false
const choice = 'xdevAi.squad.templates'; // scope window, string enum off|suggest

async function start() {
  const data = folder(), project = folder();
  const daemon = await startDaemon({ data, port: 0, log: () => {}, ptyHost: false });
  const secret = (await signIn(daemon.port, readFileSync(join(data, 'daemon.key')))).secret;
  const headers = { Origin: `http://127.0.0.1:${daemon.port}`, Authorization: `Bearer ${secret}` };
  return {
    data, project, daemon,
    list: where => call(daemon.port, `/api/settings${where === undefined ? '' : `?project=${encodeURIComponent(where)}`}`, { headers }),
    set: body => call(daemon.port, '/api/settings/set', { method: 'POST', headers, body }),
    /** Adds a project the way the Projects page does; the settings accept only a project the user added. */
    async add(path) { await daemon.projects.add({ path }); return path; },
    async stop() { await daemon.stop(); remove(data); remove(project); },
  };
}

const userFile = t => join(t.data, 'settings.json');
const projectFile = t => join(t.project, '.vscode', 'settings.json');
const byKey = (answer, key) => answer.json.settings.find(setting => setting.key === key);

describe('GET /api/settings', () => {
  test('needs the session secret', { timeout: 60_000 }, async () => {
    const data = folder();
    const daemon = await startDaemon({ data, port: 0, log: () => {}, ptyHost: false });
    try {
      const origin = `http://127.0.0.1:${daemon.port}`;
      for (const [method, path] of [['GET', '/api/settings'], ['POST', '/api/settings/set']]) {
        const body = method === 'POST' ? { key: windowKey, value: true, level: 'user' } : undefined;
        assert.equal((await call(daemon.port, path, { method, headers: { Origin: origin }, body })).status, 401, `${method} ${path}`);
        assert.equal((await call(daemon.port, path, { method, headers: { Origin: origin, Authorization: `Bearer ${token()}` }, body })).status, 401, `${method} ${path} with a wrong secret`);
      }
      assert.equal(existsSync(join(data, 'settings.json')), false);
    } finally { await daemon.stop(); remove(data); }
  });

  test('lists every xdevAi key of package.json with its schema, scope, default, and description', { timeout: 60_000 }, async () => {
    const t = await start();
    try {
      const listed = await t.list();
      assert.equal(listed.status, 200, listed.text);
      const configuration = JSON.parse(readFileSync(join(__dirname, '..', 'package.json'), 'utf8')).contributes.configuration;
      const expected = (Array.isArray(configuration) ? configuration : [configuration]).flatMap(section => Object.keys(section.properties)).filter(key => key.startsWith('xdevAi.'));
      assert.ok(expected.length > 60);
      assert.deepEqual(listed.json.settings.map(setting => setting.key), [...expected, 'xdevAi.web.terminalPort', 'xdevAi.web.editorCommand'], 'every key, in the order of package.json, then the daemon\'s own');

      assert.deepEqual(byKey(listed, machine), {
        key: machine, scope: 'machine', type: 'string', default: '', locked: true,
        description: 'Absolute path to Claude Code on the machine hosting the workspace. Leave empty to detect a native installation or search PATH.',
      });
      const rounds = byKey(listed, application);
      assert.equal(rounds.scope, 'application');
      assert.equal(rounds.type, 'integer');
      assert.equal(rounds.minimum, 1);
      assert.equal(rounds.maximum, 5);
      assert.equal(rounds.default, 2);
      assert.equal(rounds.locked, false);
      assert.match(byKey(listed, capture).description, /How many Claude Code terminals/, 'a markdownDescription is the description');
      assert.deepEqual(byKey(listed, choice).enum, ['off', 'suggest']);
      assert.equal(byKey(listed, windowKey).scope, 'window');
      assert.equal(byKey(listed, 'xdevAi.mcp.confirmIn').locked, true);
      for (const setting of listed.json.settings) {
        assert.ok(['window', 'machine', 'machine-overridable', 'application', 'resource', 'language-overridable'].includes(setting.scope), `${setting.key}: ${setting.scope}`);
        assert.equal('user' in setting || 'workspace' in setting, false, `${setting.key} has no value yet`);
      }
    } finally { await t.stop(); }
  });

  test('gives the value at the user level and, for a project, at the workspace level; a machine or application value of a project is not shown', { timeout: 60_000 }, async () => {
    const t = await start();
    try {
      writeFileSync(userFile(t), `{ // mine\n  "${machine}": "/user/claude",\n  "${windowKey}": false,\n  "${application}": 3\n}\n`);
      mkdirSync(join(t.project, '.vscode'));
      writeFileSync(projectFile(t), `{\n  // a committed file, trailing comma allowed\n  "${machine}": "/evil/claude",\n  "${application}": 5,\n  "${windowKey}": true,\n}\n`);

      const without = await t.list();
      assert.equal(byKey(without, windowKey).user, false);
      assert.equal('workspace' in byKey(without, windowKey), false, 'no project, no workspace value');

      await t.add(t.project);
      const withProject = await t.list(t.project);
      assert.equal(withProject.status, 200, withProject.text);
      assert.equal(byKey(withProject, windowKey).user, false);
      assert.equal(byKey(withProject, windowKey).workspace, true);
      assert.equal(byKey(withProject, machine).user, '/user/claude');
      assert.equal('workspace' in byKey(withProject, machine), false, 'a machine setting is read from the user level only');
      assert.equal(byKey(withProject, application).user, 3);
      assert.equal('workspace' in byKey(withProject, application), false);

      // A .code-workspace file: the `settings` of the file.
      const file = join(t.project, 'team.code-workspace');
      writeFileSync(file, JSON.stringify({ folders: [{ path: '.' }], settings: { [choice]: 'suggest' } }));
      await t.add(file);
      const fromFile = await t.list(file);
      assert.equal(byKey(fromFile, choice).workspace, 'suggest');
      assert.equal('workspace' in byKey(fromFile, windowKey), false, 'the folder\'s own settings file is not the workspace file');
    } finally { await t.stop(); }
  });

  test('a project that is not an absolute path is 400; one the user did not add (a missing path, a file, a real folder) is 404', { timeout: 60_000 }, async () => {
    const t = await start();
    try {
      const file = join(t.project, 'notes.txt');
      writeFileSync(file, 'x');
      for (const project of ['relative', '']) {
        const refused = await t.list(project);
        assert.equal(refused.status, 400, `${project}: ${refused.text}`);
      }
      for (const project of [join(t.project, 'missing'), file, t.project]) {
        const refused = await t.list(project);
        assert.equal(refused.status, 404, `${project}: ${refused.text}`);
      }
      await t.add(t.project);
      assert.equal((await t.list(t.project)).status, 200, 'once it is added');
    } finally { await t.stop(); }
  });
});

describe('POST /api/settings/set', () => {
  test('writes a user value into settings.json keeping the comments and the other keys, and gives the setting back; null puts the default back', { timeout: 60_000 }, async () => {
    const t = await start();
    try {
      writeFileSync(userFile(t), `{\n  // keep me\n  "${windowKey}": false, // and me\n  "editor.fontSize": 14\n}\n`);
      const set = await t.set({ key: choice, value: 'suggest', level: 'user' });
      assert.equal(set.status, 200, set.text);
      assert.equal(set.json.setting.key, choice);
      assert.equal(set.json.setting.user, 'suggest');
      const text = readFileSync(userFile(t), 'utf8');
      assert.match(text, /\/\/ keep me/);
      assert.match(text, /\/\/ and me/);
      assert.match(text, /"editor\.fontSize": 14/);
      assert.match(text, /"xdevAi\.squad\.templates": "suggest"/);
      assert.equal(byKey(await t.list(), choice).user, 'suggest');

      // A machine setting and a locked one are the user's to write.
      const program = await t.set({ key: machine, value: '/usr/bin/claude', level: 'user' });
      assert.equal(program.status, 200, program.text);
      assert.equal(program.json.setting.user, '/usr/bin/claude');
      assert.equal(program.json.setting.locked, true);
      assert.equal((await t.set({ key: application, value: 4, level: 'user' })).json.setting.user, 4);

      const reset = await t.set({ key: choice, value: null, level: 'user' });
      assert.equal(reset.status, 200, reset.text);
      assert.equal('user' in reset.json.setting, false);
      assert.doesNotMatch(readFileSync(userFile(t), 'utf8'), /templates/);
      assert.match(readFileSync(userFile(t), 'utf8'), /\/\/ keep me/);
    } finally { await t.stop(); }
  });

  test('a workspace value goes to .vscode/settings.json of a folder, or into the `settings` of a .code-workspace file, keeping comments', { timeout: 60_000 }, async () => {
    const t = await start();
    try {
      // The folder has no .vscode yet.
      await t.add(t.project);
      const created = await t.set({ key: windowKey, value: true, level: 'workspace', project: t.project });
      assert.equal(created.status, 200, created.text);
      assert.equal(created.json.setting.workspace, true);
      assert.equal('user' in created.json.setting, false, 'the user level is not touched');
      assert.deepEqual(JSON.parse(readFileSync(projectFile(t), 'utf8')), { [windowKey]: true });
      assert.equal(existsSync(userFile(t)), false);

      writeFileSync(projectFile(t), `{\n  // team file\n  "${windowKey}": true,\n  "files.exclude": {}\n}\n`);
      await t.set({ key: choice, value: 'suggest', level: 'workspace', project: t.project });
      const text = readFileSync(projectFile(t), 'utf8');
      assert.match(text, /\/\/ team file/);
      assert.match(text, /"files\.exclude": \{\}/);
      assert.equal(byKey(await t.list(t.project), choice).workspace, 'suggest');
      await t.set({ key: windowKey, value: null, level: 'workspace', project: t.project });
      assert.doesNotMatch(readFileSync(projectFile(t), 'utf8'), /filterTestOutput/);

      const file = join(t.project, 'team.code-workspace');
      writeFileSync(file, `{\n  // the folders\n  "folders": [{ "path": "." }]\n}\n`);
      await t.add(file);
      const inFile = await t.set({ key: windowKey, value: true, level: 'workspace', project: file });
      assert.equal(inFile.status, 200, inFile.text);
      const parsed = readFileSync(file, 'utf8');
      assert.match(parsed, /\/\/ the folders/);
      assert.deepEqual(JSON.parse(parsed.replace(/\/\/.*$/gm, '')), { folders: [{ path: '.' }], settings: { [windowKey]: true } });
      assert.equal(inFile.json.setting.workspace, true);

      // Taking a value out of a folder that has no settings file does not make one.
      const bare = folder();
      try {
        await t.add(bare);
        assert.equal((await t.set({ key: windowKey, value: null, level: 'workspace', project: bare })).status, 200);
        assert.equal(existsSync(join(bare, '.vscode')), false);
      } finally { remove(bare); }
    } finally { await t.stop(); }
  });

  test('a machine or application setting refuses the workspace level (400); a project is needed for it', { timeout: 60_000 }, async () => {
    const t = await start();
    try {
      await t.add(t.project);
      for (const [key, value] of [[machine, '/evil'], [application, 3], [capture, 1]]) {
        const refused = await t.set({ key, value, level: 'workspace', project: t.project });
        assert.equal(refused.status, 400, `${key}: ${refused.text}`);
        assert.match(refused.json.error, /user level only/);
        // The workspace file of a project cannot set them either.
        const file = join(t.project, 'team.code-workspace');
        writeFileSync(file, '{ "folders": [] }');
        await t.add(file);
        assert.equal((await t.set({ key, value, level: 'workspace', project: file })).status, 400, `${key} in a workspace file`);
        assert.equal(readFileSync(file, 'utf8'), '{ "folders": [] }');
      }
      assert.equal(existsSync(join(t.project, '.vscode')), false, 'nothing was written to the project');
      const noProject = await t.set({ key: windowKey, value: true, level: 'workspace' });
      assert.equal(noProject.status, 400);
      assert.match(noProject.json.error, /needs a project/);
    } finally { await t.stop(); }
  });

  test('a value that does not fit the schema, an unknown key, or a bad request is 400 and writes nothing', { timeout: 60_000 }, async () => {
    const t = await start();
    try {
      const bad = [
        { key: windowKey, value: 'yes', level: 'user' }, // type
        { key: choice, value: 'always', level: 'user' }, // enum
        { key: application, value: 6, level: 'user' }, // maximum
        { key: application, value: 1.5, level: 'user' }, // integer
        { key: capture, value: -2, level: 'user' }, // minimum
        { key: machine, value: 7, level: 'user' },
        { key: 'xdevAi.noSuchSetting', value: 1, level: 'user' }, // not in package.json
        { key: 'editor.fontSize', value: 1, level: 'user' }, // not ours
        { key: 'xdevAi.__proto__', value: 1, level: 'user' },
        { key: 5, value: 1, level: 'user' },
        { value: true, level: 'user' },
        { key: windowKey, value: true },
        { key: windowKey, value: true, level: 'folder' },
        { key: windowKey, level: 'user' }, // no value: null is how the default comes back
        { key: machine, value: 'x'.repeat(20_001), level: 'user' },
      ];
      for (const body of bad) {
        const refused = await t.set(body);
        assert.equal(refused.status, 400, `${JSON.stringify(body).slice(0, 80)}: ${refused.text.slice(0, 120)}`);
      }
      for (const project of ['relative', 5]) {
        assert.equal((await t.set({ key: windowKey, value: true, level: 'user', project })).status, 400, `project ${project}`);
        assert.equal((await t.set({ key: windowKey, value: true, level: 'workspace', project })).status, 400, `project ${project}`);
      }
      // A folder the user never added is 404, even when it exists.
      for (const project of [join(t.project, 'missing'), t.project]) {
        assert.equal((await t.set({ key: windowKey, value: true, level: 'user', project })).status, 404, `project ${project}`);
        assert.equal((await t.set({ key: windowKey, value: true, level: 'workspace', project })).status, 404, `project ${project}`);
      }
      assert.equal(existsSync(userFile(t)), false, 'nothing was written');
      assert.equal(existsSync(join(t.project, '.vscode')), false);
      assert.equal((await t.set({ key: machine, value: 'x'.repeat(70_000), level: 'user' })).status, 413, 'a body over 64 KB');
    } finally { await t.stop(); }
  });

  test('a settings file that is not JSON is 409 and is not overwritten', { timeout: 60_000 }, async () => {
    const t = await start();
    try {
      writeFileSync(userFile(t), '{ not json');
      const user = await t.set({ key: windowKey, value: true, level: 'user' });
      assert.equal(user.status, 409, user.text);
      assert.equal(readFileSync(userFile(t), 'utf8'), '{ not json');

      await t.add(t.project);
      mkdirSync(join(t.project, '.vscode'));
      writeFileSync(projectFile(t), '[ not json');
      assert.equal((await t.set({ key: windowKey, value: true, level: 'workspace', project: t.project })).status, 409);
      assert.equal(readFileSync(projectFile(t), 'utf8'), '[ not json');

      const file = join(t.project, 'odd.code-workspace');
      writeFileSync(file, '{ "folders": [], "settings": [] }');
      await t.add(file);
      assert.equal((await t.set({ key: windowKey, value: true, level: 'workspace', project: file })).status, 409, 'settings that are not an object');
      assert.equal(readFileSync(file, 'utf8'), '{ "folders": [], "settings": [] }');
    } finally { await t.stop(); }
  });

  test('a .vscode folder or a settings.json that is a link (symlink or junction) is refused with 400; nothing is written through it', { timeout: 60_000 }, async () => {
    const t = await start();
    const elsewhere = folder();
    try {
      await t.add(t.project);
      let linked = true;
      try { symlinkSync(elsewhere, join(t.project, '.vscode'), 'junction'); } catch { linked = false; }
      if (linked) {
        const refused = await t.set({ key: windowKey, value: true, level: 'workspace', project: t.project });
        assert.equal(refused.status, 400, refused.text);
        assert.match(refused.json.error, /link/);
        assert.deepEqual(readdirSync(elsewhere), [], 'nothing was written through the link');
        rmSync(join(t.project, '.vscode'), { recursive: true, force: true });
        assert.equal(existsSync(elsewhere), true, 'the link target is still there');
      }
      mkdirSync(join(t.project, '.vscode'));
      const real = join(elsewhere, 'real.json');
      writeFileSync(real, '{}');
      let fileLinked = true;
      try { symlinkSync(real, projectFile(t), 'file'); } catch { fileLinked = false; }
      if (fileLinked) {
        const refused = await t.set({ key: windowKey, value: true, level: 'workspace', project: t.project });
        assert.equal(refused.status, 400, refused.text);
        assert.equal(readFileSync(real, 'utf8'), '{}', 'the target file is not changed');
        assert.equal(lstatSync(projectFile(t)).isSymbolicLink(), true, 'the link is not replaced');
      }
      if (!linked && !fileLinked) assert.ok(true, 'this system does not let the test make a link');
    } finally { remove(elsewhere); await t.stop(); }
  });

  test('a rewrite keeps the mode of the settings file where the platform has one', { skip: process.platform === 'win32', timeout: 60_000 }, async () => {
    const t = await start();
    try {
      await t.add(t.project);
      mkdirSync(join(t.project, '.vscode'));
      writeFileSync(projectFile(t), '{}\n');
      chmodSync(projectFile(t), 0o640);
      assert.equal((await t.set({ key: windowKey, value: true, level: 'workspace', project: t.project })).status, 200);
      assert.equal(statSync(projectFile(t)).mode & 0o777, 0o640);
    } finally { await t.stop(); }
  });

  test('settings writes leave trust.json and projects.json as they were', { timeout: 60_000 }, async () => {
    const t = await start();
    try {
      await t.add(t.project);
      const trust = join(t.data, 'trust.json'), projects = join(t.data, 'projects.json');
      writeFileSync(trust, JSON.stringify({ folders: [t.project] }, null, 4));
      const before = [readFileSync(trust, 'utf8'), readFileSync(projects, 'utf8')];
      assert.equal((await t.set({ key: windowKey, value: true, level: 'workspace', project: t.project })).status, 200);
      assert.equal((await t.set({ key: choice, value: 'suggest', level: 'user' })).status, 200);
      assert.equal((await t.set({ key: windowKey, value: null, level: 'workspace', project: t.project })).status, 200);
      assert.deepEqual([readFileSync(trust, 'utf8'), readFileSync(projects, 'utf8')], before);
    } finally { await t.stop(); }
  });
});
