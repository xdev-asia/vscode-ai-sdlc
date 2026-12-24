// The list of what a frame may ask for (src/daemon/web/view-messages.ts) is what the views send and the core answers, and nothing else.
const assert = require('node:assert/strict');
const { readFileSync } = require('node:fs');
const { join } = require('node:path');
const { test } = require('node:test');
const { passes, viewMessageTypes } = require('../dist/daemon/web/view-messages.js');

const read = (...names) => readFileSync(join(__dirname, '..', ...names), 'utf8');
const sorted = values => [...new Set(values)].sort();
/** The body of a function that starts a line and ends with a `}` that starts one. */
const body = (source, name) => { const from = source.indexOf(`export async function ${name}(`); assert.ok(from >= 0, name); return source.slice(from, source.indexOf('\n}', from)); };

test('the board: the types it posts, the types the core answers, and the list are the same', () => {
  const posted = [...read('media', 'kanban.js').matchAll(/postMessage\(\{ type: '(\w+)'/g)].map(match => match[1]);
  const code = body(read('src', 'squad-messages.ts'), 'receiveBoardMessage');
  const answered = [...code.matchAll(/type === '(\w+)'/g)].map(match => match[1]).concat(/\[('move'[^\]]+)\]/.exec(code)[1].match(/\w+/g));
  assert.deepEqual(sorted(posted), sorted(viewMessageTypes.board));
  assert.deepEqual(sorted(answered), sorted(viewMessageTypes.board));
});

test('the Squad view: every type the core answers is on the list, and nothing more', () => {
  const code = body(read('src', 'squad-messages.ts'), 'receiveViewMessage');
  // The types are compared one by one, or are the cases of the last switch, two levels less deep than the actions of a type.
  const compared = [...code.matchAll(/message\.type === '(\w+)'/g)].map(match => match[1]);
  const cases = [...code.matchAll(/^ {4}case '(\w+)'/gm)].map(match => match[1]);
  assert.ok(compared.length && cases.length, 'the function was read');
  // `ready` is answered by the controller, before this function.
  assert.deepEqual(sorted(['ready', ...compared, ...cases]), sorted(viewMessageTypes.squad));
});

test('the Squad view posts no type that is not on the list', () => {
  const sources = ['squad.js', 'squad-chat.js', 'squad-workspace.js'].map(name => read('media', name));
  const literal = sources.flatMap(text => [...text.matchAll(/postMessage\(\{ type: '(\w+)'/g)].map(match => match[1]));
  assert.ok(literal.includes('ready') && literal.includes('squadChat'));
  for (const type of literal) assert.ok(viewMessageTypes.squad.includes(type), type);
});

test('only an object with a type of its own view passes', () => {
  assert.equal(passes('squad', { type: 'squadChat', action: 'send' }), true);
  for (const message of [undefined, null, 'ready', ['ready'], {}, { type: 'move' }, { type: 'evil' }, { type: ['ready'] }, { type: 'constructor' }]) assert.equal(passes('squad', message), false, JSON.stringify(message));
  assert.equal(passes('board', { type: 'squadChat' }), false);
});

test('the answer the page waits for is the one the daemon gives', async () => {
  const { answerType } = require('../dist/daemon/web/view-messages.js');
  const { SquadController } = require('../dist/squad-controller.js');
  for (const type of viewMessageTypes.squad.filter(type => type !== 'ready')) {
    const replies = [];
    const controller = Object.assign(Object.create(SquadController.prototype), { actions: Promise.resolve() });
    controller.receive({ type }, { alive: () => true, reply: answer => replies.push(answer.type), refused: () => 'no' });
    await controller.actions;
    assert.deepEqual(replies, [answerType('squad', { type })], type);
  }
  assert.equal(answerType('squad', { type: 'ready' }), undefined);
  assert.deepEqual(viewMessageTypes.board.filter(type => answerType('board', { type })), ['move', 'teamRequest', 'teamStage', 'teamSync', 'approveAll']);
});
