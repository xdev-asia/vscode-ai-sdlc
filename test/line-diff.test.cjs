const assert = require('node:assert/strict');
const { test } = require('node:test');
const { folded, lineDiff } = require('../dist/daemon/web/line-diff.js');

const text = lines => lines.map(({ kind, text }) => `${{ same: ' ', added: '+', removed: '-' }[kind]}${text}`);

test('shared lines stay, and the others are removed or added in order', () => {
  assert.deepEqual(text(lineDiff('a\nb\nc\nd\n', 'a\nx\nc\nd\ne\n')), [' a', '-b', '+x', ' c', ' d', '+e']);
  assert.deepEqual(text(lineDiff('', 'a\n')), ['+a']);
  assert.deepEqual(text(lineDiff('a\r\nb', 'a\nb\n')), [' a', ' b']);
  assert.deepEqual(lineDiff('', ''), []);
});

test('both sides can be read back from the diff', () => {
  const words = 'one two three four five six seven'.split(' ');
  let seed = 7;
  const next = () => (seed = (seed * 1103515245 + 12345) % 2147483648) / 2147483648;
  for (let round = 0; round < 200; round++) {
    const side = () => Array.from({ length: Math.floor(next() * 12) }, () => words[Math.floor(next() * words.length)]);
    const [left, right] = [side(), side()];
    const lines = lineDiff(left.join('\n'), right.join('\n'));
    assert.deepEqual(lines.filter(({ kind }) => kind !== 'added').map(line => line.text), left);
    assert.deepEqual(lines.filter(({ kind }) => kind !== 'removed').map(line => line.text), right);
  }
});

test('a very long change is shown whole instead of compared line by line', () => {
  const many = prefix => Array.from({ length: 5_000 }, (_, index) => `${prefix}${index}`).join('\n');
  const lines = lineDiff(many('a'), many('b'));
  assert.deepEqual([lines.length, lines[0].kind, lines.at(-1).kind], [10_000, 'removed', 'added']);
});

test('long unchanged parts are left out, with a few lines around each change', () => {
  const left = Array.from({ length: 30 }, (_, index) => `l${index}`);
  const right = left.with ? left.with(15, 'x') : left.map((line, index) => (index === 15 ? 'x' : line));
  const shown = folded(lineDiff(left.join('\n'), right.join('\n')));
  assert.deepEqual([shown[0], shown.length, shown.at(-1)], [{ kind: 'skipped', count: 12 }, 10, { kind: 'skipped', count: 11 }]);
  assert.deepEqual(folded(lineDiff('a', 'a')), [{ kind: 'skipped', count: 1 }]);
});
