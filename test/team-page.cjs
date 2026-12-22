// A person at the section Team of a daemon's page, for the tests that connect a project to an operations web.
const assert = require('node:assert/strict');
const { until } = require('./daemon-page.cjs');

const extras = ['activity', 'documents', 'library', 'approvals'];
const kinds = ['plan', 'step', 'stage', 'merge', 'push', 'deploy'];

/** A page of the project with what a person answers: `answers(question)` gives the value of a dialog, `undefined` to close it. */
async function person(page, path) {
  const tab = await page();
  const say = action => tab.send({ channel: 'view:squad', type: 'message', project: path, message: { type: 'project', action } });
  tab.send({ channel: 'view:squad', type: 'visible', project: path, visible: true });
  tab.send({ channel: 'view:squad', type: 'message', project: path, message: { type: 'ready' } });
  const state = () => tab.got.findLast(({ channel, message }) => channel === 'view:squad' && message?.type === 'state')?.message;
  await until(state, 'the state');
  const seen = new Set();
  const asked = [];
  /** Answers every dialog as it comes, until `done` holds. */
  const answers = (give, done, what) => until(async () => {
    for (const request of tab.got.filter(({ channel, type }) => channel === 'ui' && type === 'request')) {
      if (seen.has(request.id) || request.kind === 'progress') continue;
      if (request.kind === 'notify' && !request.payload.modal) continue;
      seen.add(request.id);
      asked.push(request);
      tab.send({ channel: 'ui', type: 'answer', id: request.id, value: await give(request) });
    }
    return done();
  }, what, 20_000);
  const notices = pattern => tab.got.filter(({ channel, type, kind, payload }) => channel === 'ui' && type === 'request' && kind === 'notify' && !payload.modal && pattern.test(payload.text));
  const team = () => state()?.project?.team;
  return { tab, say, state, asked, answers, notices, team };
}

const labels = payload => payload.items.map(({ label }) => label);
/** The answers of a person who connects: `way` is the label of how the machine signs in. */
function connecting(site, { way = 'Paste a machine token', share = ['activity', 'documents', 'library'], allow = ['plan', 'step', 'stage'] } = {}) {
  return async ({ kind, payload }) => {
    if (kind === 'openExternal') {
      const code = new URL(payload.url).searchParams.get('connect');
      if (code) assert.equal((await site.linh('/api/connect/answer', { code, allow: true })).status, 200);
      return true;
    }
    if (kind === 'input') return /address/.test(payload.title) ? site.base : site.machine.token;
    if (kind === 'pick') return labels(payload).indexOf(way);
    if (kind === 'pickMany') return (payload.items.length === extras.length ? extras.map((key, index) => share.includes(key) ? index : -1) : kinds.map((key, index) => allow.includes(key) ? index : -1)).filter(index => index >= 0);
    return payload.buttons[0];
  };
}
async function connect(site, user, options) {
  user.say('connectWeb');
  await user.answers(connecting(site, options), () => user.notices(/^This project is now sent to/)[0] ?? failed(user), 'the end of connecting');
}
/** An error the page showed ends the wait with its text. */
function failed(user) {
  const [error] = user.notices(/./).filter(({ payload }) => payload.level === 'error');
  if (error) throw new Error(`The page says: ${error.payload.text}`);
  return undefined;
}

module.exports = { connect, connecting, failed, labels, person };
