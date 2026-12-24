// A workspace with several folders and a real operations web, for the tests of docs/specs/2026-12-23-folder-projects-design.md.
const assert = require('node:assert/strict');
const { execFileSync } = require('node:child_process');
const { mkdirSync, mkdtempSync, realpathSync, rmSync } = require('node:fs');
const { tmpdir } = require('node:os');
const { join } = require('node:path');
const { setTimeout: wait } = require('node:timers/promises');
const { withAdmin } = require('./ops-site.cjs');
const { stubHost } = require('./stub-host.cjs');
const { createObserve } = require('../dist/observe-link.js');
const { ObserveTurn } = require('../dist/observe-turn.js');
const { ApproveSnapshots, offerSourceOf } = require('../dist/squad-approve-all.js');
const { SquadArtifacts } = require('../dist/squad-artifacts.js');
const { SquadCustomizations } = require('../dist/squad-customizations.js');
const { SquadMemory } = require('../dist/squad-memory.js');
const { workspaceKey } = require('../dist/squad-state.js');

/** What went to the site, as { path, body, text }; `answer` may answer a request in its place. */
const traffic = { sent: [], answer: undefined };
const realFetch = globalThis.fetch;
globalThis.fetch = async (url, options = {}) => {
  const path = String(url).replace(/^http:\/\/[^/]+/, ''), machine = Boolean(options.headers?.Authorization ?? options.headers?.authorization);
  if (machine) traffic.sent.push({ path, body: options.body ? JSON.parse(options.body) : undefined, text: `${path} ${options.body ?? ''}` });
  return (machine && traffic.answer?.(path, options.body)) || realFetch(url, options);
};
const pictures = name => traffic.sent.filter(({ path, body }) => path === '/api/ingest' && body && (!name || body.project.name === name)).map(({ body }) => body);
const lastOf = name => pictures(name).at(-1);

/** The site with linh, and a folder for the clones of linh's computer. */
async function world(t) {
  t.mock.timers.enable({ apis: ['setInterval'] });
  Object.assign(traffic, { sent: [], answer: undefined });
  const site = await withAdmin(t, undefined, Date.now()), root = realpathSync(mkdtempSync(join(tmpdir(), 'xdev-folders-')));
  const linh = await site.addUser('linh', 'Member'), machine = await site.addMachine('linh'), links = [];
  t.after(() => { for (const link of links) link.dispose(); rmSync(root, { recursive: true, force: true, maxRetries: 5 }); });
  const clone = (name, remote = `https://git.example.com/shop/${name}.git`) => {
    const path = join(root, name);
    mkdirSync(path, { recursive: true });
    execFileSync('git', ['init', '-q'], { cwd: path });
    if (remote) execFileSync('git', ['remote', 'add', 'origin', remote], { cwd: path });
    return { name, path };
  };
  /**
   * A host with this workspace open. `like` is an earlier one with the same data folder; with `again` it is that host after a restart, with its agreement and
   * token. `pick`: the names of the folders a person picks (default: what is picked beforehand). `untitled`: the workspace was not saved to a file.
   * `at`: another site to connect to, with its token.
   */
  const open = (folders, { like, again, here = 'window', token = machine.token, name = here === 'page' ? 'The xDev AI page' : 'VS Code', runs = like?.squad.runs ?? [], file = 'shop', untitled = false } = {}) => {
    const data = like?.data ?? mkdtempSync(join(root, 'data-'));
    const self = { data, pick: undefined, asked: [], notices: [], calls: [], audited: [], errors: [] };
    const host = stubHost({
      folders, dataFolder: data, workspaceFile: untitled ? 'untitled:/untitled-1' : `file://${join(root, `${file}.code-workspace`)}`,
      answers: {
        input: ({ title }) => /address/.test(title) ? self.at?.base ?? site.base : self.at?.token ?? token,
        pick: items => items.find(item => item.way === (again ? 'keep' : 'token')) ?? items.find(item => item.way === 'token'),
        pickMany(items, { title }) {
          self.asked.push({ title, items });
          if (/what else/.test(title)) return items.filter(item => self.share.includes(item.key));
          if (/say yes/.test(title)) return items;
          return items.filter(item => self.pick ? self.pick.includes(item.label) : item.picked);
        },
        notify(level, text, options = {}) {
          (options.modal ? self.asked : self.notices).push({ level, text, ...options });
          return options.modal ? options.buttons[0] : undefined;
        }
      }
    });
    if (again) {
      host.store = like.host.store;
      host.secrets = like.host.secrets;
      host.settings = like.host.settings;
    }
    const squad = {
      runs, busyRuns: [], approver: 'human', snapshot() { return { runs: this.runs, busyRuns: this.busyRuns, workflow: this.workflow, plan: this.plan, approver: this.approver }; },
      currentStep: item => item.steps.findIndex(step => step.status !== 'done'), stepActivity: async () => undefined, workflowReport: () => '# Report', evidenceFile: () => ({ markdown: '# Evidence' }), defaultBudget: () => undefined,
      runStep: async id => { self.calls.push(['runStep', id]); return { finished: new Promise(() => {}) }; },
      approveSnapshots: new ApproveSnapshots(), pendingSource: () => ({ ...offerSourceOf(squad), maxParallel: 3, working: squad.busyRuns.length }), batchApplied() {},
      customizations: new SquadCustomizations(host.store.workspaceState), memory: new SquadMemory(host.store.workspaceState), artifacts: new SquadArtifacts(join(root, 'artifacts', file))
    };
    if (like) Object.assign(squad, { workflow: like.squad.workflow, plan: like.squad.plan });
    const link = createObserve(host, squad, { record: async (...entry) => { self.audited.push(entry); }, read: async () => self.audit ?? [] }, {
      version: '1.0.0', here, knowledge: async () => self.knowledge, turn: new ObserveTurn(join(data, 'squad-state', `${workspaceKey(host.workspace.identity())}.observe.json`), name),
      overview: async () => (await self.slow?.(), { accounts: [{ name: 'Max', provider: 'Claude Code', plan: 'max', state: 'ok', windows: [{ label: '5h', usedPercent: 10 }] }], runs: squad.runs.map(item => ({ id: item.id, title: item.prompt, state: item.steps[0].question ? 'blocked' : 'working', question: item.steps[0].question })) })
    });
    links.push(link);
    return Object.assign(self, {
      host, squad, link, token, share: ['documents'],
      connect: options => { Object.assign(self, options); return link.connect(); },
      folders: pick => { self.pick = pick; return link.folders(); },
      push: () => squad.observe.push(),
      status: () => squad.observe.status(),
      close: () => link.dispose(),
      /** As after an update from 0.44.0: an agreement with no word of folders, and no record of them. */
      async connectedBefore(own = token) {
        const extras = { activity: false, documents: self.share.includes('documents'), library: false, approvals: false };
        await host.store.workspaceState.update('xdevAi.observe.agreed', { base: site.base, ...extras });
        await host.secrets.store('xdevAi.observe.connection', JSON.stringify({ base: site.base, token: own }));
        for (const [key, value] of Object.entries({ url: site.base, enabled: true, ...extras })) await host.settings.update(`xdevAi.observe.${key}`, value, 'workspace');
      },
      /** Looks again, as the host does every second, until `check` holds. */
      async until(check, what) {
        for (const end = Date.now() + 20_000; Date.now() < end;) {
          t.mock.timers.tick(1_000);
          await wait(10);
          const value = await check();
          if (value) return value;
        }
        return assert.fail(`Waited in vain for ${what}.`);
      }
    });
  };
  /** The runs on the site, as their project's name, by id; and what they cost. */
  const state = async (who = site.admin) => (await who('/api/state')).data;
  const shown = async () => {
    const { runs, projects } = await state(), names = new Map(projects.map(item => [item.id, item.name]));
    return Object.fromEntries(runs.map(item => [item.id, names.get(item.p)]).sort());
  };
  return { ...site, root, linh, machine, clone, open, state, shown, cost: async () => (await state()).runs.reduce((sum, item) => sum + item.cost, 0) };
}

const step = (extra = {}) => ({ role: 'Implement', profile: 'Max', brief: 'private', status: 'running', costUsd: 1, tokens: 10, ms: 60_000, attempts: 1, ...extra });
const run = (id, folders, extra = {}) => ({
  id, request: 'r', prompt: `Do ${id}`, time: Date.now() - 60_000, status: 'active', sessions: [], costUsd: 1, steps: [step()],
  trees: [folders].flat().map(({ name, path }, at) => ({ target: at ? name : '.', repo: path, path: `${path}-wt-${id}`, base: 'b0', branch: `xdev/squad/${id}` })), ...extra
});
const waiting = (id, folders, extra = {}) => run(id, folders, { steps: [step({ status: 'pending', costUsd: undefined })], costUsd: 0, ...extra });

/** Tells linh's phone of everything that starts to wait; what it was told comes in the list, as `step:<run>` or `plan:<workflow>`. */
function phone(w) {
  const told = [], picture = w.ops.push.picture.bind(w.ops.push);
  w.ops.push.picture = input => { const made = picture(input, () => ['linh']); told.push(...made.map(event => `${event.kind}:${event.run ?? event.workflow}`)); return made; };
  return told;
}

/** The file with the record of the folders of a window. */
const recordFile = window => join(window.data, 'squad-state', `${workspaceKey(window.host.workspace.identity())}.folders.json`);

module.exports = { world, step, run, waiting, traffic, pictures, lastOf, recordFile, phone };
