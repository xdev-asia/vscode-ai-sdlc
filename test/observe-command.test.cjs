const assert = require('node:assert/strict');
const { execFileSync } = require('node:child_process');
const { cpSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, renameSync, rmSync, writeFileSync } = require('node:fs');
const http = require('node:http');
const Module = require('node:module');
const { tmpdir } = require('node:os');
const { basename, join } = require('node:path');
const { setTimeout: wait } = require('node:timers/promises');
const { test } = require('node:test');
const { createBackup, restoreBackup } = require('../server/backup.cjs');
const { createOps } = require('../server/ops-server.cjs');
const squadApproveAll = require('../dist/squad-approve-all.js');
const { ApproveSnapshots, offerSourceOf, refOf } = squadApproveAll;
const { defaultSkills } = require('../dist/default-skills.js');
const { artifactHash, noteHash } = require('../dist/observe-library.js');
const { ObserveTurn } = require('../dist/observe-turn.js');
const { SquadArtifacts } = require('../dist/squad-artifacts.js');
const { SquadCustomizations } = require('../dist/squad-customizations.js');
const { SquadMemory } = require('../dist/squad-memory.js');
const { FileMemento } = require('../dist/squad-state.js');

const password = 'correct horse 1';

/**
 * One VS Code for every machine of a test: `current` is the machine whose window is in front, and each machine has
 * its own settings, folder, commands, and answers to the questions VS Code would ask.
 */
let current;
const vscode = {
  ConfigurationTarget: { Global: 1, Workspace: 2 },
  ProgressLocation: { Notification: 15 },
  Uri: { parse: value => ({ toString: () => value }) },
  env: { openExternal: async uri => { const window = current; window.opened.push(uri.toString()); await window.onOpen?.(uri.toString()); return true; } },
  workspace: {
    get isTrusted() { return current.trusted; },
    get workspaceFolders() { return [{ name: basename(current.folder), uri: { scheme: 'file', fsPath: current.folder } }]; },
    getConfiguration: section => {
      const machine = current;
      return {
        get: (key, fallback) => machine.settings[`${section}.${key}`] ?? fallback,
        inspect: key => ({ key: `${section}.${key}`, defaultValue: machine.staleSettings ? undefined : '' }),
        update: async (key, value) => {
          machine.settings[`${section}.${key}`] = value;
          for (const listener of machine.listeners) listener({ affectsConfiguration: name => `${section}.${key}` === name || `${section}.${key}`.startsWith(`${name}.`) });
        }
      };
    },
    onDidChangeConfiguration: listener => {
      const { listeners } = current;
      listeners.add(listener);
      return { dispose: () => listeners.delete(listener) };
    }
  },
  window: {
    showInputBox: async options => current.ask('input', options),
    showQuickPick: async (items, options) => current.ask('pick', options, items),
    showWarningMessage: async (message, ...rest) => current.ask('warning', { message, detail: rest[0]?.detail }, rest.filter(item => typeof item === 'string')),
    showInformationMessage: async (message, ...rest) => current.ask('information', { message }, rest),
    showErrorMessage: async message => current.ask('error', { message }),
    withProgress: async (_options, task) => task()
  },
  commands: {
    registerCommand: (name, run) => { current.commands.set(name, run); return { dispose() {} }; },
    executeCommand: async (name, ...args) => current.commands.get(name)?.(...args)
  }
};
const originalLoad = Module._load;
Module._load = function (name, ...args) {
  return name === 'vscode' ? vscode : originalLoad.call(this, name, ...args);
};
const { registerObserve } = require('../dist/observe-command.js');

function memento() {
  const values = new Map();
  return { values, get: key => values.get(key), update: async (key, value) => { value === undefined ? values.delete(key) : values.set(key, value); } };
}

async function site(t) {
  const root = mkdtempSync(join(tmpdir(), 'xdev-observe-'));
  const open = name => createOps({ dataDir: join(root, name), scryptN: 1024, log: () => {} });
  let ops = open('server');
  // A test may answer a request in place of the server: `intercept` returns true when it did.
  let intercept;
  const server = http.createServer((request, response) => intercept?.(request, response) || ops.handle(request, response));
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
  const base = `http://127.0.0.1:${server.address().port}`;
  const machines = [];
  t.after(async () => {
    for (const machine of machines) for (const item of machine.context.subscriptions) item.dispose();
    ops.close();
    server.closeAllConnections();
    await new Promise(resolve => server.close(resolve));
    rmSync(root, { recursive: true, force: true, maxRetries: 10, retryDelay: 200 });
  });
  await ops.createUser({ username: 'admin', name: 'Admin', role: 'Admin', password });
  let cookie = '';
  const page = async (path, body, method) => {
    const response = await fetch(base + path, {
      method: method ?? (body ? 'POST' : 'GET'), headers: { 'X-Requested-With': 'xdev-ops', ...(body ? { 'Content-Type': 'application/json' } : {}), ...(cookie ? { Cookie: cookie } : {}) },
      body: body ? JSON.stringify(body) : undefined
    });
    cookie = response.headers.get('set-cookie')?.split(';')[0] ?? cookie;
    return response.json();
  };
  await page('/api/login', { username: 'admin', password });

  /** A member's machine: its own account on the web, token, clone of the project, and xDev AI window. */
  /** With `like`, another host of that machine's person on the same computer: it has the same files, and its own state and token. */
  const machine = async (name, like) => {
    if (!like) await page('/api/admin/users', { username: name, name: name.toUpperCase(), role: 'Member', password });
    const made = await page('/api/admin/machines', { label: `${name}-pc`, owner: like?.name ?? name });
    // Clones of one repository share its name; without a remote, the name is what makes them one project.
    const home = like?.name ?? name, folder = join(root, home, 'shop-api');
    mkdirSync(folder, { recursive: true });
    const storage = like?.storage ?? memento(), secrets = new Map(), asked = [], audited = [];
    const squad = {
      runs: [], busyRuns: [], activity: undefined, refreshed: [],
      snapshot() { return { runs: this.runs, busyRuns: this.busyRuns, workflow: this.workflow, plan: this.plan, approver: this.approver }; },
      currentStep: () => 0,
      stepActivity: async () => squad.activity,
      workflowReport: () => '# Report',
      customizations: new SquadCustomizations(storage), memory: new SquadMemory(storage), artifacts: new SquadArtifacts(join(root, home, 'artifacts'))
    };
    squad.delivery = { skillsChanged: async () => { squad.refreshed.push('skills'); }, refresh: async () => { squad.refreshed.push('view'); } };
    // What approve-all asks of the window: its snapshots, the source its list is made from, and the call that closes confirmations.
    squad.approveSnapshots = new ApproveSnapshots();
    squad.batches = [];
    squad.batchApplied = results => { squad.batches.push(results); };
    squad.pendingSource = () => ({ ...offerSourceOf(squad), maxParallel: 3, working: squad.busyRuns.length });
    const self = {
      name, id: made.machine.id, token: made.token, folder, storage, artifacts: join(root, home, 'artifacts'), trusted: true, settings: {}, listeners: new Set(), commands: new Map(), opened: [], asked, audited, squad, answers: {},
      ask(kind, options, items) {
        asked.push({ kind, ...options });
        const answer = self.answers[kind];
        return typeof answer === 'function' ? answer(options, items) : answer;
      },
      context: {
        subscriptions: [], extension: { packageJSON: { version: '0.38.0' } }, workspaceState: memento(), globalStorageUri: { fsPath: join(root, home, 'storage') },
        secrets: { get: async key => secrets.get(key), store: async (key, value) => { secrets.set(key, value); }, delete: async key => { secrets.delete(key); } }
      },
      secrets,
      /** Runs something as this machine's window. */
      async as(task) {
        current = self;
        return task();
      },
      /** Connects as a user would: `way` is how the machine signs in, 'token' (pasted) or 'browser'. */
      connect(extras = ['activity', 'documents', 'library'], way = 'token') {
        self.answers = {
          input: options => /address/.test(options.title) ? base : self.token,
          pick: (options, items) => options.canPickMany ? items.filter(item => extras.includes(item.key)) : items.find(item => item.way === way),
          warning: (_options, buttons) => buttons[0]
        };
        return self.as(() => vscode.commands.executeCommand('xdevAi.observe.connect'));
      }
    };
    machines.push(self);
    current = self;
    const audits = new Date().toISOString();
    registerObserve(self.context, squad, { read: async () => [{ at: audits, source: 'user', action: 'squad_send', ok: true, details: { prompt: 'private' } }], record: async (...entry) => { audited.push(entry); } },
      async () => ({
        accounts: [{ name: 'Max', provider: 'Claude Code', plan: 'max', state: 'ok', windows: [{ label: '5h', usedPercent: 10 }] }],
        runs: squad.runs.map(item => ({ id: item.id, title: item.prompt, state: squad.busyRuns.includes(item.id) ? 'working' : 'waiting' }))
      }), async () => typeof self.knowledge === 'function' ? self.knowledge() : self.knowledge);
    return self;
  };
  /** Another person's browser, signed in. */
  const person = async username => {
    let jar = '';
    const call = async (path, body) => {
      const response = await fetch(base + path, {
        method: body ? 'POST' : 'GET', headers: { 'X-Requested-With': 'xdev-ops', ...(body ? { 'Content-Type': 'application/json' } : {}), ...(jar ? { Cookie: jar } : {}) },
        body: body ? JSON.stringify(body) : undefined
      });
      jar = response.headers.get('set-cookie')?.split(';')[0] ?? jar;
      return { status: response.status, data: await response.json().catch(() => null) };
    };
    await call('/api/login', { username, password });
    return call;
  };
  /** The commands `backup` and `restore`, with the server stopped and started again between them. */
  const file = join(root, 'team.tar.gz');
  const backup = () => createBackup(join(root, 'server'), file);
  const restore = async () => {
    ops.close();
    await restoreBackup(file, join(root, 'restored'));
    ops = open('restored');
  };
  return { base, page, machine, get ops() { return ops; }, handle: (...asked) => ops.handle(...asked), backup, restore, person, answerWith: handler => { intercept = handler; } };
}

const run = (id, title, extra = {}) => ({
  id, request: 'r', prompt: title, time: Date.now() - 60_000, status: 'active', sessions: [],
  steps: [{ role: 'Implement', profile: 'a', brief: 'private brief', status: 'running', model: 'opus', effort: 'high', costUsd: 0.5, tokens: 100, ms: 1000 }], ...extra
});

test('connecting asks for the address, the token, and consent; then the project is sent, and stops when asked', { timeout: 60_000 }, async t => {
  t.mock.timers.enable({ apis: ['setInterval'] });
  const { base, page, machine } = await site(t);
  const a = await machine('linh');
  a.squad.runs = [run('run-1', 'Add /healthz')];

  // Settings alone send nothing: a repository could carry them in .vscode/settings.json.
  Object.assign(a.settings, { 'xdevAi.observe.enabled': true, 'xdevAi.observe.url': base });
  const before = await a.as(() => a.squad.observe.status());
  assert.equal(before.connected, false);
  assert.match(before.reason, /No token is saved/);
  await assert.rejects(a.as(() => a.squad.observe.push()), /No token is saved/);
  assert.equal((await page('/api/state')).runs.length, 0);

  // Declining the consent question saves nothing.
  const pasted = (options, items) => options.canPickMany ? items : items.find(item => item.way === 'token');
  a.answers = { input: options => /address/.test(options.title) ? base : a.token, pick: pasted, warning: () => undefined };
  await a.as(() => vscode.commands.executeCommand('xdevAi.observe.connect'));
  assert.equal(a.secrets.size, 0);
  assert.equal((await a.as(() => a.squad.observe.status())).connected, false);

  // A token the server does not know is reported, not saved.
  a.answers = { input: options => /address/.test(options.title) ? base : `xdo_${'x'.repeat(43)}`, pick: pasted, error: () => undefined };
  await a.as(() => vscode.commands.executeCommand('xdevAi.observe.connect'));
  assert.match(a.asked.at(-1).message, /did not accept this token/);
  assert.equal(a.secrets.size, 0);

  a.asked.length = 0;
  await a.connect(['activity']);
  const consent = a.asked.find(item => item.kind === 'warning');
  assert.match(consent.message, /^Send this project to http:\/\/127\.0\.0\.1/);
  assert.match(consent.detail, /signs this machine in as LINH, machine “linh-pc”/);
  assert.match(consent.detail, /live log of working steps/);
  assert.doesNotMatch(consent.detail, /Squad memory/);
  assert.match(consent.detail, /Never sent: API keys/);
  assert.ok(a.asked.find(item => item.kind === 'input' && /token/.test(item.title)).password, 'the token is typed into a password box');
  assert.deepEqual([a.settings['xdevAi.observe.enabled'], a.settings['xdevAi.observe.activity'], a.settings['xdevAi.observe.documents'], a.settings['xdevAi.observe.library']], [true, true, false, false]);
  assert.deepEqual(a.audited.map(entry => entry[1]), ['observe_connect']);

  const state = await page('/api/state');
  assert.deepEqual(state.runs.map(item => [item.title, item.machine, item.cost]), [['Add /healthz', 'linh-pc', 0.5]]);
  assert.deepEqual(state.projects.map(item => item.name), ['shop-api']);
  assert.ok(!JSON.stringify(state).includes('private'), 'briefs and audit details stay on the machine');

  const status = await a.as(() => a.squad.observe.status());
  assert.equal(status.connected, true);
  assert.deepEqual(status.sends, { liveLog: true, stageDocuments: false, library: false });
  assert.equal(status.lastResult, 'sent');
  assert.ok(!JSON.stringify(status).includes(a.token), 'the status never shows the token');
  await assert.rejects(a.as(() => a.squad.observe.syncLibrary()), /library is not shared/);

  // A teammate commits the setting that shares the library: on this computer, where it was not agreed to, nothing changes.
  a.settings['xdevAi.observe.library'] = true;
  a.settings['xdevAi.observe.documents'] = true;
  const widened = await a.as(() => a.squad.observe.status());
  assert.deepEqual(widened.sends, { liveLog: true, stageDocuments: false, library: false });
  assert.deepEqual(widened.notAgreed, ['xdevAi.observe.documents', 'xdevAi.observe.library']);
  await assert.rejects(a.as(() => a.squad.observe.syncLibrary()), /library is not shared/);
  // And a setting that points somewhere else sends nothing there: the token belongs to the address it was typed for.
  a.settings['xdevAi.observe.url'] = 'https://elsewhere.example';
  assert.match((await a.as(() => a.squad.observe.status())).reason, /No token is saved for this address/);
  Object.assign(a.settings, { 'xdevAi.observe.url': base, 'xdevAi.observe.library': false, 'xdevAi.observe.documents': false });

  // While a step works and its log is shared, each look sends the new lines; a quiet window waits for its interval.
  a.squad.busyRuns = ['run-1'];
  a.squad.activity = { source: 'live', since: Date.now() - 30_000, step: 0, role: 'Implement', counts: { reads: 1, edits: 0, commands: 1, problems: 0 }, total: 2, items: [
    { n: 1, kind: 'read', text: 'src/app.ts', time: Date.now() - 20_000 }, { n: 2, kind: 'run', text: 'curl -H "Authorization: Bearer abcdef0123456789" https://x', time: Date.now() - 10_000 }
  ] };
  current = a;
  t.mock.timers.tick(5_000);
  let live;
  // The bound is a time, not a count of looks: a loaded machine takes longer for each, and only a wait that never ends should fail.
  for (const end = Date.now() + 30_000; !live && Date.now() < end;) {
    await wait(20);
    live = (await page('/api/state')).runs[0].live;
  }
  const lines = live.tail.filter(item => item.k !== 'step').map(item => [item.k, item.x]);
  assert.deepEqual(lines[0], ['read', 'src/app.ts']);
  assert.match(lines[1][1], /^curl -H "Authorization: \*\*\*.*https:\/\/x$/);
  assert.ok(!lines[1][1].includes('abcdef0123456789'), 'a token in a command is hidden before it leaves the machine');

  // The token of a machine the admin revoked is refused: the user is told once, and nothing more is sent.
  await page(`/api/admin/machines/${a.id}`, undefined, 'DELETE');
  a.asked.length = 0;
  a.answers = {};
  await assert.rejects(a.as(() => a.squad.observe.push()), /did not accept the token/);
  await assert.rejects(a.as(() => a.squad.observe.push()), /did not accept the token/);
  assert.equal(a.asked.filter(item => item.kind === 'warning' && /no longer accepts/.test(item.message)).length, 1);

  await a.as(() => vscode.commands.executeCommand('xdevAi.observe.disconnect'));
  assert.equal(a.settings['xdevAi.observe.enabled'], false);
  assert.equal((await a.as(() => a.squad.observe.status())).connected, false);
});

test('a window that opened before an update is asked to reload, and nothing is saved or sent', { timeout: 60_000 }, async t => {
  const { base, page, machine } = await site(t);
  const a = await machine('linh');
  a.squad.runs = [run('run-1', 'Add /healthz')];
  a.staleSettings = true;
  a.commands.set('workbench.action.reloadWindow', () => { a.reloaded = true; });

  await a.connect();
  assert.deepEqual(a.asked.map(item => item.kind), ['warning'], 'the address and the token are not asked for');
  assert.match(a.asked[0].message, /Reload this window/);
  assert.match(a.asked[0].detail, /updated after this window opened/);
  assert.equal(a.reloaded, true);
  assert.equal(a.secrets.size, 0);
  assert.deepEqual(a.settings, {});
  assert.equal(a.audited.length, 0);
  assert.equal((await page('/api/state')).runs.length, 0);

  // After the reload VS Code knows the settings, and connecting goes on as usual.
  a.staleSettings = false;
  await a.connect();
  assert.equal(a.settings['xdevAi.observe.enabled'], true);
  assert.equal((await page('/api/state')).runs.length, 1);
});

test('a machine signs in with the browser, without a token typed, and a change is sent on the next look', { timeout: 60_000 }, async t => {
  t.mock.timers.enable({ apis: ['setInterval'] });
  const { base, page, machine } = await site(t);
  const a = await machine('linh');
  a.squad.runs = [run('run-1', 'Add /healthz')];
  // The person looks at the request on the web and allows it; here the admin's page does.
  let shown;
  a.onOpen = async url => {
    const code = new URL(url).searchParams.get('connect');
    shown = await page(`/api/connect/request?code=${code}`);
    await page('/api/connect/answer', { code, allow: true });
  };
  await a.connect(['activity'], 'browser');
  assert.ok(a.opened[0].startsWith(`${base}/?connect=`), 'the browser opens the operations web with the code');
  assert.equal(shown.label, require('node:os').hostname().slice(0, 40), 'the machine names itself');
  assert.ok(!a.asked.some(item => item.kind === 'input' && /token/.test(item.title)), 'no token is typed');
  assert.match(a.asked.find(item => item.kind === 'warning').detail, /signs this machine in as Admin, machine/);
  const saved = JSON.parse(a.secrets.get('xdevAi.observe.connection'));
  assert.match(saved.token, /^xdo_[A-Za-z0-9_-]{43}$/);
  assert.notEqual(saved.token, a.token, 'the token came from the web, not from the one the admin issued by hand');
  const status = await a.as(() => a.squad.observe.status());
  assert.deepEqual([status.connected, status.lastResult], [true, 'sent']);
  assert.ok(!JSON.stringify(status).includes(saved.token));
  assert.deepEqual((await page('/api/state')).runs.map(item => [item.title, item.machine, item.cost]), [['Add /healthz', shown.label, 0.5]]);

  // A step that used more is on the web after the next look, a second later, not after the interval.
  a.squad.runs[0].steps[0].costUsd = 0.75;
  current = a;
  t.mock.timers.tick(1_000);
  let cost;
  for (const end = Date.now() + 30_000; cost !== 0.75 && Date.now() < end;) {
    await wait(20);
    cost = (await page('/api/state')).runs[0].cost;
  }
  assert.equal(cost, 0.75);

  // A request the person refuses saves nothing.
  const b = await machine('khoa');
  b.onOpen = async url => { await page('/api/connect/answer', { code: new URL(url).searchParams.get('connect'), allow: false }); };
  await b.connect([], 'browser');
  assert.match(b.asked.at(-1).message, /refused on the operations web/);
  assert.equal(b.secrets.size, 0);
  assert.equal((await b.as(() => b.squad.observe.status())).connected, false);
});

test('the library goes up from one machine and comes down on another, with removals and conflicts', { timeout: 60_000 }, async t => {
  t.mock.timers.enable({ apis: ['setInterval'] });
  const { page, machine } = await site(t);
  const a = await machine('linh'), b = await machine('khoa');
  for (const one of [a, b]) await one.squad.customizations.addDefaults(defaultSkills);
  await a.squad.customizations.saveSkill({ name: 'API rules', description: 'Always', instructions: 'Use problem+json.', enabled: true });
  await a.squad.memory.add(['Use pnpm, not npm.'], 'You');
  await a.squad.artifacts.save({ name: 'Design', kind: 'markdown', description: 'The design', content: '# Design v1' }, 'Linh');
  await b.squad.customizations.saveSkill({ name: 'Khoa style', instructions: 'Tabs.', enabled: true });
  await b.squad.memory.add(['use  PNPM, not npm.', 'Node 24 only.'], 'You');

  await a.connect();
  const shelf = async () => (await page('/api/library')).projects[0];
  assert.deepEqual((await shelf()).skills.map(item => item.name).sort(), ['API rules', 'Tasks: Spec Kit', 'Tasks: Superpowers plan']);
  assert.deepEqual((await shelf()).memory.map(item => item.text), ['Use pnpm, not npm.']);
  assert.deepEqual((await shelf()).artifacts.map(item => [item.name, item.by]), [['Design', 'LINH']]);

  await b.connect();
  const names = one => one.squad.customizations.read().skills.map(item => item.name).sort();
  assert.deepEqual(names(b), ['API rules', 'Khoa style', 'Tasks: Spec Kit', 'Tasks: Superpowers plan']);
  assert.equal(b.squad.customizations.read().skills.find(item => item.name === 'API rules').enabled, true);
  assert.deepEqual(b.squad.memory.read().map(item => item.text).sort(), ['Node 24 only.', 'use PNPM, not npm.'], 'a note both wrote is not doubled');
  const copy = await b.squad.artifacts.read('Design');
  assert.deepEqual([copy.content, copy.kind, copy.description, copy.author], ['# Design v1', 'markdown', 'The design', 'LINH']);
  assert.ok(b.squad.refreshed.includes('skills'), 'the accounts get the new skills');
  assert.deepEqual(b.audited.at(-1).slice(0, 3), ['team', 'observe_library_sync', true]);

  const sync = one => one.as(() => one.squad.observe.syncLibrary());
  assert.deepEqual(await sync(b), { sent: 0, received: 0, removed: 0, conflicts: 0, summary: 'In step with the operations web' });
  const first = await sync(a);
  assert.deepEqual([first.sent, first.received, first.removed], [0, 2, 0]);
  assert.deepEqual(names(a), ['API rules', 'Khoa style', 'Tasks: Spec Kit', 'Tasks: Superpowers plan']);
  assert.deepEqual(a.squad.memory.read().map(item => item.text).sort(), ['Node 24 only.', 'Use pnpm, not npm.']);
  assert.equal((await sync(a)).summary, 'In step with the operations web');

  // Linh changes the document and a skill; Khoa deletes a skill and a note. Each change reaches the other machine.
  await a.squad.artifacts.save({ name: 'Design', kind: 'markdown', description: 'The design', content: '# Design v2' }, 'Linh');
  const rules = a.squad.customizations.read().skills.find(item => item.name === 'API rules');
  await a.squad.customizations.saveSkill({ ...rules, instructions: 'Use problem+json. Paginate with cursors.' });
  await sync(a);
  await b.squad.customizations.removeSkill(b.squad.customizations.read().skills.find(item => item.name === 'Khoa style').id);
  await b.squad.memory.remove(b.squad.memory.read().find(item => item.text === 'Node 24 only.').id);
  const second = await sync(b);
  assert.deepEqual([second.sent, second.received, second.removed], [0, 2, 2]);
  assert.equal((await b.squad.artifacts.read('Design')).content, '# Design v2');
  assert.match(b.squad.customizations.read().skills.find(item => item.name === 'API rules').instructions, /cursors/);
  const third = await sync(a);
  assert.deepEqual([third.sent, third.received, third.removed], [0, 0, 2]);
  assert.deepEqual(names(a), ['API rules', 'Tasks: Spec Kit', 'Tasks: Superpowers plan']);
  assert.deepEqual(a.squad.memory.read().map(item => item.text), ['Use pnpm, not npm.']);

  // Both change the same skill: each keeps their own, and the one who syncs second also gets the other's as a copy that is off.
  const edit = async (one, text) => one.squad.customizations.saveSkill({ ...one.squad.customizations.read().skills.find(item => item.name === 'API rules'), instructions: text });
  await edit(a, 'Linh says.');
  await edit(b, 'Khoa says.');
  await sync(a);
  const clash = await sync(b);
  assert.equal(clash.conflicts, 1);
  assert.match(clash.summary, /1 skill conflict kept as “\(sync copy\)”/);
  assert.deepEqual(b.squad.customizations.read().skills.filter(item => /API rules/.test(item.name)).map(item => [item.name, item.instructions, item.enabled]),
    [['API rules', 'Khoa says.', true], ['API rules (sync copy)', 'Linh says.', false]]);
  assert.ok(!(await shelf()).skills.some(item => /sync copy/.test(item.name)), 'the copy stays on that machine');
  await sync(a);
  assert.equal(a.squad.customizations.read().skills.find(item => item.name === 'API rules').instructions, 'Khoa says.');

  // A server that lost its library is filled again from the machines; nothing is deleted on them.
  const count = names(a).length;
  await page(`/api/admin/projects/${(await shelf()).id}`, undefined, 'DELETE');
  assert.deepEqual((await page('/api/library')).projects.flatMap(item => item.skills), []);
  const refill = await sync(a);
  assert.equal(refill.removed, 0);
  assert.equal(names(a).length, count);
  assert.equal((await shelf()).skills.length, count);
  assert.equal((await shelf()).artifacts.length, 1);
});

/** Two machines that share the document Design and one note, both in step with the site. */
async function shared(t) {
  t.mock.timers.enable({ apis: ['setInterval'] });
  const world = await site(t);
  const a = await world.machine('linh'), b = await world.machine('khoa');
  await a.squad.artifacts.save({ name: 'Design', kind: 'markdown', description: '', content: '# Design v1' }, 'Linh');
  await a.squad.memory.add(['Use pnpm 8.'], 'You');
  await a.connect();
  await b.connect();
  const sync = one => one.as(() => one.squad.observe.syncLibrary());
  const write = (one, content) => one.squad.artifacts.save({ name: 'Design', kind: 'markdown', description: '', content }, one.name);
  const noted = (one, text) => one.squad.memory.edit(one.squad.memory.read().find(item => /^Use pnpm/.test(item.text)).id, { text });
  const documents = async one => Object.fromEntries(await Promise.all((await one.squad.artifacts.list()).map(async item => [item.name, (await one.squad.artifacts.read(item.id)).content])));
  const notes = one => one.squad.memory.read().map(item => item.text).sort();
  /** Once, before the site answers the first request that `matches`: does `task`. */
  const before = (matches, task) => {
    let done = false;
    world.answerWith((request, response) => {
      if (done || !matches(request)) return false;
      done = true;
      void Promise.resolve(task()).then(() => world.handle(request, response));
      return true;
    });
    return () => done;
  };
  return { ...world, a, b, sync, write, noted, documents, notes, before };
}
const sends = request => request.method === 'POST' && request.url === '/api/machine/library';

test('two people change the same document and note: both machines end with both texts, and the summary says so', { timeout: 60_000 }, async t => {
  const { a, b, sync, write, noted, documents, notes } = await shared(t);
  await write(a, '# Design by Linh');
  await noted(a, 'Use pnpm 9.');
  await write(b, '# Design by Khoa');
  await noted(b, 'Use pnpm 10.');
  await sync(a);
  const clash = await sync(b);
  assert.equal(clash.kept, 2);
  assert.match(clash.summary, /2 changed on both sides: the teammate’s text is kept as a copy/);
  // The later text keeps the name, and the copies are here at once: nobody waits for the next round.
  const both = { Design: '# Design by Khoa', 'Design (kept copy)': '# Design by Linh' }, texts = ['Use pnpm 10.', 'Use pnpm 9.'];
  assert.deepEqual([await documents(b), notes(b)], [both, texts]);
  await sync(a);
  assert.deepEqual([await documents(a), notes(a)], [both, texts]);
  for (const one of [a, b]) assert.equal((await sync(one)).summary, 'In step with the operations web', 'no copy of a copy');
});

test('a change of a teammate that lands between the read and the send of a sync is not lost', { timeout: 60_000 }, async t => {
  const { a, b, sync, write, noted, documents, notes, before } = await shared(t);
  await write(b, '# Design by Khoa');
  await noted(b, 'Use pnpm 10.');
  const landed = before(sends, async () => {
    await write(a, '# Design by Linh');
    await noted(a, 'Use pnpm 9.');
    await sync(a);
    current = b;
  });
  await sync(b);
  assert.ok(landed(), 'the change of Linh came while Khoa’s sync was under way');
  await sync(a);
  const both = { Design: '# Design by Khoa', 'Design (kept copy)': '# Design by Linh' }, texts = ['Use pnpm 10.', 'Use pnpm 9.'];
  for (const one of [a, b]) assert.deepEqual([await documents(one), notes(one)], [both, texts], one.name);
});

test('a look that finds nothing new while a person syncs does not change what the person is told', { timeout: 60_000 }, async t => {
  const { a, write, before } = await shared(t);
  const push = () => a.as(() => a.squad.observe.push());
  // The audit entry of the first sync is with the site too: the next look has nothing new.
  await push();
  let last;
  const looked = before(request => request.method === 'GET' && request.url.startsWith('/api/machine/library'), async () => {
    await write(a, '# Design v2');
    current = a;
    t.mock.timers.tick(1_000);
    for (const end = Date.now() + 10_000; last !== 'unchanged' && Date.now() < end; await new Promise(resolve => setTimeout(resolve, 10))) last = (await a.squad.observe.status()).lastResult;
  });
  const { result, library } = await push();
  assert.ok(looked() && library);
  assert.equal(last, 'unchanged', 'the look came while the site was asked for the library');
  assert.equal(result, 'sent');
});

test('a change that lands while something else is sent comes down at the next sync, and is not written over by the old text', { timeout: 60_000 }, async t => {
  const { a, b, sync, write, noted, documents, notes, before } = await shared(t);
  await b.squad.memory.add(['Node 24 only.'], 'You');
  const landed = before(sends, async () => {
    await write(a, '# Design v2');
    await noted(a, 'Use pnpm 9.');
    await sync(a);
    current = b;
  });
  await sync(b);
  assert.ok(landed());
  await sync(b);
  await sync(a);
  for (const one of [a, b]) assert.deepEqual([await documents(one), notes(one)], [{ Design: '# Design v2' }, ['Node 24 only.', 'Use pnpm 9.']], one.name);
});

/** Squad memory of `one` that a setting can keep in a folder, as `xdevAi.memory.folder` does. */
function memoryFolder(t, one) {
  const root = mkdtempSync(join(tmpdir(), 'xdev-observe-memory-')), folder = join(root, 'memory'), files = join(folder, 'squad');
  t.after(() => rmSync(root, { recursive: true, force: true, maxRetries: 5 }));
  mkdirSync(folder);
  let on = false, seen = [];
  one.squad.memory = new SquadMemory(one.storage, {
    folder: () => on ? { status: 'ok', folder, relative: 'docs/memory' } : { status: 'off' }, accountNames: async () => [], seen: { get: () => seen, set: ids => { seen = ids; } }
  });
  return { files, turn: value => { on = value; } };
}

test('turning the memory folder on or off deletes no note of the team', { timeout: 60_000 }, async t => {
  const { a, b, sync, notes } = await shared(t);
  const store = memoryFolder(t, a);
  await a.squad.memory.add(['Node 24 only.', 'Deploys on Monday.'], 'You');
  await sync(a);
  await sync(b);
  const all = ['Deploys on Monday.', 'Node 24 only.', 'Use pnpm 8.'];
  store.turn(true);
  assert.equal((await sync(a)).removed, 0);
  await sync(b);
  assert.deepEqual([notes(a), notes(b)], [all, all]);
  // What changed while the folder was on is not turned back by the notes the editor kept from before.
  await b.squad.memory.remove(b.squad.memory.read().find(({ text }) => text === 'Node 24 only.').id);
  await b.squad.memory.edit(b.squad.memory.read().find(({ text }) => text.startsWith('Deploys')).id, { text: 'Deploys on Friday.' });
  await sync(b);
  await sync(a);
  store.turn(false);
  assert.equal(notes(a).length, 3, 'the editor holds what it held');
  for (const one of [a, b, a]) await sync(one);
  for (const one of [a, b]) assert.deepEqual(notes(one), ['Deploys on Friday.', 'Use pnpm 8.'], one.name);
});

test('files of the memory folder that a branch switch took away are not deleted for the team; a note deleted here is', { timeout: 60_000 }, async t => {
  const { a, b, sync, notes } = await shared(t);
  const store = memoryFolder(t, a), away = `${store.files}-away`;
  store.turn(true);
  await sync(a);
  await a.squad.memory.add(['Node 24 only.', 'Deploys on Monday.'], 'You');
  await sync(a);
  await sync(b);
  const all = notes(b);
  assert.equal(all.length, 3);
  renameSync(store.files, away);
  mkdirSync(store.files);
  for (const one of [a, b, a]) assert.equal((await sync(one)).removed, 0, one.name);
  assert.deepEqual([notes(b), readdirSync(store.files)], [all, []], 'nothing is deleted there, and nothing is written into the other branch');
  // Back on the branch: in step, and a note that a person deletes goes for everyone.
  rmSync(store.files, { recursive: true });
  renameSync(away, store.files);
  assert.equal((await sync(a)).summary, 'In step with the operations web');
  await a.squad.memory.remove(a.squad.memory.read().find(({ text }) => text === 'Node 24 only.').id);
  await sync(a);
  await sync(b);
  assert.deepEqual(notes(b), ['Deploys on Monday.', 'Use pnpm 8.']);
  // Once the person closes the line about them, notes whose files are gone come back from the team.
  rmSync(store.files, { recursive: true });
  mkdirSync(store.files);
  await sync(a);
  a.squad.memory.dismissGone();
  await sync(a);
  await sync(b);
  assert.deepEqual([notes(a), notes(b)], [['Deploys on Monday.', 'Use pnpm 8.'], ['Deploys on Monday.', 'Use pnpm 8.']]);
});

/** A machine whose memory folder is on and in step with the team, and what git does to its files. */
async function inFolder(t, texts) {
  const world = await shared(t), { a, b, sync } = world, store = memoryFolder(t, a);
  store.turn(true);
  await sync(a);
  await a.squad.memory.add(texts, 'You');
  await sync(a);
  await sync(b);
  let count = 0;
  /** Takes a copy of the files as they are, and returns what puts them back; `untracked` leaves the files that came since, as git does. */
  const commit = () => {
    const kept = `${store.files}-${++count}`;
    cpSync(store.files, kept, { recursive: true });
    return untracked => { if (!untracked) rmSync(store.files, { recursive: true }); cpSync(kept, store.files, { recursive: true }); };
  };
  const idOf = (one, start) => one.squad.memory.read().find(({ text }) => text.startsWith(start)).id;
  const change = (one, start, text) => one.squad.memory.edit(idOf(one, start), typeof text === 'string' ? { text } : text);
  const drop = (one, start) => one.squad.memory.remove(idOf(one, start));
  return { ...world, store, commit, idOf, change, drop };
}
const earlierText = /(\d+) notes? (?:has|have) an earlier text here/;

test('older texts that git puts back into the memory folder are not sent, and undo nothing of the team', { timeout: 60_000 }, async t => {
  const { a, b, sync, notes, commit, change, drop } = await inFolder(t, ['Rule 1', 'Rule 2', 'Rule 3', 'Rule 4']);
  const back = commit();
  // The team changes one and deletes one; here a person changes one, and deletes one that no sync has sent yet.
  await change(b, 'Rule 1', 'Rule 1 of Khoa');
  await drop(b, 'Rule 2');
  await sync(b);
  await sync(a);
  await change(a, 'Rule 3', 'Rule 3 of Linh');
  await sync(a);
  await drop(a, 'Rule 4');
  back();
  assert.match((await sync(a)).summary, /3 notes have an earlier text here, as after a branch switch or a stash, and are left as they are/);
  for (const one of [b, a, b]) await sync(one);
  assert.deepEqual(notes(b), ['Rule 1 of Khoa', 'Rule 3 of Linh', 'Rule 4', 'Use pnpm 8.'], 'a deletion that git undid before it was sent is none');
  assert.ok(notes(a).includes('Rule 1') && notes(a).includes('Rule 2'), 'the files of the branch stay as they are');
  // A person who saves the old text in Squad means it. The newer one is kept beside it: nobody saw it here.
  await change(a, 'Rule 3', 'Rule 3');
  await sync(a);
  await sync(b);
  assert.deepEqual(notes(b), ['Rule 1 of Khoa', 'Rule 3', 'Rule 3 of Linh', 'Rule 4', 'Use pnpm 8.']);
  // The command asks whether the others get the team's text.
  a.answers.information = undefined;
  const command = () => a.as(() => vscode.commands.executeCommand('xdevAi.observe.syncLibrary'));
  await command();
  assert.ok(notes(a).includes('Rule 1'), 'nothing without a yes');
  a.answers.information = (_options, buttons) => buttons.find(button => button === 'Take the Team’s Notes');
  await command();
  for (const end = Date.now() + 10_000; !notes(a).includes('Rule 1 of Khoa') && Date.now() < end;) await new Promise(resolve => setTimeout(resolve, 10));
  assert.deepEqual(notes(a), notes(b));
  assert.doesNotMatch((await sync(a)).summary, earlierText);
});

test('a person who goes on from an older text that git put back replaces and deletes nothing newer', { timeout: 60_000 }, async t => {
  const { a, b, sync, notes, store, commit, change, drop } = await inFolder(t, ['Pin me', 'Drop me', 'Type me', 'Mine']);
  const back = commit();
  for (const start of ['Pin me', 'Drop me', 'Type me']) await change(b, start, `${start}, better`);
  await sync(b);
  await sync(a);
  back();
  await sync(a);
  await change(a, 'Pin me', { pinned: true });
  await drop(a, 'Drop me');
  const file = readdirSync(store.files).map(name => join(store.files, name)).find(path => readFileSync(path, 'utf8').includes('Type me'));
  writeFileSync(file, readFileSync(file, 'utf8').replace('Type me', 'Type me by hand'));
  for (const one of [a, b, a, b]) await sync(one);
  const all = ['Drop me, better', 'Mine', 'Pin me', 'Pin me, better', 'Type me by hand', 'Type me, better', 'Use pnpm 8.'];
  for (const one of [a, b]) assert.deepEqual(notes(one), all, one.name);
  // One that was seen as it is goes for everyone, and a change of the present text makes no copy.
  await drop(a, 'Mine');
  await change(a, 'Type me by hand', 'Typed');
  for (const one of [a, b]) await sync(one);
  assert.deepEqual(notes(b), ['Drop me, better', 'Pin me', 'Pin me, better', 'Type me, better', 'Typed', 'Use pnpm 8.']);
});

test('a note that is deleted right after the memory folder is turned off is deleted for the team', { timeout: 60_000 }, async t => {
  const { a, b, sync, notes } = await shared(t), store = memoryFolder(t, a);
  await a.squad.memory.add(['Rule 1', 'Rule 2'], 'You');
  await sync(a);
  await sync(b);
  store.turn(true);
  await a.squad.memory.move();
  await sync(a);
  store.turn(false);
  await a.squad.memory.remove(a.squad.memory.read().find(({ text }) => text === 'Rule 1').id);
  for (const one of [a, b, a]) await sync(one);
  for (const one of [a, b]) assert.deepEqual(notes(one), ['Rule 2', 'Use pnpm 8.'], one.name);
  // It comes back with the folder's files; deleted there too, nothing is left of it.
  store.turn(true);
  for (const one of [a, b]) await sync(one);
  assert.deepEqual(notes(b), ['Rule 2', 'Use pnpm 8.']);
});

test('a person who deletes a text that the team never had gets the text of the team', { timeout: 60_000 }, async t => {
  const { a, b, sync, notes, store, change, drop } = await inFolder(t, ['Rule 1', 'Rule 2']);
  const file = readdirSync(store.files).map(name => join(store.files, name)).find(path => readFileSync(path, 'utf8').includes('Rule 1'));
  await change(b, 'Rule 1', 'Rule 1, better');
  await sync(b);
  await sync(a);
  writeFileSync(file, readFileSync(file, 'utf8').replace('Rule 1, better', 'Rule 1 of a commit'));
  await a.squad.memory.reload();
  await drop(a, 'Rule 1 of a commit');
  // One that was changed here first is deleted: the change began with the text of the team.
  await change(a, 'Rule 2', 'Rule 2, changed');
  await drop(a, 'Rule 2, changed');
  for (const one of [a, b]) await sync(one);
  for (const one of [a, b]) assert.deepEqual(notes(one), ['Rule 1, better', 'Use pnpm 8.'], one.name);
});

test('a note that a person changed on two branches is kept twice, whichever is sent first', { timeout: 60_000 }, async t => {
  const { a, b, sync, notes, commit, change } = await inFolder(t, ['Rule 1']);
  const old = commit();
  await change(a, 'Rule 1', 'Rule 1 on main');
  const main = commit();
  old();
  await a.squad.memory.reload();
  await change(a, 'Rule 1', 'Rule 1 on old');
  await change(a, 'Rule 1 on old', 'Rule 1 on old, again');
  await sync(a);
  main();
  for (const one of [a, b, a, b]) await sync(one);
  for (const one of [a, b]) assert.deepEqual(notes(one), ['Rule 1 on main', 'Rule 1 on old, again', 'Use pnpm 8.'], one.name);
});

test('a text that only the team had earlier, as in a new clone or a commit of someone else, is not sent from the memory folder', { timeout: 60_000 }, async t => {
  const { machine, a, b, sync, notes, store, commit, change, drop } = await inFolder(t, ['Rule 1', 'Rule 2', 'Rule 3']);
  const first = commit();
  await change(b, 'Rule 1', 'Rule 1, second');
  await sync(b);
  await sync(a);
  const second = commit();
  await change(b, 'Rule 1', 'Rule 1, third');
  await drop(b, 'Rule 2');
  await sync(b);
  // A new computer whose clone has the first files.
  first();
  const c = await machine('chi'), clone = memoryFolder(t, c), team = ['Rule 1, third', 'Rule 3', 'Use pnpm 8.'];
  cpSync(store.files, clone.files, { recursive: true });
  clone.turn(true);
  await c.connect();
  assert.equal((await sync(c)).summary.match(earlierText)?.[1], '2');
  for (const one of [b, c, b]) await sync(one);
  assert.deepEqual(notes(b), team);
  // Here the files of the second commit come, which this computer never agreed on after the third text.
  second();
  for (const one of [a, b]) await sync(one);
  assert.deepEqual(notes(b), team);
  // A new note of the clone is sent, and what a person writes there too.
  await c.squad.memory.add(['Rule 5 of Chi'], 'You');
  await change(c, 'Rule 3', 'Rule 3 of Chi');
  await sync(c);
  await sync(b);
  assert.deepEqual(notes(b), ['Rule 1, third', 'Rule 3 of Chi', 'Rule 5 of Chi', 'Use pnpm 8.']);
});

test('older texts of the memory folder are left alone also after the site was restored', { timeout: 60_000 }, async t => {
  const { a, b, sync, notes, backup, restore, commit, change, drop } = await inFolder(t, ['Rule 1', 'Rule 2']);
  const back = commit();
  await change(b, 'Rule 1', 'Rule 1 of Khoa');
  await drop(b, 'Rule 2');
  await sync(b);
  await sync(a);
  await backup();
  await b.squad.memory.add(['Later'], 'You');
  await sync(b);
  await sync(a);
  await restore();
  back();
  for (const one of [a, b, a, b]) await sync(one);
  assert.deepEqual(notes(b), ['Later', 'Rule 1 of Khoa', 'Use pnpm 8.']);
});

test('the same words noted again stay with the team when git puts the old file of them back', { timeout: 60_000 }, async t => {
  const { a, b, sync, notes, commit, drop } = await inFolder(t, ['Rule 2']);
  // Of two files with the same words the older note stays, and the other file is deleted with the next write.
  await a.squad.memory.merge([{ id: 'c0ffee00-0000-4000-8000-000000000001', text: 'Rule 1', source: 'You', pinned: false, time: Date.now() - 3_600_000 }]);
  await sync(a);
  await sync(b);
  const back = commit();
  await drop(b, 'Rule 1');
  await sync(b);
  await sync(a);
  await b.squad.memory.add(['Rule 1'], 'You');
  await sync(b);
  await sync(a);
  back(true);
  await sync(a);
  await a.squad.memory.add(['A new fact'], 'Developer');
  for (const one of [a, b, a, b]) await sync(one);
  assert.deepEqual(notes(b), ['A new fact', 'Rule 1', 'Rule 2', 'Use pnpm 8.']);
});

test('the editor\'s notes that are gone when the memory folder is turned off are not deleted for the team', { timeout: 60_000 }, async t => {
  for (const how of ['the state file was lost', 'the person deleted the local copies']) await t.test(how, async t => {
    const { a, b, sync, notes } = await shared(t), store = memoryFolder(t, a);
    await a.squad.memory.add(['Rule 1', 'Rule 2'], 'You');
    await sync(a);
    await sync(b);
    const all = notes(b);
    store.turn(true);
    await a.squad.memory.move();
    await sync(a);
    if (how.startsWith('the state')) a.storage.values.clear();
    else {
      renameSync(store.files, `${store.files}-away`);
      await a.squad.memory.reload();
      for (const { id } of a.squad.memory.localOnly()) await a.squad.memory.removeLocal(id);
    }
    await sync(a);
    store.turn(false);
    for (const one of [a, b, a]) await sync(one);
    assert.deepEqual([notes(a), notes(b)], [all, all]);
  });
});

test('a sync that fails while it fetches a document remembers what it took, also the first one', { timeout: 60_000 }, async t => {
  const { a, b, machine, sync, notes, noted, answerWith } = await shared(t);
  const failOnce = async one => {
    let failed = false;
    answerWith((request, response) => {
      if (failed || !request.url.startsWith('/api/machine/artifact')) return false;
      failed = true;
      response.destroy();
      return true;
    });
    await assert.rejects(sync(one));
    answerWith(undefined);
  };
  await noted(b, 'Use pnpm 9.');
  await b.squad.artifacts.save({ name: 'Plan', kind: 'markdown', description: '', content: '# Plan' }, 'Khoa');
  await sync(b);
  await failOnce(a);
  assert.deepEqual(notes(a), ['Use pnpm 9.']);
  await noted(b, 'Use pnpm 10.');
  await sync(b);
  assert.equal((await sync(a)).kept, undefined, 'Linh changed nothing: no conflict');
  // A computer that connects, and whose first sync stops there.
  const c = await machine('chi');
  let first = true;
  answerWith((request, response) => {
    if (!first || !request.url.startsWith('/api/machine/artifact')) return false;
    first = false;
    response.destroy();
    return true;
  });
  await c.connect().catch(() => undefined);
  answerWith(undefined);
  assert.ok(!first);
  await noted(b, 'Use pnpm 11.');
  await sync(b);
  for (const one of [c, a, b]) await sync(one);
  for (const one of [a, b, c]) assert.deepEqual(notes(one), ['Use pnpm 11.'], one.name);
});

test('a sync that fails while it sends remembers what it took', { timeout: 60_000 }, async t => {
  const { a, b, sync, notes, noted, answerWith } = await shared(t);
  await a.squad.memory.add(['Going.'], 'You');
  await sync(a);
  await sync(b);
  await noted(b, 'Use pnpm 9.');
  await sync(b);
  await a.squad.memory.add(['Mine.'], 'You');
  await a.squad.memory.remove(a.squad.memory.read().find(({ text }) => text === 'Going.').id);
  let failed = false;
  answerWith((request, response) => {
    if (failed || !sends(request)) return false;
    failed = true;
    response.writeHead(502).end('{}');
    return true;
  });
  await assert.rejects(sync(a));
  answerWith(undefined);
  assert.ok(notes(a).includes('Use pnpm 9.'));
  await noted(b, 'Use pnpm 10.');
  await sync(b);
  assert.equal((await sync(a)).kept, undefined, 'Linh changed nothing: no conflict');
  await sync(b);
  for (const one of [a, b]) assert.deepEqual(notes(one), ['Mine.', 'Use pnpm 10.'], one.name);
});

test('the editor\'s notes from before the memory folder send nothing old when the setting leaves with a branch', { timeout: 60_000 }, async t => {
  const { machine, b, sync, notes } = await shared(t), one = await machine('mai'), store = memoryFolder(t, one);
  await one.squad.memory.add(['Moved 1', 'Moved 2'], 'You');
  store.turn(true);
  await one.squad.memory.merge(one.squad.memory.localOnly());
  await one.connect();
  await sync(b);
  await b.squad.memory.remove(b.squad.memory.read().find(({ text }) => text === 'Moved 1').id);
  await b.squad.memory.edit(b.squad.memory.read().find(({ text }) => text === 'Moved 2').id, { text: 'Moved 2 of Khoa' });
  await sync(b);
  await sync(one);
  store.turn(false);
  for (const each of [one, b, one]) await sync(each);
  for (const each of [one, b]) assert.deepEqual(notes(each), ['Moved 2 of Khoa', 'Use pnpm 8.'], each.name);
});

test('a machine whose own data was lost takes the library of the team, and empties it for no one', { timeout: 60_000 }, async t => {
  const { a, b, sync, notes, documents } = await shared(t);
  await a.squad.memory.add(['Node 24 only.', 'Deploys on Monday.'], 'You');
  await a.squad.customizations.saveSkill({ name: 'Release', description: '', instructions: 'Tag it.', enabled: true });
  await sync(a);
  await sync(b);
  const all = notes(b);
  // The state file of the project is gone or cut: no skill and no note is read any more. The documents and what was agreed on are other files.
  a.storage.values.clear();
  a.squad.customizations = new SquadCustomizations(a.storage);
  assert.equal((await sync(a)).removed, 0);
  await sync(b);
  assert.deepEqual([notes(a), notes(b)], [all, all]);
  assert.equal(a.squad.customizations.read().skills.find(({ name }) => name === 'Release')?.instructions, 'Tag it.');
  // The list of documents is damaged.
  writeFileSync(join(a.artifacts, 'index.json'), '[{"id":');
  assert.equal((await sync(a)).removed, 0);
  await sync(b);
  for (const one of [a, b]) assert.deepEqual(await documents(one), { Design: '# Design v1' }, one.name);
});

test('the last note and document of a small library can be deleted, and a note deleted during the sync that brings it stays deleted', { timeout: 60_000 }, async t => {
  const { a, b, sync, notes, documents, answerWith, handle } = await shared(t);
  await a.squad.memory.add(['Node 24 only.'], 'You');
  await sync(a);
  // Khoa deletes the note when it is here already and the sync has not ended.
  await b.squad.memory.add(['Mine to send.'], 'You');
  let deleted = false;
  answerWith((request, response) => {
    if (deleted || !sends(request)) return false;
    deleted = true;
    void b.squad.memory.remove(b.squad.memory.read().find(({ text }) => text === 'Node 24 only.').id).then(() => handle(request, response));
    return true;
  });
  await sync(b);
  assert.ok(deleted);
  answerWith(undefined);
  for (const one of [b, a, b]) await sync(one);
  for (const one of [a, b]) assert.deepEqual(notes(one), ['Mine to send.', 'Use pnpm 8.'], one.name);
  await a.squad.memory.remove(a.squad.memory.read()[0].id);
  await sync(a);
  await a.squad.memory.remove(a.squad.memory.read()[0].id);
  await a.squad.artifacts.remove('Design');
  await sync(b);
  for (const one of [a, b, a, b]) await sync(one);
  for (const one of [a, b]) assert.deepEqual([notes(one), await documents(one)], [[], {}], one.name);
});

test('a project whose repository moved to another address starts anew there: nothing is deleted here', { timeout: 60_000 }, async t => {
  const { a, b, sync, notes, documents, page } = await shared(t);
  const git = (one, ...args) => execFileSync('git', args, { cwd: one.folder, stdio: 'pipe' });
  for (const one of [a, b]) git(one, 'init', '--quiet');
  git(b, 'remote', 'add', 'origin', 'https://gitlab.example.com/acme/shop-api.git');
  await sync(a);
  t.mock.method(Date, 'now', (real => () => real() + 11 * 60_000)(Date.now));
  // Others work at the new address already, and it has seen more changes than the old one.
  await b.squad.memory.remove(b.squad.memory.read()[0]?.id);
  await b.squad.artifacts.remove('Design').catch(() => {});
  for (let index = 0; index < 5; index++) {
    await b.squad.memory.add([`Note ${index} at the new address`], 'You');
    await sync(b);
  }
  git(a, 'remote', 'add', 'origin', 'https://gitlab.example.com/acme/shop-api.git');
  assert.equal((await sync(a)).removed, 0);
  assert.equal(notes(a).length, 6);
  assert.deepEqual(await documents(a), { Design: '# Design v1' });
  assert.equal((await page('/api/library')).projects.length, 2);
});

test('two hosts of one computer that sync at the same moment undo nothing of each other', { timeout: 60_000 }, async t => {
  const { a, machine, sync, answerWith, handle } = await shared(t), other = await machine('linh-web', a);
  await other.connect();
  const skills = one => one.squad.customizations.read().skills.map(({ name, instructions }) => [name, instructions]);
  const save = instructions => a.squad.customizations.saveSkill({ id: a.squad.customizations.read().skills.find(({ name }) => name === 'Release')?.id, name: 'Release', description: '', instructions, enabled: true });
  await save('v1');
  await a.squad.customizations.saveSkill({ name: 'Old', description: '', instructions: 'x', enabled: true });
  await sync(a);
  await sync(other);
  await save('v2');
  await a.squad.customizations.removeSkill(a.squad.customizations.read().skills.find(({ name }) => name === 'Old').id);
  // The answer that one of them waits for was made before the sync of the other one, and arrives after it.
  let held = false;
  answerWith((request, response) => {
    if (held || request.method !== 'GET' || !request.url.startsWith('/api/machine/library')) return false;
    held = true;
    const end = response.end.bind(response);
    response.end = (...args) => { void sync(other).then(() => { current = a; end(...args); }); return response; };
    handle(request, response);
    return true;
  });
  await sync(a);
  assert.ok(held);
  assert.deepEqual(skills(a), [['Release', 'v2']]);
  for (const one of [a, other]) assert.equal((await sync(one)).summary, 'In step with the operations web', one.name);
  assert.deepEqual(skills(a), [['Release', 'v2']]);
});

test('the summary says what a sync could not finish: a skill that was overtaken, and documents with no room here', { timeout: 60_000 }, async t => {
  const { a, b, sync, answerWith, handle } = await shared(t);
  const save = (one, instructions) => one.squad.customizations.saveSkill({ id: one.squad.customizations.read().skills[0]?.id, name: 'API rules', description: '', instructions, enabled: true });
  await save(a, 'v1');
  await sync(a);
  await sync(b);
  await save(a, 'Linh says.');
  await save(b, 'Khoa says.');
  let gets = 0, landed = false;
  answerWith((request, response) => {
    if (sends(request) && !landed) {
      landed = true;
      void sync(a).then(() => { current = b; handle(request, response); });
      return true;
    }
    if (landed && current === b && request.method === 'GET' && request.url.startsWith('/api/machine/library') && ++gets === 1) {
      response.writeHead(502).end('{}');
      return true;
    }
    return false;
  });
  const cut = await sync(b);
  assert.match(cut.summary, /1 skill a teammate changed at the same moment: the next sync goes on/);
  answerWith(undefined);
  assert.equal((await sync(b)).conflicts, 1);

  // A project keeps 100 documents: those with no room are named once, and not fetched at each sync.
  for (let index = 0; index < 99; index++) await a.squad.artifacts.save({ name: `Doc ${index}`, kind: 'text', content: `t${index}` }, 'Linh');
  await sync(a);
  for (let index = 0; index < 12; index++) await b.squad.artifacts.saveDigest({ name: `Digest: spec ${index} (abcdef0${index % 10})`, content: 'd' });
  let fetched = 0;
  answerWith(request => { if (request.url.startsWith('/api/machine/artifact')) fetched++; return false; });
  assert.match((await sync(b)).summary, /12 documents of the team do not fit here/);
  assert.equal(fetched, 87);
  assert.match((await sync(b)).summary, /12 documents of the team do not fit here/);
  assert.equal(fetched, 87);
});

test('a sync that left a copy asks nothing more after a disconnect', { timeout: 60_000 }, async t => {
  const { a, b, sync, noted, answerWith, handle } = await shared(t);
  await sync(b);
  await noted(a, 'Use pnpm 9.');
  await noted(b, 'Use pnpm 10.');
  await sync(b);
  let off = false;
  const asked = [];
  answerWith((request, response) => {
    if (off) asked.push(`${request.method} ${request.url.split('?')[0]}`);
    if (!sends(request) || off) return false;
    const end = response.end.bind(response);
    response.end = (...args) => { void a.as(() => vscode.commands.executeCommand('xdevAi.observe.disconnect')).then(() => { off = true; end(...args); }); return response; };
    handle(request, response);
    return true;
  });
  await sync(a).catch(() => {});
  assert.ok(off);
  assert.deepEqual(asked, []);
});

test('two people who change the same skill and sync at the same moment keep both texts', { timeout: 60_000 }, async t => {
  const { a, b, sync, before, page } = await shared(t);
  const skill = (one, instructions) => one.squad.customizations.saveSkill({ id: one.squad.customizations.read().skills.find(item => item.name === 'API rules')?.id, name: 'API rules', description: '', instructions, enabled: true });
  const skills = one => one.squad.customizations.read().skills.map(item => [item.name, item.instructions, item.enabled]);
  await skill(a, 'As agreed.');
  await sync(a);
  await sync(b);
  await skill(a, 'Linh says.');
  await skill(b, 'Khoa says.');
  // Khoa's sync has read the library, and Linh's lands before Khoa's is taken.
  const landed = before(sends, async () => {
    await sync(a);
    current = b;
  });
  const done = await sync(b);
  assert.ok(landed());
  assert.match(done.summary, /1 skill conflict kept as “\(sync copy\)”/);
  assert.deepEqual(skills(b), [['API rules', 'Khoa says.', true], ['API rules (sync copy)', 'Linh says.', false]]);
  assert.deepEqual((await page('/api/library')).projects[0].skills.map(item => [item.name, item.instructions]), [['API rules', 'Khoa says.']]);
  await sync(a);
  assert.deepEqual(skills(a), [['API rules', 'Khoa says.', true]]);
  for (const one of [b, a]) assert.equal((await sync(one)).summary, 'In step with the operations web', one.name);
});

test('a skill that a teammate deletes at the moment this machine changes it stays, as the changed one', { timeout: 60_000 }, async t => {
  const { a, b, sync, before } = await shared(t);
  const save = (one, instructions) => one.squad.customizations.saveSkill({ id: one.squad.customizations.read().skills[0]?.id, name: 'API rules', description: '', instructions, enabled: true });
  await save(a, 'As agreed.');
  await sync(a);
  await sync(b);
  await save(b, 'Khoa says.');
  before(sends, async () => {
    await a.squad.customizations.removeSkill(a.squad.customizations.read().skills[0].id);
    await sync(a);
    current = b;
  });
  await sync(b);
  await sync(a);
  for (const one of [a, b]) assert.deepEqual(one.squad.customizations.read().skills.map(item => [item.name, item.instructions]), [['API rules', 'Khoa says.']], one.name);
});

test('an item that a teammate removes or changes while this machine takes it and sends something else follows the teammate', { timeout: 60_000 }, async t => {
  for (const [what, then] of [['removed', {}], ['changed', { Design: '# Design v3' }]]) {
    await t.test(what, async t => {
      const { a, b, sync, write, documents, before } = await shared(t);
      await write(a, '# Design v2');
      await sync(a);
      await b.squad.memory.add(['Node 24 only.'], 'You');
      // Khoa's sync has taken v2 and is about to send the note.
      const landed = before(sends, async () => {
        if (what === 'removed') await a.squad.artifacts.remove('Design');
        else await write(a, '# Design v3');
        await sync(a);
        current = b;
      });
      await sync(b);
      assert.ok(landed());
      for (const one of [b, a, b]) assert.equal((await sync(one)).kept, undefined, one.name);
      for (const one of [a, b]) assert.deepEqual(await documents(one), then, one.name);
    });
  }
});

test('a machine that joins with a document of the same name keeps the teammates’ text too', { timeout: 60_000 }, async t => {
  t.mock.timers.enable({ apis: ['setInterval'] });
  const { machine } = await site(t);
  const a = await machine('linh'), b = await machine('khoa');
  const save = (one, content) => one.squad.artifacts.save({ name: 'Design', kind: 'markdown', description: '', content }, one.name);
  await save(a, '# Design by Linh');
  await save(b, '# Design by Khoa');
  await a.connect();
  await b.connect();
  await a.as(() => a.squad.observe.syncLibrary());
  for (const one of [a, b]) {
    assert.deepEqual((await one.squad.artifacts.list()).map(item => item.name).sort(), ['Design', 'Design (kept copy)'], one.name);
    assert.equal((await one.squad.artifacts.read('Design (kept copy)')).content, '# Design by Linh');
  }
});

test('a site that was restored is filled again from a machine that was away, however much the others changed since', { timeout: 60_000 }, async t => {
  const { a, b, sync, write, noted, documents, notes, backup, restore } = await shared(t);
  await backup();
  // After the backup Khoa writes, and removes nothing.
  await write(b, '# Design v2 of Khoa');
  await noted(b, 'Use pnpm 9.');
  await b.squad.artifacts.save({ name: 'Plan of Khoa', kind: 'markdown', description: '', content: '# Plan' }, 'Khoa');
  await sync(b);
  await restore();
  // Linh, who never saw that, goes on until the site has counted further than Khoa knows it.
  for (const text of ['One', 'Two', 'Three']) {
    await a.squad.memory.add([`${text} of Linh.`], 'You');
    await sync(a);
  }
  const back = await sync(b);
  assert.equal(back.removed, 0);
  await sync(a);
  const all = { Design: '# Design v2 of Khoa', 'Plan of Khoa': '# Plan' }, said = ['One of Linh.', 'Three of Linh.', 'Two of Linh.', 'Use pnpm 9.'];
  for (const one of [b, a]) assert.deepEqual([await documents(one), notes(one)], [all, said], one.name);
  // From here on it is a site like any other: what someone removes is removed.
  await a.squad.artifacts.remove('Plan of Khoa');
  await sync(a);
  await sync(b);
  assert.deepEqual(await documents(b), { Design: '# Design v2 of Khoa' });
  for (const one of [a, b]) assert.equal((await sync(one)).summary, 'In step with the operations web', one.name);
});

test('after a restore, a text that a teammate wrote since is kept beside the one of the machine that was away', { timeout: 60_000 }, async t => {
  const { a, b, sync, write, noted, documents, notes, backup, restore } = await shared(t);
  await backup();
  await write(b, '# Design v2 of Khoa');
  await noted(b, 'Use pnpm 9.');
  await sync(b);
  await restore();
  await write(a, '# Design v2 of Linh');
  await noted(a, 'Use pnpm 10.');
  await sync(a);
  assert.equal((await sync(b)).kept, 2);
  await sync(a);
  for (const one of [a, b]) {
    assert.deepEqual([await documents(one), notes(one)], [{ Design: '# Design v2 of Khoa', 'Design (kept copy)': '# Design v2 of Linh' }, ['Use pnpm 10.', 'Use pnpm 9.']], one.name);
  }
});

test('an item that a teammate changes while its removal is on the way stays, and comes back here', { timeout: 60_000 }, async t => {
  const { a, b, sync, write, noted, documents, notes, before } = await shared(t);
  const rules = { name: 'API rules', description: '', enabled: true }, skill = one => one.squad.customizations.read().skills.find(item => item.name === rules.name);
  await a.squad.customizations.saveSkill({ ...rules, instructions: 'One' });
  await sync(a);
  await sync(b);
  await a.squad.customizations.removeSkill(skill(a).id);
  await a.squad.artifacts.remove('Design');
  await a.squad.memory.remove(a.squad.memory.read()[0].id);
  const landed = before(sends, async () => {
    await write(b, '# A day of work of Khoa');
    await noted(b, 'Use pnpm 9.');
    await b.squad.customizations.saveSkill({ ...skill(b), instructions: 'Two of Khoa' });
    await sync(b);
    current = a;
  });
  assert.equal((await sync(a)).removed, 0, 'nothing was removed');
  assert.ok(landed());
  await sync(a);
  await sync(b);
  for (const one of [a, b]) assert.deepEqual([await documents(one), notes(one)], [{ Design: '# A day of work of Khoa' }, ['Use pnpm 9.']], one.name);
  for (const one of [a, b]) assert.equal(skill(one)?.instructions, 'Two of Khoa', one.name);
});

test('one name of the site that no address can hold does not end every sync', { timeout: 60_000 }, async t => {
  const { a, b, sync, write, documents, ops } = await shared(t);
  const [shelf] = ops.library.projects.values();
  shelf.artifacts.set('half \ud83d', { ...shelf.artifacts.get('design'), name: 'Half \ud83d' });
  await write(a, '# Design v2');
  await sync(a);
  await sync(b);
  assert.deepEqual(await documents(b), { Design: '# Design v2' });
});

test('a team library that does not fit on a machine loses nothing: what is left out there is no deletion', { timeout: 60_000 }, async t => {
  t.mock.timers.enable({ apis: ['setInterval'] });
  const { machine, page } = await site(t);
  const a = await machine('linh'), b = await machine('khoa');
  const sync = one => one.as(() => one.squad.observe.syncLibrary());
  const skills = (who, count) => Array.from({ length: count }, (_, index) => ({ id: `${who}-${index}`, name: `${who} ${index}`, description: '', instructions: `Do ${index}.`, enabled: true }));
  const mine = (one, who) => one.squad.customizations.read().skills.filter(({ name }) => name.startsWith(who)).length;
  await a.squad.customizations.replaceSkills(skills('Team', 35));
  await b.squad.customizations.replaceSkills([...skills('Team', 1).map(skill => ({ ...skill, instructions: 'Khoa does it so.' })), ...skills('Khoa', 9)]);
  const notes = (one, who, count) => one.squad.memory.merge(Array.from({ length: count }, (_, index) => ({ id: `${who}-${index}`, text: `${who} ${index}`, source: 'You', time: 1_000 + index })));
  await notes(a, 'team', 150);
  await notes(b, 'khoa', 60);
  await a.connect();
  await b.connect();
  const joined = (await b.as(() => b.squad.observe.status())).library.summary;
  assert.match(joined, /5 skills and 10 notes of the team do not fit here/, joined);
  for (let round = 0; round < 2; round++) for (const one of [a, b]) assert.equal((await sync(one)).removed, 0, one.name);
  assert.deepEqual([mine(a, 'Team'), mine(b, 'Khoa'), b.squad.customizations.read().skills.length], [35, 9, 40]);
  assert.equal(a.squad.memory.read().filter(({ id }) => id.startsWith('team')).length, 150);
  assert.equal(b.squad.memory.read().filter(({ id }) => id.startsWith('khoa')).length, 60);
  const shelf = (await page('/api/library')).projects[0];
  assert.equal(shelf.skills.filter(({ name }) => name.startsWith('Team')).length, 35);
  assert.equal(shelf.memory.filter(({ id }) => id.startsWith('team')).length, 150);
  // Once there is room, the rest comes.
  for (const { id, name } of b.squad.customizations.read().skills) if (name.startsWith('Khoa')) await b.squad.customizations.removeSkill(id);
  await sync(b);
  await sync(b);
  assert.equal(b.squad.customizations.read().skills.filter(({ name }) => /^Team \d+$/.test(name)).length, 35);
});

test('a sync under way stops when the project is not to be sent any more: nothing is written here and nothing goes out', { timeout: 60_000 }, async t => {
  const { a, b, sync, write, documents, before, page, answerWith } = await shared(t);
  await write(b, '# Design of Khoa');
  await sync(b);
  const ways = {
    trust: () => { a.trusted = false; return () => { a.trusted = true; }; },
    library: () => { a.settings['xdevAi.observe.library'] = false; return () => { a.settings['xdevAi.observe.library'] = true; }; },
    disconnected: async () => { await a.as(() => vscode.commands.executeCommand('xdevAi.observe.disconnect')); return async () => { await a.connect(); }; }
  };
  for (const [name, stop] of Object.entries(ways)) {
    for (const at of [request => request.method === 'GET' && request.url.startsWith('/api/machine/library'), request => request.url.startsWith('/api/machine/artifact')]) {
      await a.squad.artifacts.save({ name: 'Private', kind: 'text', description: '', content: `not yet ${name}` }, 'Linh');
      let again;
      const stopped = before(at, async () => { again = await stop(); current = a; });
      await assert.rejects(sync(a), /not sent|Trust|turned off|agreed|library/i, name);
      assert.ok(stopped(), name);
      answerWith(undefined);
      assert.ok(!(await page('/api/library')).projects[0].artifacts.some(item => item.name === 'Private'), name);
      assert.equal((await documents(a)).Design, '# Design v1', name);
      // Back on, for the next way; the next sync of this test is stopped again before it sends.
      if (name === 'disconnected') break;
      await again();
    }
  }
});

test('a picture that is put together while the person disconnects is not sent', { timeout: 60_000 }, async t => {
  t.mock.timers.enable({ apis: ['setInterval'] });
  const { machine, page } = await site(t);
  const a = await machine('linh');
  await a.connect(['activity']);
  a.squad.runs = [run('run-2', 'Buy the other company', { status: 'active' })];
  a.squad.busyRuns = ['run-2'];
  // The live log is read while the picture is made: that is when the person disconnects.
  a.squad.stepActivity = async () => { await a.as(() => vscode.commands.executeCommand('xdevAi.observe.disconnect')); return undefined; };
  assert.equal((await a.as(() => a.squad.observe.push())).result, 'waiting');
  assert.ok(!JSON.stringify(await page('/api/state')).includes('Buy the other company'));
});

test('Connect asks again while the notice of the last connection is still open', { timeout: 60_000 }, async t => {
  t.mock.timers.enable({ apis: ['setInterval'] });
  const { machine } = await site(t);
  const a = await machine('linh');
  let open;
  const notice = new Promise(resolve => { open = resolve; });
  const connect = a.connect;
  const connected = connect().then(() => 'done');
  a.answers.information = () => { open(); return new Promise(() => {}); };
  await notice;
  assert.equal(await Promise.race([connected, wait(2_000, 'waits')]), 'done');
  const asked = () => a.asked.filter(({ kind }) => kind === 'input').length, before = asked();
  await connect();
  assert.ok(asked() > before);
});

test('a host whose token is refused gives the turn to the other one, and says what is wrong', { timeout: 60_000 }, async t => {
  t.mock.timers.enable({ apis: ['setInterval'] });
  const { machine, page } = await site(t);
  const a = await machine('linh');
  await a.connect();
  const [name] = readdirSync(join(a.context.globalStorageUri.fsPath, 'squad-state')).filter(item => item.endsWith('.observe.json'));
  const other = new ObserveTurn(join(a.context.globalStorageUri.fsPath, 'squad-state', name), 'The xDev AI page');
  assert.equal(await other.other(), 'VS Code');
  await page(`/api/admin/machines/${a.id}`, undefined, 'DELETE');
  await assert.rejects(a.as(() => a.squad.observe.push()), /did not accept the token/);
  assert.equal(await other.other(), undefined, 'the page goes on at once');
  await assert.rejects(a.as(() => a.squad.observe.push()), /did not accept the token/);
  const line = await a.as(() => a.squad.observe.line());
  assert.equal(line.state, 'problem');
  assert.match(line.text, /no longer accepts this machine’s token/);
  assert.equal(await other.other(), undefined, 'and is not taken back');
});

test('a person who goes from one host of the computer to the other has no conflict with their own changes', { timeout: 60_000 }, async t => {
  const { a, b, sync, write, noted, documents, notes, machine } = await shared(t);
  const rules = { name: 'API rules', description: '', enabled: true, instructions: 'One' };
  const skills = one => one.squad.customizations.read().skills.map(({ name, instructions }) => [name, instructions]);
  await a.squad.customizations.saveSkill(rules);
  await sync(a);
  const page = await machine('linh-page', a);
  await page.connect();
  for (const [host, text] of [[page, 'Two'], [a, 'Three'], [page, 'Four']]) {
    await write(host, `# ${text}`);
    await noted(host, `Use pnpm ${text}.`);
    await host.squad.customizations.saveSkill({ ...host.squad.customizations.read().skills.find(({ name }) => name === rules.name), instructions: text });
    const done = await sync(host);
    assert.deepEqual([done.conflicts, done.kept], [0, undefined], done.summary);
  }
  await sync(b);
  assert.deepEqual([await documents(b), notes(b), skills(b)], [{ Design: '# Four' }, ['Use pnpm Four.'], [['API rules', 'Four']]]);
});

test('with a memory folder, the kept copy of a note is one note everywhere: who deletes or changes it does so for all', { timeout: 60_000 }, async t => {
  const { machine, sync, noted, notes } = await shared(t), a = await machine('mai'), b = await machine('an');
  const root = mkdtempSync(join(tmpdir(), 'xdev-observe-memory-')), values = new Map();
  t.after(() => rmSync(root, { recursive: true, force: true, maxRetries: 5 }));
  b.squad.memory = new SquadMemory({ get: key => values.get(key), update: async (key, value) => { values.set(key, value); } }, {
    folder: () => ({ status: 'ok', folder: join(root, 'memory'), relative: 'docs/memory' }), accountNames: async () => []
  });
  await a.connect();
  await b.connect();
  await noted(a, 'Use pnpm 9.');
  await noted(b, 'Use pnpm 10.');
  await sync(a);
  await sync(b);
  await sync(a);
  for (const one of [a, b]) assert.deepEqual(notes(one), ['Use pnpm 10.', 'Use pnpm 9.'], one.name);
  const copy = one => one.squad.memory.read().find(({ text }) => text.startsWith('Use pnpm 9'))?.id;
  assert.equal(copy(a), copy(b));
  await b.squad.memory.edit(copy(b), { text: 'Use pnpm 9.1.' });
  for (const one of [b, a, b]) await sync(one);
  for (const one of [a, b]) assert.deepEqual(notes(one), ['Use pnpm 10.', 'Use pnpm 9.1.'], one.name);
  await a.squad.memory.remove(copy(a));
  for (const one of [a, b, a]) await sync(one);
  for (const one of [a, b]) assert.deepEqual(notes(one), ['Use pnpm 10.'], one.name);
});

test('the view is drawn again when a setting of the operations web changes', { timeout: 60_000 }, async t => {
  t.mock.timers.enable({ apis: ['setInterval'] });
  const { machine } = await site(t);
  const a = await machine('linh');
  await a.connect();
  const views = () => a.squad.refreshed.filter(item => item === 'view').length, before = views();
  await a.as(() => vscode.workspace.getConfiguration('xdevAi.observe').update('enabled', false));
  assert.equal(views(), before + 1);
  await a.as(() => vscode.workspace.getConfiguration('xdevAi.squad').update('team', true));
  assert.equal(views(), before + 1);
});

test('a change made here while the sync asks is not written over', { timeout: 60_000 }, async t => {
  const { a, b, sync, write, noted, documents, notes, before } = await shared(t);
  await write(a, '# Design by Linh');
  await noted(a, 'Use pnpm 9.');
  await sync(a);
  // Khoa saves while the new text is on its way. The note is taken before the document, so Khoa changes the note after that.
  const landed = before(request => request.url.startsWith('/api/machine/artifact'), () => write(b, '# Design by Khoa'));
  await sync(b);
  assert.ok(landed());
  assert.equal((await documents(b)).Design, '# Design by Khoa');
  await sync(b);
  await sync(a);
  const both = { Design: '# Design by Khoa', 'Design (kept copy)': '# Design by Linh' };
  for (const one of [a, b]) assert.deepEqual([await documents(one), notes(one)], [both, ['Use pnpm 9.']], one.name);
});

test('a text changed here while it is sent is no copy of itself at the next sync', { timeout: 60_000 }, async t => {
  const { a, b, sync, write, documents, before } = await shared(t);
  await write(b, '# Design v2');
  const landed = before(sends, () => write(b, '# Design v3'));
  await sync(b);
  assert.ok(landed());
  await sync(b);
  await sync(a);
  for (const one of [a, b]) assert.deepEqual(await documents(one), { Design: '# Design v3' }, one.name);
});

test('a site restored from an older copy is filled from the machines without a copy of every item', { timeout: 60_000 }, async t => {
  const { a, b, sync, write, noted, documents, notes, answerWith, page } = await shared(t);
  // What the site held before the last changes comes back; its count of changes with it.
  const library = (await page('/api/library')).projects[0];
  await write(a, '# Design v2');
  await noted(a, 'Use pnpm 9.');
  await sync(a);
  await sync(b);
  // What the two machines agreed on with the site, in the file that VS Code and the daemon of a computer share.
  const agreed = one => new FileMemento(join(one.context.globalStorageUri.fsPath, 'squad-state', readdirSync(join(one.context.globalStorageUri.fsPath, 'squad-state')).find(name => name.endsWith('.library.json'))));
  assert.ok(agreed(a).get('xdevAi.observe.library').rev > 1);
  const old = { v: 1, project: { id: library.id, name: library.name }, memory: { upsert: library.memory.map(({ id, text }) => ({ id, text })) }, artifacts: { upsert: [{ name: 'Design', kind: 'markdown', description: '', content: '# Design v1' }] } };
  await fetch(`${a.settings['xdevAi.observe.url']}/api/machine/library`, { method: 'POST', headers: { Authorization: `Bearer ${a.token}`, 'Content-Type': 'application/json' }, body: JSON.stringify(old) });
  for (const one of [a, b]) await agreed(one).update('xdevAi.observe.library', { ...agreed(one).get('xdevAi.observe.library'), rev: 1000 });
  let sent;
  answerWith(request => {
    if (sends(request)) {
      const chunks = [];
      request.on('data', chunk => chunks.push(chunk));
      request.on('end', () => { sent ??= JSON.parse(Buffer.concat(chunks).toString()); });
    }
    return false;
  });
  await sync(a);
  assert.deepEqual([sent.artifacts.upsert.map(({ base }) => base), sent.memory.upsert.map(({ base }) => base)], [[artifactHash('markdown', '', '# Design v1')], [noteHash({ text: library.memory[0].text, pinned: false })]],
    'the old texts are replaced knowingly: nobody changed them');
  await sync(b);
  for (const one of [a, b]) assert.deepEqual([await documents(one), notes(one)], [{ Design: '# Design v2' }, ['Use pnpm 9.']], one.name);
});

test('with a memory folder, a note the library brings with an email address is refused, and the summary says how many and why (check 11)', { timeout: 60_000 }, async t => {
  t.mock.timers.enable({ apis: ['setInterval'] });
  const { machine } = await site(t);
  const a = await machine('linh'), b = await machine('khoa');
  const root = mkdtempSync(join(tmpdir(), 'xdev-observe-memory-'));
  t.after(() => rmSync(root, { recursive: true, force: true, maxRetries: 5 }));
  const folder = join(root, 'docs', 'memory');
  const values = new Map();
  b.squad.memory = new SquadMemory({ get: key => values.get(key), update: async (key, value) => { values.set(key, value); } }, {
    folder: () => ({ status: 'ok', folder, relative: 'docs/memory' }), accountNames: async () => []
  });
  await a.squad.memory.add(['Use pnpm, not npm.', 'Ask jo@corp.com for the key.'], 'You');
  await a.connect();
  await b.connect();
  assert.deepEqual(b.squad.memory.read().map(item => item.text), ['Use pnpm, not npm.']);
  assert.equal(values.size, 0, 'the editor storage is not written');
  // The refused note is not here, so the next sync brings it again and refuses it again.
  const again = await b.as(() => b.squad.observe.syncLibrary());
  assert.equal(again.memoryRefused, 1);
  assert.match(again.summary, /1 memory note refused: an email address/);
  assert.equal(again.summary.includes('jo@corp'), false);
});

test('a teammate’s change that the memory folder refuses here is not written over there by the old text', { timeout: 60_000 }, async t => {
  t.mock.timers.enable({ apis: ['setInterval'] });
  const { machine } = await site(t);
  const a = await machine('linh'), b = await machine('khoa');
  const root = mkdtempSync(join(tmpdir(), 'xdev-observe-memory-'));
  t.after(() => rmSync(root, { recursive: true, force: true, maxRetries: 5 }));
  const values = new Map();
  b.squad.memory = new SquadMemory({ get: key => values.get(key), update: async (key, value) => { values.set(key, value); } }, {
    folder: () => ({ status: 'ok', folder: join(root, 'docs', 'memory'), relative: 'docs/memory' }), accountNames: async () => []
  });
  await a.squad.memory.add(['Ask the team lead for the key.'], 'You');
  await a.connect();
  await b.connect();
  await a.squad.memory.edit(a.squad.memory.read()[0].id, { text: 'Ask jo@corp.com for the key.' });
  const sync = one => one.as(() => one.squad.observe.syncLibrary());
  await sync(a);
  for (let round = 0; round < 2; round++) {
    const answer = await sync(b);
    assert.deepEqual([answer.sent, answer.received, answer.memoryRefused], [0, 0, 1]);
  }
  await sync(a);
  assert.deepEqual(a.squad.memory.read().map(item => item.text), ['Ask jo@corp.com for the key.']);
});

test('what the workspace shares comes down on a machine of any project, and the status names the workspace', { timeout: 60_000 }, async t => {
  t.mock.timers.enable({ apis: ['setInterval'] });
  const { page, machine } = await site(t);
  const a = await machine('linh');
  const rules = { name: 'Conventions', kind: 'markdown', description: 'For every project', content: '# Rules' };
  assert.equal((await page('/api/library/shared', { document: rules })).ok, true);
  // A note of the project, so that the library is never empty: a machine reads an empty one as a server that lost it.
  await a.squad.memory.add(['Use pnpm, not npm.'], 'You');

  await a.connect();
  assert.match(a.asked.find(item => item.kind === 'warning').detail, /signs this machine in as LINH, machine “linh-pc”, into workspace “Workspace”/);
  assert.equal((await a.as(() => a.squad.observe.status())).workspace, 'Workspace');
  const copy = await a.squad.artifacts.read('Conventions');
  assert.deepEqual([copy.content, copy.description, copy.author], ['# Rules', 'For every project', 'Admin']);
  const sync = () => a.as(() => a.squad.observe.syncLibrary());
  const shelves = async () => (({ projects, shared }) => [projects[0].artifacts.map(item => item.name), shared.artifacts.map(item => [item.name, item.version])])(await page('/api/library'));
  assert.equal((await sync()).summary, 'In step with the operations web');
  assert.deepEqual(await shelves(), [[], [['Conventions', 1]]], 'a shared document is not sent back up as the project’s own');

  // Changed on the machine, it becomes the project's own copy; the one the workspace shares stays as it was.
  await a.squad.artifacts.save({ ...rules, content: '# Ours' }, 'Linh');
  assert.equal((await sync()).sent, 1);
  assert.deepEqual(await shelves(), [['Conventions'], [['Conventions', 1]]]);
  assert.equal((await sync()).summary, 'In step with the operations web');

  // Deleted on the machine, the project's copy goes and the shared one comes back.
  await a.squad.artifacts.remove('Conventions');
  await sync();
  await sync();
  assert.equal((await a.squad.artifacts.read('Conventions')).content, '# Rules');
  assert.deepEqual(await shelves(), [[], [['Conventions', 1]]]);

  // Taken back on the web, it leaves the machine.
  assert.equal((await page('/api/library/shared', { remove: { kind: 'artifact', key: 'Conventions' } })).ok, true);
  assert.equal((await sync()).removed, 1);
  assert.deepEqual((await a.squad.artifacts.list()).map(item => item.name), []);
});

test('the list of the knowledge repository goes up with the library; the newer commit is kept and an older clone is told', { timeout: 60_000 }, async t => {
  t.mock.timers.enable({ apis: ['setInterval'] });
  const { page, machine } = await site(t);
  const a = await machine('linh'), b = await machine('khoa');
  const older = 'a'.repeat(40), newer = 'b'.repeat(40);
  const index = (head, recent, titles) => ({ index: {
    remote: 'https://gitlab.example.com/team/kb', branch: 'main', head, headDate: head === newer ? '2026-12-09T10:00:00+07:00' : '2026-12-01T10:00:00+07:00', recent, entry: 'AGENTS.md', total: titles.length,
    entries: titles.map((title, at) => ({ path: at ? `handbook/doc-${at}.md` : 'AGENTS.md', title, size: 10 + at, hash: `${at}abcdef0`, commit: head.slice(0, 12), date: '2026-12-01T10:00:00+07:00' }))
  } });
  for (const each of [a, b]) await each.squad.memory.add([`Note of ${each.name}`], 'You');

  // Without a knowledge repository nothing is sent and the status says nothing about one.
  await a.connect();
  assert.equal((await a.as(() => a.squad.observe.status())).knowledge, undefined);
  assert.equal((await page('/api/library')).knowledge, undefined);

  // Linh's clone is at the newer commit.
  a.knowledge = index(newer, [newer, older], ['Rules', 'Git']);
  const sync = who => who.as(() => who.squad.observe.syncLibrary());
  await sync(a);
  const first = (await a.as(() => a.squad.observe.status())).knowledge;
  assert.deepEqual([first.head, first.documents, first.state], [newer, 2, 'The web shows this list.']);
  let shown = (await page('/api/library')).knowledge;
  assert.deepEqual([shown.head, shown.entries.map(item => item.title), shown.entry, shown.remote, shown.by], [newer, ['Rules', 'Git'], 'AGENTS.md', 'https://gitlab.example.com/team/kb', 'LINH']);
  assert.deepEqual(shown.machines.map(item => [item.label, item.state]), [['linh-pc', 'current']]);
  assert.equal(shown.recent, undefined, 'the page is not sent the list of commits');

  // Khoa's clone is behind: his list does not turn the page back, and he is told.
  b.knowledge = index(older, [older], ['Rules, as they were']);
  await b.connect();
  await sync(b);
  const behind = (await b.as(() => b.squad.observe.status())).knowledge;
  assert.deepEqual([behind.head, behind.state], [older, 'The web keeps the list of a newer commit; this clone is behind.']);
  shown = (await page('/api/library')).knowledge;
  assert.deepEqual([shown.head, shown.entries.map(item => item.title)], [newer, ['Rules', 'Git']]);
  assert.deepEqual(shown.machines.map(item => [item.label, item.head, item.state]).sort(), [['khoa-pc', older, 'behind'], ['linh-pc', newer, 'current']]);

  // An unchanged list is not sent again at once; a changed one is.
  const sentAt = (await a.as(() => a.squad.observe.status())).knowledge.sentAt;
  await sync(a);
  assert.equal((await a.as(() => a.squad.observe.status())).knowledge.sentAt, sentAt);
  a.knowledge = index(newer, [newer, older], ['Rules', 'Git conventions', 'Use glpat-ABCDEFGHIJKLMNOPQRST']);
  await sync(a);
  assert.deepEqual((await page('/api/library')).knowledge.entries.map(item => item.title), ['Rules', 'Git conventions', 'Use ***']);

  // Reading the repository fails: the library still syncs, the status says why no list went up, and the web keeps the list it has.
  await a.squad.memory.add(['Note made while the repository cannot be read'], 'You');
  a.knowledge = () => { throw new Error('fatal: not a repository'); };
  const failed = await sync(a);
  assert.equal(typeof failed.summary, 'string');
  assert.equal(failed.sent, 1, 'the note went up');
  const status = await a.as(() => a.squad.observe.status());
  assert.equal(status.library.error, undefined);
  assert.deepEqual(status.knowledge, { error: 'The knowledge repository could not be read: fatal: not a repository' });
  assert.deepEqual((await page('/api/library')).knowledge.entries.map(item => item.title), ['Rules', 'Git conventions', 'Use ***']);

  // No repository is chosen any more: the status says nothing about one.
  a.knowledge = undefined;
  assert.equal(typeof (await sync(a)).summary, 'string');
  assert.equal((await a.as(() => a.squad.observe.status())).knowledge, undefined);
});

/** A machine whose Squad has a plan that waits, a run that waits for its next step, and a finished run that nothing checked. */
function approvable(a) {
  const { guardDelivery } = require('../dist/run-check.js');
  const calls = [];
  a.squad.runs = [
    run('run-1', 'Add /healthz', { steps: [
      { role: 'Implement', profile: 'a', brief: 'private brief', status: 'done', tests: '5 passed' },
      { role: 'Review', profile: 'b', brief: 'Review the change. private brief', status: 'pending', model: 'sonnet' }
    ] }),
    run('run-2', 'Ship the probe', {
      status: 'done', finished: Date.now() - 5000, steps: [{ role: 'Implement', profile: 'a', brief: 'private brief', status: 'done', tests: '' }],
      trees: [{ target: '.', repo: a.folder, path: join(a.folder, 'wt'), base: 'b0', branch: 'xdev/squad/run-2', commit: 'c2', files: 3 }]
    })
  ];
  a.squad.currentStep = record => record.steps.findIndex(step => step.status !== 'done' && step.status !== 'skipped');
  a.squad.approver = 'human';
  a.squad.plan = { id: 'plan-1', jobs: [{ role: 'Implement', brief: 'Add the endpoint. private brief', profile: 'a', kind: 'claude', repo: '.', model: 'opus' }], preflight: [] };
  a.squad.approve = async (id, _signal, approver, _repo, origin) => {
    if (a.squad.plan?.id !== id) throw new Error('This plan is no longer available.');
    calls.push(['approve', id, approver, origin]);
    a.squad.plan = undefined;
    a.squad.runs.push(run('run-3', 'Add the endpoint', { steps: [{ role: 'Implement', profile: 'a', brief: 'private brief', status: 'pending' }] }));
    return { finished: Promise.resolve([{ author: 'Squad', text: 'Plan approved.' }]) };
  };
  // A step that starts keeps its state here, so its offer stays as it was.
  a.squad.runStep = async id => { calls.push(['runStep', id]); return { finished: new Promise(() => {}) }; };
  a.squad.approveStage = async (...args) => { calls.push(['approveStage', ...args]); };
  const record = runId => a.squad.runs.find(item => item.id === runId);
  // The guard of VS Code, recording to this machine's audit log and saving the override on the run.
  const guard = runId => ({
    source: 'web', record: (...entry) => a.audited.push(entry),
    override: async action => { record(runId).override = { time: Date.now(), reasons: ['No verify command ran on this run.'], action, actions: [action] }; }
  });
  a.squad.delivery.web = {
    merge: async (runId, by) => guardDelivery({ title: 'Merge?', detail: '', label: 'Merge', apply: async () => {
      calls.push(['merge', runId, by]);
      record(runId).trees[0].merged = Date.now();
      return { summary: 'Merged xdev/squad/run-2 into main.', links: [] };
    } }, () => record(runId), 'merge', guard(runId)),
    push: async (runId, options, by) => guardDelivery({ title: 'Push?', detail: '', label: 'Push', apply: async () => {
      calls.push(['push', runId, options, by]);
      return { summary: 'Pushed.', links: [] };
    } }, () => record(runId), 'push', guard(runId)),
    deploy: async () => 'Nothing to deploy yet.',
    pushTarget: async () => ({ target: 'main', title: 'Ship the probe' }),
    deployTargets: () => []
  };
  return calls;
}

test('the commands workers may run are part of the plan\'s seal: a changed list is a new offer', { timeout: 120_000 }, async t => {
  t.mock.timers.enable({ apis: ['setInterval'] });
  const { machine, person } = await site(t);
  const a = await machine('linh');
  approvable(a);
  a.squad.host = { settings: () => ({ allowedCommands: ['npm test'] }) };
  await a.connect(['approvals', 'plan']);
  const linh = await person('linh');
  const planSeal = async () => (await linh('/api/state')).data.offers?.find(offer => offer.kind === 'plan')?.seal;
  const first = await planSeal();
  assert.match(first, /^[0-9a-f]{64}$/);
  a.squad.host = { settings: () => ({ allowedCommands: ['npm test', 'rm -rf build'] }) };
  let second = first;
  for (let look = 0; look < 40 && second === first; look++) {
    current = a;
    t.mock.timers.tick(1_000);
    await wait(15);
    second = await planSeal();
  }
  assert.notEqual(second, first);
});

test('a plan is offered once the check of its setup is in: a yes given while it runs would be refused when it ends', { timeout: 120_000 }, async t => {
  t.mock.timers.enable({ apis: ['setInterval'] });
  const { machine, person } = await site(t);
  const a = await machine('linh');
  approvable(a);
  a.squad.plan.preflight = 'running';
  await a.connect(['approvals', 'plan', 'step']);
  const linh = await person('linh');
  const offers = async () => (await linh('/api/state')).data.offers;
  assert.ok((await offers()).some(({ kind }) => kind === 'step'), 'the other offers do not wait');
  assert.equal((await offers()).find(({ kind }) => kind === 'plan'), undefined);
  // The end of the check alone is a reason to send: nobody waits a minute for the button.
  a.squad.plan.preflight = [{ level: 'warn', code: 'x', text: 'No CodeGraph index.' }];
  let plan;
  for (let look = 0; look < 10 && !plan; look++) {
    current = a;
    t.mock.timers.tick(1_000);
    await wait(15);
    plan = (await offers()).find(({ kind }) => kind === 'plan');
  }
  assert.deepEqual(plan?.shown.findings, [{ level: 'warn', text: 'No CodeGraph index.' }]);
});

test('a yes on the web is carried out once by the machine that offered it, as its button in VS Code would, and anything else is refused', { timeout: 120_000 }, async t => {
  t.mock.timers.enable({ apis: ['setInterval'] });
  const { page, machine, person, answerWith } = await site(t);
  const a = await machine('linh');
  const calls = approvable(a);
  await a.connect(['approvals', 'plan', 'step', 'stage', 'merge']);
  const consent = a.asked.find(item => item.kind === 'warning').detail;
  assert.ok(consent.includes('People who may approve on that site can then start work on this computer, and, for the kinds you add, merge, push with your git sign-in, and ask for a deploy. So can someone who takes over that site.'));
  assert.match(consent, /Allowed here: plan, step, stage, merge\./);
  assert.deepEqual([a.settings['xdevAi.observe.approvals'], a.settings['xdevAi.observe.approvalKinds']], [true, ['plan', 'step', 'stage', 'merge']]);
  const status = (await a.as(() => a.squad.observe.status())).approvals;
  assert.deepEqual([status.on, status.kinds, status.asksEverySeconds], [true, ['plan', 'step', 'stage', 'merge'], 3]);

  const linh = await person('linh');
  const offers = async () => (await linh('/api/state')).data.offers;
  const shown = await offers();
  // The list of approve-all (plan and step by default) is one offer more, now that the site keeps it; the single offers are what this test is about.
  assert.deepEqual(shown.map(offer => offer.kind), ['all', 'plan', 'step', 'merge'], 'no push: it was not added on this computer');
  assert.ok(!JSON.stringify(shown).includes('private'), 'a brief stays on the machine');
  assert.deepEqual((await page('/api/state')).offers.map(offer => offer.kind), ['all', 'plan', 'step'], 'an admin approves a plan or a step of another person\'s machine, and merges nothing');

  /** Looks again, as the window does every second, until `check` holds. */
  const until = async (check, what) => {
    for (const end = Date.now() + 60_000; Date.now() < end;) {
      current = a;
      t.mock.timers.tick(1_000);
      await wait(15);
      const value = await check();
      if (value) return value;
    }
    assert.fail(`Waited in vain for ${what}.`);
  };
  /** Hands the machine these decisions once, as a server that was taken over could. */
  let handOut;
  answerWith((request, response) => {
    if (!handOut || !request.url.startsWith('/api/machine/decisions')) return false;
    const decisions = handOut;
    handOut = undefined;
    response.writeHead(200, { 'Content-Type': 'application/json' });
    response.end(JSON.stringify({ ok: true, decisions, next: 3 }));
    return true;
  });
  const decision = (id, offer, extra = {}) => ({ id: id.repeat(16), offer: offer.id, kind: offer.kind, seal: offer.seal, unchecked: false, by: 'LINH', user: 'linh', age: 1000, ...extra });
  const refusal = async (id, what) => {
    const entry = await until(() => a.audited.findLast(item => item[1].startsWith('web_') && item[3].decision === id), what);
    assert.deepEqual(entry.slice(0, 3), ['web', entry[1], false]);
    return entry[3].refused;
  };

  // An offer this machine never made: nothing is done, and the person at the computer is told.
  handOut = [{ ...decision('f', { id: 'e'.repeat(16), kind: 'plan', seal: 'e'.repeat(64) }), by: 'Mallory', user: 'mallory' }];
  assert.equal(await refusal('f'.repeat(16), 'the refusal of a forged yes'), 'This computer did not offer this.');
  assert.match(a.asked.find(item => item.kind === 'warning' && /Mallory/.test(item.message)).message, /not carried out: This computer did not offer this/);
  assert.deepEqual(calls, []);

  // The owner approves the plan on the web: the machine approves it as Approve in VS Code does, says so, and the site shows done.
  const plan = shown.find(offer => offer.kind === 'plan');
  const yes = await linh('/api/decide', { offer: plan.id, seal: plan.seal });
  assert.equal(yes.status, 200);
  await until(() => calls.some(call => call[0] === 'approve'), 'the plan approved');
  assert.deepEqual(calls, [['approve', 'plan-1', 'human', { from: 'web', by: 'web: LINH' }]], 'the gate names the person on the web, not git on this computer');
  assert.ok(a.squad.runs.some(item => item.id === 'run-3'), 'the run exists on the machine');
  assert.ok(a.asked.some(item => item.kind === 'information' && /^Approved on the operations web by LINH: the plan “1 task”\. Its run is ready/.test(item.message)));
  const approved = a.audited.find(item => item[1] === 'web_plan' && item[2]);
  assert.deepEqual([approved[0], approved[3].by, approved[3].user, approved[3].planId, approved[3].decision], ['web', 'LINH', 'linh', 'plan-1', yes.data.decision.id]);
  const done = await until(async () => (await linh('/api/state')).data.decisions.find(item => item.id === yes.data.decision.id && item.state === 'done'), 'the site to show done');
  assert.match(done.result.message, /ready on the Squad Board/);

  // A plan replaced after the person read it: the seal does not fit, and nothing is done.
  a.squad.plan = { id: 'plan-2', jobs: [{ role: 'Implement', brief: 'Add a probe.', profile: 'a', kind: 'claude', repo: '.' }], preflight: [] };
  await a.as(() => a.squad.observe.push());
  const second = (await offers()).find(offer => offer.kind === 'plan');
  assert.equal(second.plan, 'plan-2');
  a.squad.plan.jobs[0].brief = 'Delete the database.';
  const stale = await linh('/api/decide', { offer: second.id, seal: second.seal });
  assert.equal(stale.status, 200, 'the server has not heard of the change yet');
  assert.equal(await refusal(stale.data.decision.id, 'the refusal of a replaced plan'), 'What was approved changed on this computer after it was shown. Nothing was done.');
  assert.equal(calls.filter(call => call[0] === 'approve').length, 1);
  await until(async () => (await linh('/api/state')).data.decisions.find(item => item.id === stale.data.decision.id)?.state === 'refused', 'the site to show the refusal');

  // The next step: started once. The same yes handed over again, and one older than ten minutes, do nothing.
  const step = (await offers()).find(offer => offer.kind === 'step');
  const started = await linh('/api/decide', { offer: step.id, seal: step.seal });
  await until(async () => (await linh('/api/state')).data.decisions.find(item => item.id === started.data.decision.id)?.state === 'done', 'the step started');
  assert.deepEqual(calls.filter(call => call[0] === 'runStep'), [['runStep', 'run-1']]);
  handOut = [{ ...decision('0', step), id: started.data.decision.id }];
  await until(() => a.audited.filter(item => item[3]?.decision === started.data.decision.id).length === 2, 'the refusal of a repeat');
  assert.equal(a.audited.findLast(item => item[3]?.decision === started.data.decision.id)[3].refused, 'This yes was carried out before.');
  handOut = [decision('a', step, { age: 600_001 })];
  assert.equal(await refusal('a'.repeat(16), 'the refusal of an old yes'), 'The yes is older than ten minutes. Nothing was done.');
  assert.equal(calls.filter(call => call[0] === 'runStep').length, 1);

  // A merge of a run that nothing checked needs the person to go ahead anyway, on the site and on the machine.
  const merge = (await offers()).find(offer => offer.kind === 'merge');
  assert.deepEqual([merge.unchecked, merge.check.state], [true, 'unchecked']);
  assert.equal((await linh('/api/decide', { offer: merge.id, seal: merge.seal })).status, 400);
  handOut = [decision('b', merge)];
  assert.equal(await refusal('b'.repeat(16), 'the refusal of a merge without the go-ahead'), 'This run is not checked, and the yes did not say to go ahead anyway.');
  // A kind taken out of xdevAi.observe.approvalKinds: no more offers of it, and a yes that waits is not carried out.
  a.settings['xdevAi.observe.approvalKinds'] = ['plan', 'step', 'stage'];
  handOut = [decision('c', merge, { unchecked: true })];
  assert.equal(await refusal('c'.repeat(16), 'the refusal of a kind that is off'), 'This computer does not take a yes for “merge” from the web.');
  await until(async () => !(await offers()).some(offer => offer.kind === 'merge'), 'no merge offered');
  assert.ok(!calls.some(call => call[0] === 'merge'));

  a.settings['xdevAi.observe.approvalKinds'] = ['plan', 'step', 'stage', 'merge'];
  const back = await until(async () => (await offers()).find(offer => offer.kind === 'merge'), 'the merge offered again');
  const merging = await linh('/api/decide', { offer: back.id, seal: back.seal, unchecked: true });
  assert.equal(merging.status, 200);
  await until(() => calls.some(call => call[0] === 'merge'), 'the merge');
  assert.deepEqual(calls.find(call => call[0] === 'merge'), ['merge', 'run-2', 'LINH'], 'the merge is told who said yes on the web');
  assert.deepEqual(a.squad.runs.find(item => item.id === 'run-2').override.actions, ['merge'], 'the run is recorded as overridden, as in VS Code');
  assert.ok(a.audited.some(item => item[0] === 'web' && item[1] === 'squad_merge_unchecked' && item[2] === true));
  assert.equal(a.audited.find(item => item[1] === 'web_merge' && item[2])[3].unchecked, true);
  await until(async () => !(await offers()).some(offer => offer.kind === 'merge'), 'a merged run offered no more');

  // Approvals turned off: nothing is offered.
  a.settings['xdevAi.observe.approvals'] = false;
  await until(async () => (await offers()).length === 0, 'no offers');
  assert.deepEqual((await a.as(() => a.squad.observe.status())).approvals, { on: false, kinds: [] });

  // An operations web from before approvals has no decisions: the machine keeps sending, and asks again ten minutes later.
  a.settings['xdevAi.observe.approvals'] = true;
  let asked = 0;
  answerWith((request, response) => {
    if (!request.url.startsWith('/api/machine/decisions')) return false;
    asked++;
    response.writeHead(404, { 'Content-Type': 'application/json' });
    response.end(JSON.stringify({ error: 'Not found.' }));
    return true;
  });
  await until(() => asked === 1, 'the first ask');
  for (let look = 0; look < 10; look++) {
    t.mock.timers.tick(1_000);
    await wait(10);
  }
  assert.equal(asked, 1);
  assert.equal((await a.as(() => a.squad.observe.push())).lastError, undefined);
});

test('approvals turned on in the settings, but not agreed to on this computer, offer nothing', { timeout: 60_000 }, async t => {
  t.mock.timers.enable({ apis: ['setInterval'] });
  const { machine, person } = await site(t);
  const b = await machine('khoa');
  approvable(b);
  await b.connect(['activity']);
  Object.assign(b.settings, { 'xdevAi.observe.approvals': true, 'xdevAi.observe.approvalKinds': ['plan', 'step', 'stage', 'merge', 'push', 'deploy'] });
  const status = await b.as(() => b.squad.observe.status());
  assert.deepEqual(status.approvals, { on: false, kinds: [] });
  assert.deepEqual(status.notAgreed, ['xdevAi.observe.approvals']);
  await b.as(() => b.squad.observe.push());
  assert.deepEqual((await (await person('khoa'))('/api/state')).data.offers, []);
});

test('a server that does not take the knowledge list, or fails on it, does not fail the library sync; the status says what it answered', { timeout: 60_000 }, async t => {
  t.mock.timers.enable({ apis: ['setInterval'] });
  const { page, machine, answerWith } = await site(t);
  const a = await machine('linh');
  const head = 'c'.repeat(40);
  a.knowledge = { index: {
    remote: 'https://gitlab.example.com/team/kb', branch: 'main', head, headDate: '2026-12-09T10:00:00+07:00', recent: [head], entry: 'AGENTS.md', total: 1,
    entries: [{ path: 'AGENTS.md', title: 'Rules', size: 10, hash: '0abcdef0', commit: head.slice(0, 12), date: '2026-12-09T10:00:00+07:00' }]
  } };
  const asked = [];
  /** Answers the knowledge list as another server would; everything else goes to the real one. */
  const answer = (status, body) => answerWith((request, response) => {
    if (request.url !== '/api/machine/knowledge') return false;
    asked.push(status);
    request.resume();
    response.writeHead(status, { 'Content-Type': typeof body === 'string' ? 'text/html' : 'application/json' });
    response.end(typeof body === 'string' ? body : JSON.stringify(body));
    return true;
  });
  const sync = () => a.as(() => a.squad.observe.syncLibrary());
  const status = () => a.as(() => a.squad.observe.status());

  // An operations web from before the knowledge list: it has no such address.
  answer(404, { error: 'Not found' });
  await a.connect();
  await a.squad.memory.add(['Note of linh'], 'You');
  const first = await sync();
  assert.equal(typeof first.summary, 'string');
  assert.equal(first.sent, 1, 'the note went up');
  assert.ok(asked.includes(404), 'the list was offered');
  let now = await status();
  assert.equal(now.library.error, undefined);
  assert.equal(now.library.summary, first.summary);
  assert.deepEqual([now.knowledge.head, now.knowledge.documents, now.knowledge.error, now.knowledge.state], [head, 1, 'This operations web does not take a knowledge list yet. Update the server.', undefined]);
  assert.match(now.knowledge.sentAt, /^\d{4}-\d\d-\d\dT/);
  assert.equal((await page('/api/library')).projects[0].memory.length, 1, 'the web has the note');
  assert.equal((await page('/api/library')).knowledge, undefined);

  // A server that fails on it: its own words, with or without a reason it can read.
  asked.length = 0;
  answer(500, { error: 'disk is full' });
  await a.squad.memory.add(['Second note'], 'You');
  const second = await sync();
  assert.deepEqual([typeof second.summary, second.sent, asked], ['string', 1, [500]]);
  now = await status();
  assert.deepEqual([now.library.error, now.knowledge.head, now.knowledge.error, now.knowledge.state], [undefined, head, 'The operations web answered 500: disk is full', undefined]);
  answer(500, '<html>Bad gateway</html>');
  assert.equal(typeof (await sync()).summary, 'string');
  now = await status();
  assert.deepEqual([now.library.error, now.knowledge.error], [undefined, 'The operations web answered 500']);

  // A list that was not taken is offered again at the next sync, and then shown.
  answerWith(undefined);
  assert.equal(typeof (await sync()).summary, 'string');
  now = await status();
  assert.deepEqual([now.knowledge.head, now.knowledge.error, now.knowledge.state], [head, undefined, 'The web shows this list.']);
  assert.deepEqual((await page('/api/library')).knowledge.entries.map(item => item.title), ['Rules']);
});

test('the operations web works out the same figures of each change from what a machine sends as xdev_workflow_metrics does from its runs', { timeout: 60_000 }, async t => {
  const { changeFigures } = require('../dist/value.js');
  const { page, machine } = await site(t);
  const a = await machine('linh');
  const now = Date.now(), hour = 3_600_000, minute = 60_000;
  const step = (minutes, attempts, costUsd, extra = {}) => ({
    role: 'Implement', profile: 'a', brief: 'private brief', status: 'done', tests: '12 passed', model: 'opus', effort: 'high', ms: minutes * minute, attempts, costUsd, tokens: 100, ...extra
  });
  const tree = (extra = {}) => ({ target: '.', repo: a.folder, branch: 'xdev/squad/x', commit: 'c0ffee', ...extra });
  const passed = ended => ({ started: ended + minute, time: ended + 2 * minute, checks: [{ repo: '.', command: 'npm test', ok: true, code: 0, ms: 1, output: '' }] });
  const done = (id, started, finished, steps, extra = {}) => ({
    id, request: 'r', prompt: `Prompt of ${id}`, time: now - started * hour, finished: now - finished * hour, status: 'done', sessions: [],
    costUsd: steps.reduce((sum, item) => sum + item.costUsd, 0), steps: steps.map(item => ({ ...item, ended: now - finished * hour })), ...extra
  });
  // A workflow with two runs, three tasks of one plan, a run pushed unchecked, a run pushed before its last commit,
  // a run that still works, and a run that only wrote text.
  const runs = [
    done('a1', 8, 6, [step(30, 2, 1.2), step(10, 1, 0.3, { role: 'Review' })], { costUsd: 1.75, trees: [tree({ pushed: { time: now - 5 * hour, url: 'https://git.example.com/mr/1' } })], verify: passed(now - 6 * hour) }),
    done('a2', 7, 4, [step(50, 1, 2)], { costUsd: 1.5, trees: [tree({ merged: now - 3 * hour })], verify: passed(now - 4 * hour) }),
    done('b1', 30, 28, [step(20, 1, 0.4)], { title: 'Task one', batch: 'plan-9', trees: [tree({ pushed: { time: now - 27 * hour } })], verify: passed(now - 28 * hour) }),
    done('b2', 30, 29, [step(45, 3, 0.9)], { title: 'Task two', batch: 'plan-9', trees: [tree({ pushed: { time: now - 26 * hour } })] }),
    done('b3', 30, 29, [step(5, 1, 0.1)], { title: 'Task three', batch: 'plan-9', combinedInto: 'b1', trees: [tree()] }),
    done('c1', 2, 1, [step(15, 1, 0, { tokens: 5000 })], {
      trees: [tree({ pushed: { time: now - 30 * minute } })], override: { time: now - 31 * minute, action: 'push', state: 'unchecked', reasons: ['No verify command ran on this run.'] }
    }),
    done('l1', 4, 2, [step(10, 1, 0.2)], { trees: [tree({ pushed: { time: now - 3 * hour, url: 'https://git.example.com/mr/2' } })], verify: passed(now - 2 * hour) }),
    { id: 'd1', request: 'r', prompt: 'Still working', time: now - 20 * minute, status: 'active', sessions: [], costUsd: 0, steps: [step(0, 1, 0, { status: 'running', tokens: 0 })], trees: [tree()] },
    done('e1', 50, 49, [step(3, 1, 0.05)])
  ];
  const workflow = { id: 'wf-1', brief: 'Readiness probe', approved: [], version: 2, time: now - 10 * hour, runs: ['a1', 'a2', 'gone'] };
  a.squad.runs = runs;
  a.squad.snapshot = () => ({ runs, busyRuns: [], workflow, plan: undefined });
  await a.connect([]);

  const fields = ['kind', 'id', 'runs', 'requestedAt', 'requestedFrom', 'deliveredAt', 'leadMs', 'workerMs', 'waitMs', 'costUsd', 'costMissing', 'tries', 'steps', 'check', 'counted', 'reason'];
  const measured = rows => Object.fromEntries(rows.map(row => [row.id, Object.fromEntries(fields.map(field => [field, row[field]]))]));
  const here = changeFigures(runs, workflow), web = (await page('/api/value?days=30')).rows;
  assert.deepEqual(here.map(row => [row.id, row.reason]), [['d1', 'active'], ['c1', 'overridden'], ['l1', 'unknownDelivery'], ['wf-1', null], ['b1', 'unchecked'], ['e1', 'notDelivered']]);
  assert.deepEqual(measured(web), measured(here));
  assert.deepEqual(web.map(row => row.id), here.map(row => row.id), 'in the same order');
  const flow = web.find(row => row.id === 'wf-1');
  assert.deepEqual([flow.leadMs, flow.workerMs, flow.waitMs, flow.costUsd, flow.tries], [7 * hour, 50 * minute, 7 * hour - 50 * minute, 3.75, 4]);
});

test('with stage documents on, the evidence file goes beside the report as the document Evidence; with them off, it is not built or sent', { timeout: 60_000 }, async t => {
  const { page, machine } = await site(t);
  const workflow = { id: 'wf-1', brief: 'Readiness probe', approved: ['REQ-1: health'], version: 2, time: Date.now() - 60_000 };
  const evidence = '# Evidence file · Draft: not released\n\nSHA-256 of the JSON form: `abc`\n';
  const withWorkflow = member => {
    member.built = 0;
    member.squad.snapshot = () => ({ runs: [], busyRuns: [], workflow, plan: undefined });
    member.squad.evidenceFile = () => { member.built++; return { markdown: evidence, json: '{}\n', sha256: 'abc' }; };
  };
  const a = await machine('linh');
  withWorkflow(a);
  await a.connect(['documents']);
  const b = await machine('minh');
  withWorkflow(b);
  await b.connect(['activity']);

  const state = await page('/api/state');
  // The web keeps a workflow per member who sent it.
  const kept = member => state.workflows.find(item => item.id === 'wf-1' && item.m === member.name);
  const sent = kept(a);
  assert.deepEqual(sent.docs.map(doc => doc.name).sort(), ['Evidence', 'Report', 'Requirements']);
  assert.equal((await page(`/api/document?workflow=${encodeURIComponent(sent.key)}&name=Evidence`)).text, evidence);
  assert.ok(a.built > 0);
  assert.deepEqual(kept(b).docs, [], 'documents off: no document');
  assert.equal(b.built, 0, 'documents off: the file is not even built');
});

test('the team library never carries a spec digest: it is not sent, a pulled one is skipped without a retry, and removing one sends no remove', { timeout: 60_000 }, async t => {
  t.mock.timers.enable({ apis: ['setInterval'] });
  const { page, machine } = await site(t);
  const a = await machine('linh'), b = await machine('khoa');
  const name = 'Digest: docs/specs/x.md (58ec0992)';
  await a.squad.artifacts.save({ name: 'Design', content: '# Design' }, 'Linh');
  await a.squad.artifacts.saveDigest({ name, content: 'a digest' });
  await a.connect();
  const shelf = async () => (await page('/api/library')).projects[0];
  assert.deepEqual((await shelf()).artifacts.map(item => item.name), ['Design'], 'the digest was not sent');

  // A server that holds a digest (sent by an older version): it is not pulled, and the sync stays in step on every round.
  const all = await shelf();
  const post = body => fetch(`${a.settings['xdevAi.observe.url']}/api/machine/library`, {
    method: 'POST', headers: { Authorization: `Bearer ${a.token}`, 'Content-Type': 'application/json' },
    body: JSON.stringify({ v: 1, project: { id: all.id, name: all.name }, ...body })
  });
  await post({ artifacts: { upsert: [{ name, kind: 'markdown', description: '', content: 'from an older version' }] } });
  assert.ok((await shelf()).artifacts.some(item => item.name === name));
  await b.connect();
  const sync = one => one.as(() => one.squad.observe.syncLibrary());
  assert.deepEqual((await b.squad.artifacts.list()).map(item => item.name), ['Design'], 'the digest was not pulled');
  for (let round = 0; round < 2; round++) assert.equal((await sync(b)).summary, 'In step with the operations web', `round ${round}: nothing to retry`);

  // Removing the digests of a plan here removes nothing on the server, and a digest removed on the server removes none here.
  assert.equal(await a.squad.artifacts.removeDigests('58ec0992'), 1);
  await sync(a);
  assert.ok((await shelf()).artifacts.some(item => item.name === name), 'no remove was sent');
  await a.squad.artifacts.saveDigest({ name, content: 'again' });
  await post({ artifacts: { remove: [name] } });
  await sync(a);
  assert.deepEqual((await a.squad.artifacts.list()).map(item => item.name).sort(), ['Design', name], 'a removal on the server does not remove the local digest');
});

/**
 * A machine that offers approve-all to the web. The site is a stand-in after the connection: it keeps every picture the
 * machine sends and hands out the decisions a test gives it, so the offer of kind `all` (which the real site does not take yet) can be seen.
 * `approved` is how many stages of the workflow were approved: 1 puts the Design draft up, 5 puts a Release draft up.
 */
async function batchWorld(t, { approveAll = ['plan', 'step', 'stage'], web = ['plan', 'step', 'stage'], approved = 1 } = {}) {
  t.mock.timers.enable({ apis: ['setInterval'] });
  const { machine, answerWith } = await site(t);
  const a = await machine('linh');
  const calls = approvable(a);
  a.squad.workflow = { id: 'w1', brief: 'Readiness', approved: Array.from({ length: approved }, (_, at) => `stage ${at}`), version: 2, draft: 'Design: add a probe.' };
  await a.connect(['approvals', ...web]);
  a.settings['xdevAi.squad.approveAllKinds'] = approveAll;
  const pictures = [];
  let handOut;
  answerWith((request, response) => {
    const reply = body => { response.writeHead(200, { 'Content-Type': 'application/json' }); response.end(JSON.stringify(body)); };
    if (request.method === 'POST' && request.url.startsWith('/api/ingest')) {
      const chunks = [];
      request.on('data', chunk => chunks.push(chunk));
      request.on('end', () => {
        try { pictures.push(JSON.parse(Buffer.concat(chunks).toString())); } catch { /* not a picture */ }
        reply({ ok: true });
      });
      return true;
    }
    if (handOut && request.url.startsWith('/api/machine/decisions')) {
      const decisions = handOut;
      handOut = undefined;
      reply({ ok: true, decisions, next: 3 });
      return true;
    }
    return false;
  });
  const world = {
    a, calls, pictures,
    give: decisions => { handOut = decisions; },
    /** The offers of a picture sent now. */
    offers: async () => {
      await a.as(() => a.squad.observe.push());
      return pictures.at(-1).offers ?? [];
    },
    all: async () => (await world.offers()).find(offer => offer.kind === 'all'),
    decision: (id, offer, extra = {}) => ({ id: id.repeat(16), offer: offer.id, kind: offer.kind, seal: offer.seal, unchecked: false, by: 'LINH', user: 'linh', age: 1000, ...extra }),
    /** Looks again, as the window does every second, until `check` holds. */
    until: async (check, what) => {
      for (const end = Date.now() + 60_000; Date.now() < end;) {
        current = a;
        t.mock.timers.tick(1_000);
        await wait(15);
        const value = await check();
        if (value) return value;
      }
      assert.fail(`Waited in vain for ${what}.`);
    },
    answer: id => pictures.flatMap(picture => picture.decided ?? []).findLast(item => item.id === id),
    /** What this machine wrote to its audit log about one decision. */
    entries: id => a.audited.filter(item => item[3]?.decision === id),
    spy: () => t.mock.method(squadApproveAll, 'approveBatch')
  };
  return world;
}

test('check 28: the batch offer lists the kinds approve-all and this computer both allow, and there is none when they share no kind', { timeout: 120_000 }, async t => {
  const w = await batchWorld(t, { approveAll: ['plan', 'step', 'stage'], web: ['step', 'merge'] });
  const offer = await w.all();
  assert.match(offer.id, /^[0-9a-f]{16}$/);
  assert.match(offer.seal, /^[0-9a-f]{64}$/);
  assert.equal((await w.offers())[0].kind, 'all', 'the batch offer goes first, so the site\'s limit on offers never drops it');
  assert.deepEqual([offer.shown.kinds, offer.shown.items.map(item => item.kind)], [['step'], ['step']], 'only the kind both allow');
  assert.match(offer.shown.items[0].does, /^Start step 2 of 2 \(Review, sonnet\)/);
  assert.ok(offer.shown.left.some(item => item.kind === 'plan' && /plan is not enabled for approve-all/.test(item.why)), 'what is not in the batch is named');
  assert.ok(offer.shown.left.some(item => item.kind === 'merge' && /merge is not enabled for approve-all/.test(item.why)), 'a merge this computer takes but approve-all does not');
  assert.ok(!JSON.stringify(offer).includes('private'), 'a brief stays on the machine');
  assert.deepEqual((await w.offers()).filter(item => item.kind !== 'all').map(item => item.kind), ['step', 'merge'], 'the single offers are as before');

  w.a.settings['xdevAi.squad.approveAllKinds'] = ['plan'];
  assert.equal(await w.all(), undefined, 'approve-all allows plans, this computer takes steps: nothing in common');
  assert.deepEqual((await w.offers()).map(item => item.kind), ['step', 'merge']);
  w.a.settings['xdevAi.squad.approveAllKinds'] = [];
  assert.equal(await w.all(), undefined, 'approve-all is off');
  w.a.settings['xdevAi.squad.approveAllKinds'] = ['step'];
  assert.ok(await w.all(), 'and back on');
  delete w.a.settings['xdevAi.squad.approveAllKinds'];
  assert.deepEqual((await w.all()).shown.kinds, ['step'], 'the setting\'s default is plan, step and stage');
});

for (const [side, remove] of [
  ['approve-all', machine => { machine.settings['xdevAi.squad.approveAllKinds'] = ['plan', 'stage']; }],
  ['this computer', machine => { machine.settings['xdevAi.observe.approvalKinds'] = ['plan', 'stage']; }]
]) {
  test(`check 28: a kind taken away from ${side} between the offer and the decision is refused at apply, and the rest goes on`, { timeout: 120_000 }, async t => {
    const w = await batchWorld(t);
    const offer = await w.all();
    assert.deepEqual(offer.shown.items.map(item => item.kind), ['plan', 'stage', 'step']);
    remove(w.a);
    const decision = w.decision('1', offer, { refs: offer.shown.items.map(item => item.ref) });
    w.give([decision]);
    await w.until(() => w.answer(decision.id), 'the answer');
    assert.deepEqual(w.calls.map(call => call[0]), ['approve', 'approveStage'], 'no step started');
    const entries = w.a.audited.filter(item => item[0] === 'web');
    assert.deepEqual(entries.map(item => [item[1], item[2]]), [['approve_all', true], ['approve_all_plan', true], ['approve_all_stage', true], ['approve_all_step', false]]);
    assert.match(entries[3][4], /step is not enabled for approve-all/);
    assert.equal(entries[3][3].state, 'refused');
    assert.match(w.answer(decision.id).message, /1 refused/);
  });
}

test('check 29, machine part: a decision on the batch offer is carried out once, through the core, with the snapshot this window made', { timeout: 120_000 }, async t => {
  const w = await batchWorld(t);
  const spy = w.spy();
  const offer = await w.all();
  const refs = offer.shown.items.map(item => item.ref);
  assert.deepEqual(offer.shown.items.map(item => item.kind), ['plan', 'stage', 'step'], 'plan, stage, step');
  const decision = w.decision('2', offer, { refs });
  w.give([decision]);
  const answer = await w.until(() => w.answer(decision.id), 'the answer');

  assert.equal(spy.mock.callCount(), 1, 'the core is called once');
  const [deps, snapshot, named, origin, signal, expect] = spy.mock.calls[0].arguments;
  assert.match(snapshot, /^[0-9a-f]{8}$/, 'the snapshot of that offer');
  assert.equal(deps.store, w.a.squad.approveSnapshots);
  assert.equal(deps.decision, decision.id);
  assert.deepEqual([named, origin, signal], [refs, { from: 'web', by: 'web: LINH', via: 'approve-all' }, undefined]);
  assert.deepEqual([expect.count, [...expect.kinds].sort()], [3, ['plan', 'stage', 'step']]);
  assert.match(w.a.squad.approveSnapshots.take(snapshot).refused, /used already/, 'the snapshot was used');

  assert.deepEqual(w.calls.map(call => call[0]), ['approve', 'approveStage', 'runStep'], 'each through the method its own button calls, plan, stage, step');
  assert.deepEqual(w.calls[0], ['approve', 'plan-1', 'human', { from: 'web', by: 'web: LINH', via: 'approve-all' }]);
  assert.deepEqual(w.calls[1].slice(1, 3), ['w1', 1]);
  assert.deepEqual(w.calls[1][5], { by: 'web: LINH', from: 'web', via: 'approve-all' });
  assert.deepEqual(w.calls[2], ['runStep', 'run-1']);

  // 1 + N entries, source web, and none of the single path's `web_all`.
  const entries = w.a.audited.filter(item => item[0] === 'web');
  assert.deepEqual(entries.map(item => [item[1], item[2]]), [['approve_all', true], ['approve_all_plan', true], ['approve_all_stage', true], ['approve_all_step', true]]);
  assert.deepEqual([entries[0][3].surface, entries[0][3].count, entries[0][3].kinds, entries[0][3].decision], ['web', 3, ['plan', 'stage', 'step'], decision.id]);
  assert.deepEqual(entries.slice(1).map(item => [item[3].via, item[3].surface, item[3].by, item[3].state]), Array(3).fill(['approve-all', 'web', 'web: LINH', 'done']));
  assert.ok(!w.a.audited.some(item => item[1] === 'web_all'));

  assert.equal(answer.ok, true);
  assert.match(answer.message, /^Approved 1 plan and 1 stage\. Started 1 step; it is still running\./);
  assert.equal(w.a.squad.batches.length, 1, 'confirmations of what was approved are closed');
  assert.deepEqual(w.a.squad.batches[0].map(item => [item.kind, item.state]), [['plan', 'done'], ['stage', 'done'], ['step', 'done']]);
  assert.ok(w.a.asked.some(item => item.kind === 'information' && /Approved on the operations web by LINH: .*Approved 1 plan and 1 stage/.test(item.message)));
});

test('check 30, machine part: a batch that was not offered, names what is not in its snapshot, or is carried out twice is refused', { timeout: 180_000 }, async t => {
  // A Release draft waits, so the batch holds the plan and the step and leaves the stage out.
  const w = await batchWorld(t, { approved: 5 });
  const spy = w.spy();
  const offer = await w.all();
  assert.deepEqual(offer.shown.items.map(item => item.kind), ['plan', 'step']);
  assert.ok(offer.shown.left.some(item => item.kind === 'stage' && /Release stage/.test(item.why)));
  const [plan, step] = offer.shown.items.map(item => item.ref);
  const stepOffer = (await w.offers()).find(item => item.kind === 'step');

  const refused = async (id, decision, message) => {
    w.give([{ ...decision, id: id.repeat(16) }]);
    await w.until(() => w.answer(id.repeat(16)), 'the answer');
    assert.equal(w.answer(id.repeat(16)).ok, false);
    assert.match(w.answer(id.repeat(16)).message, message);
    assert.deepEqual(w.calls, [], 'no method was called');
  };
  // An offer this window never made, of kind all.
  await refused('a', { ...w.decision('a', { id: 'e'.repeat(16), kind: 'all', seal: 'e'.repeat(64) }), refs: [plan] }, /^This computer did not offer this\.$/);
  assert.deepEqual(w.entries('a'.repeat(16)).map(item => item[1]), ['web_all']);
  // A single offer of this window named as an `all`, and the batch offer named as a single kind.
  await refused('b', { ...w.decision('b', offer), kind: 'step', refs: [plan] }, /^This computer did not offer this\.$/);
  await refused('c', { ...w.decision('c', stepOffer), kind: 'all', refs: [plan] }, /^This computer did not offer this\.$/);
  // Too old, and a seal that is not the offer's.
  await refused('d', { ...w.decision('d', offer, { age: 600_001 }), refs: [plan] }, /older than ten minutes/);
  await refused('e', { ...w.decision('e', offer), seal: '0'.repeat(64), refs: [plan] }, /changed on this computer after it was shown/);
  // No refs, too many, and one that is not shaped like a ref.
  await refused('f', w.decision('f', offer), /names no items/);
  await refused('0', { ...w.decision('0', offer), refs: Array.from({ length: 21 }, (_, at) => `step:${at.toString(16).padStart(8, '0')}`) }, /names no items/);
  await refused('9', { ...w.decision('9', offer), refs: [plan, 'step:zz'] }, /names no items/);
  assert.equal(spy.mock.callCount(), 0, 'the core was not called for any of them');

  // A ref that is not one of the offer's shown items refuses the whole decision before the core, also next to a ref that is: one `web_all` entry.
  const foreign = [[refOf('step', 'run-9#0')], [plan, refOf('stage', 'w1#5')], [plan, refOf('merge', 'run-2')], [plan, step, 'step:00000000']];
  for (const [at, refs] of foreign.entries()) {
    const id = `${at + 1}`.repeat(16);
    w.give([{ ...w.decision(`${at + 1}`, offer), refs }]);
    await w.until(() => w.answer(id), 'the answer');
    assert.equal(w.answer(id).ok, false);
    assert.match(w.answer(id).message, /^This computer did not offer this\./);
    assert.deepEqual(w.entries(id).map(item => [item[1], item[2]]), [['web_all', false]], 'one entry');
    assert.deepEqual(w.calls, [], 'nothing was done');
  }
  assert.equal(spy.mock.callCount(), 0, 'the core was not called');
  assert.deepEqual(w.a.squad.batches, [], 'a call refused as a whole closes nothing');

  // A single step decision with `batch` and the refs of other offers is carried out as it is today, for its own offer.
  const single = { ...w.decision('7', stepOffer), batch: true, refs: [plan, refOf('merge', 'run-2')] };
  w.give([single]);
  await w.until(() => w.answer(single.id), 'the answer');
  assert.deepEqual(w.calls, [['runStep', 'run-1']]);
  assert.equal(w.answer(single.id).ok, true);
  assert.equal(spy.mock.callCount(), 0, 'not through the core');
  assert.deepEqual(w.entries(single.id).map(item => item[1]), ['web_step']);

  // The real decision runs once; handed over again, it is not carried out a second time.
  const yes = { ...w.decision('8', offer), refs: [plan, step] };
  w.give([yes]);
  await w.until(() => w.answer(yes.id), 'the answer');
  assert.deepEqual(w.calls.map(call => call[0]), ['runStep', 'approve', 'runStep']);
  assert.equal(spy.mock.callCount(), 1);
  await w.until(() => {
    w.give([yes]);
    return w.entries(yes.id).find(item => item[1] === 'web_all');
  }, 'the refusal of a repeat');
  assert.equal(w.entries(yes.id).find(item => item[1] === 'web_all')[3].refused, 'This yes was carried out before.');
  assert.deepEqual(w.calls.map(call => call[0]), ['runStep', 'approve', 'runStep']);
  assert.equal(spy.mock.callCount(), 1);
});

test('check 30: an item that went to left (too long for the batch) is not in what the offer carries out, and a yes that names it is refused as a whole', { timeout: 120_000 }, async t => {
  const w = await batchWorld(t);
  const spy = w.spy();
  const first = await w.all();
  const [plan, stage, step] = first.shown.items.map(item => item.ref);
  assert.deepEqual(first.shown.items.map(item => item.kind), ['plan', 'stage', 'step']);
  // The draft of the stage is now too long for a batch: the stage goes to `left` and is not in the list that is kept; the single offer still carries it.
  w.a.squad.workflow.draft = `Design: ${'x'.repeat(9000)}`;
  const offer = await w.all();
  assert.deepEqual(offer.shown.items.map(item => item.ref), [plan, step]);
  assert.ok(offer.shown.left.some(item => item.kind === 'stage' && /approve it alone/.test(item.why)), 'the stage is named in left');
  const refused = w.decision('3', offer, { refs: [plan, stage, step] });
  w.give([refused]);
  await w.until(() => w.answer(refused.id), 'the answer');
  assert.equal(w.answer(refused.id).ok, false);
  assert.match(w.answer(refused.id).message, /^This computer did not offer this\./);
  assert.deepEqual(w.entries(refused.id).map(item => [item[1], item[2]]), [['web_all', false]], 'one entry');
  assert.deepEqual(w.calls, [], 'no Squad method was called');
  assert.equal(spy.mock.callCount(), 0);
  // The items it showed go through, and the stage is not approved.
  const yes = w.decision('4', offer, { refs: [plan, step] });
  w.give([yes]);
  await w.until(() => w.answer(yes.id), 'the answer');
  assert.deepEqual(w.calls.map(call => call[0]), ['approve', 'runStep']);
  assert.equal(spy.mock.calls[0].arguments[5].count, 2);
});

test('a listener of batchApplied that throws adds no entry on top of the core\'s 1 + N', { timeout: 120_000 }, async t => {
  const w = await batchWorld(t);
  w.a.squad.batchApplied = () => { throw new Error('listener failed'); };
  const offer = await w.all();
  const refs = offer.shown.items.map(item => item.ref);
  const decision = w.decision('5', offer, { refs });
  w.give([decision]);
  await w.until(() => w.answer(decision.id), 'the answer');
  assert.equal(w.answer(decision.id).ok, true);
  assert.deepEqual(w.a.audited.filter(item => item[0] === 'web').map(item => item[1]), ['approve_all', 'approve_all_plan', 'approve_all_stage', 'approve_all_step'], 'exactly 1 + N entries');
  assert.ok(!w.a.audited.some(item => item[1] === 'web_all'));
});

test('check 30: with approve-all off, or nothing in common with this computer, a decision on the batch offer is refused before the core', { timeout: 120_000 }, async t => {
  const w = await batchWorld(t);
  const spy = w.spy();
  const offer = await w.all();
  const [ref] = offer.shown.items.map(item => item.ref);
  w.a.settings['xdevAi.squad.approveAllKinds'] = [];
  const decision = w.decision('5', offer, { refs: [ref] });
  w.give([decision]);
  await w.until(() => w.answer(decision.id), 'the answer');
  assert.equal(w.answer(decision.id).ok, false);
  assert.match(w.answer(decision.id).message, /approveAllKinds/);
  assert.equal(spy.mock.callCount(), 0);
  assert.deepEqual(w.calls, []);
  assert.deepEqual(w.entries(decision.id).map(item => item[1]), ['web_all']);
});

test('check 31: a decision from before this change, with no refs and no kind all, is read as it was', { timeout: 120_000 }, async t => {
  const w = await batchWorld(t);
  const spy = w.spy();
  const step = (await w.offers()).find(item => item.kind === 'step');
  const decision = w.decision('6', step);
  assert.equal('refs' in decision, false);
  w.give([decision]);
  await w.until(() => w.answer(decision.id), 'the answer');
  assert.equal(w.answer(decision.id).ok, true);
  assert.deepEqual(w.calls, [['runStep', 'run-1']]);
  assert.equal(spy.mock.callCount(), 0);
  assert.deepEqual(w.entries(decision.id).map(item => item[1]), ['web_step']);
});
