// Check 10 of docs/specs/2026-12-22-standalone-server-design.md: docs/operations-web-fields.md lists every field that is sent to the
// operations web, and a daemon sends no secret, no token and no folder of an account.
const assert = require('node:assert/strict');
const { createHash } = require('node:crypto');
const { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } = require('node:fs');
const http = require('node:http');
const { homedir, tmpdir } = require('node:os');
const { join } = require('node:path');
const { test } = require('node:test');
const ts = require('typescript');
const { stubHost } = require('./stub-host.cjs');
const { until } = require('./daemon-page.cjs');
const { openFlow } = require('./daemon-flow.cjs');
const { createObserve } = require('../dist/observe-link.js');
const { workspaceKey } = require('../dist/squad-state.js');
const { pathKey } = require('../dist/squad-worktree.js');
const { noteHash } = require('../dist/observe-library.js');
const { skillHash } = require('../dist/skill-sync.js');
const { ApproveSnapshots, offerSourceOf } = require('../dist/squad-approve-all.js');
const { SquadArtifacts } = require('../dist/squad-artifacts.js');
const { SquadCustomizations } = require('../dist/squad-customizations.js');
const { SquadMemory } = require('../dist/squad-memory.js');
const { daemonWorkspaceKey } = require('../dist/workspace-key.js');

const token = `xdo_${'t'.repeat(43)}`;
const hash = (...parts) => createHash('sha256').update(JSON.stringify(parts)).digest('hex').slice(0, 16);

/** Stands for the operations web: it keeps every request as it came, and answers with what the machine needs to go on. */
async function recorder(t) {
  const requests = [], gone = { name: 'Gone', description: '', instructions: 'old' };
  const site = { requests, decisions: [], gone, rev: 1 };
  const library = () => ({
    ok: true, rev: site.rev++, skills: [gone], memory: [{ id: 'gone', text: 'old', source: 'You', pinned: false, time: 1 }],
    artifacts: [{ name: 'Gone', kind: 'text', description: '', hash: 'g'.repeat(16) }, { name: 'Theirs', kind: 'text', description: '', hash: 'h'.repeat(16) }]
  });
  const answers = {
    'GET /api/ingest': () => ({ service: 'xdev-ops', user: 'Linh', machine: 'linh-pc' }), 'POST /api/ingest': () => ({ ok: true }),
    'GET /api/machine/library': library, 'POST /api/machine/library': library, 'GET /api/machine/artifact': () => ({ artifact: { content: 'theirs' } }),
    'POST /api/machine/knowledge': () => ({ kept: true }), 'GET /api/machine/decisions': () => ({ decisions: site.decisions.splice(0), next: 3 }),
    'POST /api/connect': () => ({ service: 'xdev-ops', code: 'ABCD-1234', secret: 's'.repeat(43), expiresIn: 60 }), 'POST /api/connect/poll': () => ({ state: 'allowed', token })
  };
  const server = http.createServer((request, response) => {
    const chunks = [];
    request.on('data', chunk => chunks.push(chunk));
    request.on('end', () => {
      const url = new URL(request.url, 'http://x'), name = `${request.method} ${url.pathname}`, text = Buffer.concat(chunks).toString();
      requests.push({ name, query: [...url.searchParams], headers: request.headers, raw: request.rawHeaders.join('\n') + '\n' + request.url + '\n' + text, body: text ? JSON.parse(text) : undefined, text });
      const answer = answers[name]?.();
      response.writeHead(answer ? 200 : 404, { 'Content-Type': 'application/json' });
      response.end(JSON.stringify(answer ?? {}));
    });
  });
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
  t.after(async () => { server.closeAllConnections(); await new Promise(resolve => server.close(resolve)); });
  return Object.assign(site, { base: `http://127.0.0.1:${server.address().port}` });
}

/** The fields of a body as the list writes them: `runs[].steps[].model`; those of an address with a `?` before them. */
function fieldsOf(value, path = '') {
  if (Array.isArray(value)) return value.length ? [...new Set(value.flatMap(item => fieldsOf(item, `${path}[]`)))] : [];
  if (value && typeof value === 'object') return Object.entries(value).flatMap(([key, item]) => fieldsOf(item, path ? `${path}.${key}` : key));
  return value === null || value === undefined ? [] : [path];
}
const sentBy = requests => [...new Set(requests.flatMap(({ name, query, body }) => [...query.map(([key]) => `${name} ?${key}`), ...fieldsOf(body).map(field => `${name} ${field}`)]))].sort();

/** The list a person reads: a heading for each request, and a row for each field. */
function written() {
  const listed = [];
  let request;
  for (const line of readFileSync(join(__dirname, '..', 'docs', 'operations-web-fields.md'), 'utf8').replace(/\r\n/g, '\n').split('\n')) {
    request = /^## `((?:GET|POST) \/[\w/-]+)`$/.exec(line)?.[1] ?? (line.startsWith('## ') ? undefined : request);
    const field = request && /^\| `([^`]+)` \| \S/.exec(line)?.[1];
    if (field) listed.push(`${request} ${field}`);
  }
  assert.equal(new Set(listed).size, listed.length, 'no field is there twice');
  return listed.sort();
}

/** The fields a type of the source can have, as `fieldsOf` writes those of a body: one that is optional and that no test sets is found here. */
function typeFields(file, name, path = '') {
  const source = join(__dirname, '..', 'src', file);
  const program = ts.createProgram([source], { target: ts.ScriptTarget.ES2022, module: ts.ModuleKind.Node16, moduleResolution: ts.ModuleResolutionKind.Node16, strict: true, skipLibCheck: true, noEmit: true });
  const checker = program.getTypeChecker(), declared = program.getSourceFile(source).statements.find(item => item.name?.text === name);
  const walk = (type, at) => {
    if (type.isUnion()) return type.types.flatMap(item => walk(item, at));
    if (checker.isArrayType(type)) return walk(checker.getTypeArguments(type)[0], `${at}[]`);
    if (type.flags & (ts.TypeFlags.Undefined | ts.TypeFlags.Null)) return [];
    if (!(type.flags & (ts.TypeFlags.Object | ts.TypeFlags.Intersection))) return [at];
    return checker.getPropertiesOfType(type).flatMap(item => walk(checker.getTypeOfSymbolAtLocation(item, declared), at ? `${at}.${item.name}` : item.name));
  };
  return [...new Set(walk(checker.getTypeAtLocation(declared), path))];
}

/** A project in which everything there is to send is there. */
function fullProject(t, site) {
  const root = mkdtempSync(join(tmpdir(), 'xdev-fields-'));
  t.after(() => rmSync(root, { recursive: true, force: true, maxRetries: 5 }));
  const folder = join(root, 'shop');
  mkdirSync(join(folder, 'api'), { recursive: true }); // where the task of the plan works
  // The folders were chosen: one more is not sent, and one task of the plan works there. Another one was chosen in the other host of the computer.
  const infra = join(root, 'infra'), web = join(root, 'web'), record = { source: '5'.repeat(16), folders: [{ path: pathKey(folder), name: 'shop', project: { id: 'c'.repeat(16), name: 'shop' }, sent: true, since: 0 }, { path: pathKey(infra), name: 'infra', project: { id: 'd'.repeat(16), name: 'infra' }, sent: false }, { path: pathKey(web), name: 'web', project: { id: 'e'.repeat(16), name: 'web' }, sent: true, since: 0 }] };
  mkdirSync(join(root, 'data', 'squad-state'), { recursive: true });
  writeFileSync(join(root, 'data', 'squad-state', `${workspaceKey(`file://${folder}`)}.folders.json`), JSON.stringify({ [`xdevAi.observe.folders ${site.base}`]: record }));
  const consent = { base: site.base, activity: true, documents: true, library: true, approvals: true, approvalKinds: ['plan', 'step', 'stage', 'merge', 'push', 'deploy'], folders: [] };
  const host = stubHost({
    folders: [{ name: 'shop', path: folder }], dataFolder: join(root, 'data'), secrets: { 'xdevAi.observe.connection': JSON.stringify({ base: site.base, token }) },
    settings: { ...Object.fromEntries(['enabled', 'activity', 'documents', 'library', 'approvals'].map(key => [`xdevAi.observe.${key}`, true])), 'xdevAi.observe.url': site.base, 'xdevAi.observe.approvalKinds': consent.approvalKinds, 'xdevAi.squad.approveAllKinds': ['plan', 'step', 'stage', 'merge'] },
    // What both sides agreed on before: these three were deleted here since.
    state: { 'xdevAi.observe.agreed': consent, 'xdevAi.observe.library': { server: site.base, rev: 1, base: { skills: { Gone: skillHash(site.gone) }, memory: { gone: noteHash({ text: 'old', pinned: false }) }, artifacts: { gone: 'g'.repeat(16) } } } }
  });
  const now = Date.now(), at = now - 60_000;
  const step = { role: 'Implement', profile: 'Max', brief: 'Build it', status: 'done', tests: '5 passed', attempts: 1, costUsd: 0.5, tokens: 10, ms: 10, model: 'opus', effort: 'high' };
  const run = (id, extra) => ({ id, request: id, prompt: id, time: at, status: 'done', finished: now, costUsd: 0.5, sessions: [], steps: [step], ...extra });
  const tree = (extra = {}) => ({ target: '.', repo: folder, path: join(folder, 'wt'), base: 'b0', branch: 'xdev/squad/x', commit: 'c1', files: 3, ...extra });
  const url = 'https://git.example.com/shop/-/merge_requests/1';
  const deploy = {
    from: 'main', to: 'live', url, open: 'https://shop.example.com', time: now - 500, health: { status: 200, time: now }, state: 'up', mergedAt: now - 400, liveAt: now - 300, pipeline: { status: 'success', url: 'https://git.example.com/p/1' }
  };
  const squad = {
    snapshot: () => ({
      busyRuns: ['works'], approver: 'human',
      runs: [
        run('works', { status: 'active', finished: undefined, steps: [{ ...step, status: 'running' }] }), run('waits', { status: 'active', finished: undefined, steps: [{ ...step, status: 'pending' }] }),
        run('blocked', { status: 'active', finished: undefined, steps: [{ ...step, status: 'blocked', question: 'Which port?' }] }),
        run('merged', { batch: 'batch-1', combinedInto: 'other', trees: [tree({ merged: now, pushed: { time: now - 1000, url }, deploy })], verify: { started: at, time: now, checks: [{ repo: '.', command: 'npm test', ok: true, code: 0, ms: 5, output: '' }] } }),
        run('forced', { trees: [tree({ merged: now })], override: { time: now, action: 'merge', actions: ['merge'], state: 'unchecked', reasons: ['No verify command ran on this run.'] } }),
        run('ready', { trees: [tree()] }), run('pushed', { trees: [tree({ pushed: { time: now, url } })] }), run('elsewhere', { batch: 'batch-1', trees: [tree({ repo: infra })] }),
        run('there', { trees: [tree(), tree({ target: 'web', repo: web })] })
      ],
      workflow: { id: 'w1', version: 2, brief: 'A shop', issue: { number: 7, title: 'A shop', url: 'https://git.example.com/i/7' }, approved: ['The requirements'], draft: 'The design', time: at, runs: ['merged'], planId: 'p0' },
      plan: {
        id: 'p1', parallel: true, jobs: [{ role: 'Implement', brief: 'Build it', profile: 'Max', kind: 'claude', accountId: 'a', repo: 'api', model: 'opus' }],
        preflight: squad.checking ? 'running' : [{ level: 'note', code: 'x', text: 'No CodeGraph index.' }]
      }
    }),
    currentStep: () => 0, defaultBudget: () => 1, pendingSource: () => ({ ...offerSourceOf(squad), maxParallel: 3, working: 1 }), approveSnapshots: new ApproveSnapshots(),
    stepActivity: async () => ({ source: 'live', since: at, step: 0, role: 'Implement', counts: { reads: 1, edits: 1, commands: 1, problems: 0 }, items: [{ n: 1, kind: 'read', text: 'src/a.ts', time: now }] }),
    workflowReport: () => '# Report', evidenceFile: () => ({ markdown: '# Evidence' }),
    delivery: { web: { pushTarget: async () => ({ target: 'main', title: 'A page' }), deployTargets: () => [{ repo: 'shop', from: 'main', to: 'live' }] } },
    customizations: new SquadCustomizations(host.store.workspaceState), memory: new SquadMemory(host.store.workspaceState), artifacts: new SquadArtifacts(join(root, 'artifacts'))
  };
  const audit = { record: async () => {}, read: async () => [{ at: new Date(now).toISOString(), source: 'user', action: 'squad_send', ok: false, error: 'It failed.', details: { prompt: 'private' }, project: folder }] };
  const link = createObserve(host, squad, audit, {
    version: '1.0.0', here: 'page', overview: async () => ({ accounts: [{ name: 'Max', provider: 'Claude Code', plan: 'max', state: 'ok', windows: [{ label: '5h', usedPercent: 10 }] }], runs: [{ id: 'blocked', state: 'blocked', question: 'Which port?' }] }),
    knowledge: async () => ({ index: { remote: 'https://git.example.com/kb', branch: 'main', head: 'a'.repeat(40), headDate: new Date(now).toISOString(), recent: ['a'.repeat(40)], entry: 'README.md', total: 1, entries: [{ path: 'README.md', title: 'Handbook', size: 10, hash: 'b'.repeat(40), commit: 'a'.repeat(40), date: new Date(now).toISOString() }] } })
  });
  t.after(() => link.dispose());
  return { host, squad, link };
}

test('check 10: every field that is sent is on the written list, and every line of the list is sent', { timeout: 60_000 }, async t => {
  const site = await recorder(t);
  const { host, squad, link } = fullProject(t, site);
  await squad.customizations.saveSkill({ name: 'Mine', description: 'd', instructions: 'Do it.', enabled: true });
  await squad.memory.merge([{ id: 'n1', text: 'Use pnpm.', source: 'You', pinned: true, time: 1, repo: 'api', paths: ['src/**'], roles: ['Implement'], tags: ['build'] }]);
  await squad.artifacts.save({ name: 'Design', kind: 'markdown', description: 'd', content: '# Design' }, 'Linh');
  await squad.observe.push();
  squad.checking = true;
  await squad.observe.push();
  // A yes this machine cannot carry out: its answer goes with the next picture.
  site.decisions.push({ id: 'd'.repeat(16), offer: 'e'.repeat(16), kind: 'plan', seal: 'f'.repeat(64), by: 'Linh', user: 'linh', age: 10 });
  await until(() => site.requests.some(({ body }) => body?.decided), 'the answer to a decision', 20_000);
  // Connecting again, with the browser.
  Object.assign(host.ui, { input: async () => site.base, pick: async items => items[0], pickMany: async () => undefined });
  await link.connect();

  const sent = sentBy(site.requests), listed = written();
  assert.deepEqual(sent.filter(field => !listed.includes(field)), [], 'these are sent and not on the list in docs/operations-web-fields.md');
  assert.deepEqual(listed.filter(field => !sent.includes(field)), [], 'these are on the list and nothing sends them');
  // The token goes in one header, to one address, and nowhere else.
  for (const { headers, name, raw } of site.requests) {
    assert.equal(headers.authorization, name.startsWith('POST /api/connect') ? undefined : `Bearer ${token}`, name);
    assert.equal(raw.split(token).length - 1, headers.authorization ? 1 : 0, name);
  }
});

test('check 10: the written list has every field the types of what is sent can have, and every request the source makes', { timeout: 60_000 }, () => {
  const listed = written(), text = readFileSync(join(__dirname, '..', 'docs', 'operations-web-fields.md'), 'utf8').replace(/\r\n/g, '\n');
  for (const [request, file, name, path] of [
    ['POST /api/ingest', 'observe.ts', 'ObservePayload', ''], ['POST /api/machine/knowledge', 'knowledge.ts', 'KnowledgeIndex', 'knowledge'],
    ['POST /api/machine/library', 'squad-memory.ts', 'MemoryNote', 'memory.upsert[]']
  ]) {
    const fields = typeFields(file, name, path);
    assert.ok(fields.length > 5, `${name} was read`);
    assert.deepEqual(fields.map(field => `${request} ${field}`).filter(field => !listed.includes(field)), [], `these fields of ${name} are not on the list`);
  }
  const paths = [...readFileSync(join(__dirname, '..', 'src', 'observe-link.ts'), 'utf8').matchAll(/['`](\/api\/[\w/]+)/g)].map(match => match[1]);
  assert.ok(paths.length > 5);
  for (const path of paths) assert.match(text, new RegExp(`^## \`(GET|POST) ${path}\`$`, 'm'));
});

test('check 10: a secret, a token and the folder of an account in the state of a daemon are in no request', { timeout: 120_000 }, async t => {
  const site = await recorder(t);
  const secret = { github: `ghp_${'A1b2'.repeat(9)}`, key: `sk-ant-${'Zz09'.repeat(8)}`, word: 'correct-horse-battery' };
  const { daemon, data, path, visit, planned, api } = await openFlow(t, { tasks: [{ role: 'Implement', brief: `Write NEW.md with token=${secret.word}. Then stop` }] });
  const page = await visit();
  const [account] = (await api('/api/accounts/list', {}).catch(() => ({ accounts: [] }))).accounts ?? [];
  const core = await daemon.cores.open(path);
  const profiles = await daemon.accounts.profiles.list();
  const folder = profiles[0].configDir;
  assert.ok(folder.startsWith(data), `${JSON.stringify(account)} is kept in the data folder`);
  await planned(page);

  const { teamChat } = core.controller, { host } = core;
  await host.secrets.store('xdevAi.observe.connection', JSON.stringify({ base: site.base, token }));
  await host.store.workspaceState.update('xdevAi.observe.agreed', { base: site.base, activity: true, documents: true, library: true, approvals: true, approvalKinds: ['plan', 'step', 'stage', 'merge', 'push', 'deploy'] });
  for (const key of ['enabled', 'activity', 'documents', 'library', 'approvals']) await host.settings.update(`xdevAi.observe.${key}`, true, 'workspace');
  await host.settings.update('xdevAi.observe.url', site.base, 'workspace');

  // The state of the project holds them wherever a text can be: in a request, a question, a title, a stage, an error.
  const dirty = `See ${folder}/settings.json, ${homedir()}/notes.txt and ${path}/a.ts with ${secret.github} and api_key=${secret.key}`;
  const file = join(data, 'squad-state', `${daemonWorkspaceKey(path)}.json`);
  const edit = change => { const state = JSON.parse(readFileSync(file, 'utf8')); change(state['squadChat.v1']); writeFileSync(file, JSON.stringify(state)); };
  edit(chat => {
    const [run] = chat.runs;
    Object.assign(run, { title: dirty, request: dirty, prompt: dirty });
    Object.assign(run.steps[0], { status: 'blocked', question: dirty });
    chat.runs.push({ ...structuredClone(run), id: 'failed-run', steps: [{ ...run.steps[0], status: 'failed', question: undefined, summary: dirty }] });
    chat.workflow = { id: 'w1', version: 2, brief: dirty, approved: [`# Requirements\n${dirty}`], draft: dirty, time: Date.now() };
  });
  await core.audit.record('user', 'squad_send', false, { prompt: dirty }, new Error(dirty));
  await until(() => teamChat.snapshot().workflow?.id === 'w1', 'the state');
  site.requests.length = 0;
  await teamChat.observe.push();

  const picture = site.requests.find(({ name, body }) => name === 'POST /api/ingest' && body);
  assert.ok(picture.body.runs.length >= 2 && picture.body.documents.length && picture.body.offers.length && picture.body.audit.some(({ error }) => error), 'the picture has all of it');
  // Whole in a document; a title is cut, and nothing of a folder or a secret is left at its end.
  assert.match(picture.body.documents[0].text, /See <data>[\\/]\S+[\\/]settings\.json, ~\/notes\.txt and shop\/a\.ts with \*\*\* and api_key=\*\*\*$/m);
  assert.match(picture.body.runs.find(({ id }) => id === 'failed-run').title, /^See <data>[\\/]claude[\\/].*…$/);
  const key = readFileSync(join(data, 'daemon.key')), kept = readFileSync(join(data, 'secrets.json'), 'utf8');
  const tokens = [...kept.matchAll(/"((?:xdv_|xdm_)?[A-Za-z0-9_-]{32,})"/g)].map(match => match[1]).filter(text => text !== token);
  // In a body, a path of Windows has each of its backslashes twice.
  const holds = (raw, value) => raw.includes(value) || raw.includes(JSON.stringify(value).slice(1, -1));
  for (const { raw, name, text } of site.requests) {
    for (const [what, value] of Object.entries({ ...secret, folder, data, home: homedir(), project: path, 'daemon.key': key.toString('hex'), 'daemon.key in base64': key.toString('base64') })) assert.ok(!holds(raw, value), `${name} holds ${what}: ${text.slice(0, 400)}`);
    for (const value of tokens) assert.ok(!raw.includes(value), `${name} holds a secret of the daemon`);
    assert.ok(!text.includes(token), `${name} holds the token of the machine outside its header`);
  }
  const listed = written();
  assert.deepEqual(sentBy(site.requests).filter(field => !listed.includes(field)), [], 'the daemon sends nothing that is not on the list');
});
