const assert = require('node:assert/strict');
const { test } = require('node:test');
const { addCounts, cacheHitRate, percent, readCounts, sumCounts, totalOf } = require('../dist/squad-tokens.js');

const counts = { input: 12, cacheCreation: 3_000, cacheRead: 40_000, output: 900 };

test('the cache hit rate is what was read from the cache over everything read, not counting output', () => {
  assert.equal(cacheHitRate(counts), 40_000 / 43_012);
  assert.equal(cacheHitRate({ input: 0, cacheCreation: 0, cacheRead: 0, output: 500 }), undefined, 'nothing was read');
  assert.equal(cacheHitRate({ input: 10, cacheCreation: 0, cacheRead: 0, output: 0 }), 0);
  assert.equal(percent(40_000 / 43_012), 93);
});

test('counts add and total', () => {
  assert.equal(totalOf(counts), 43_912);
  assert.deepEqual(addCounts(counts, { input: 1, cacheCreation: 2, cacheRead: 3, output: 4 }), { input: 13, cacheCreation: 3_002, cacheRead: 40_003, output: 904 });
  assert.deepEqual(addCounts(undefined, counts), counts);
  assert.deepEqual(addCounts(undefined, undefined), { input: 0, cacheCreation: 0, cacheRead: 0, output: 0 });
});

test('counts are read back only when all four are non-negative numbers', () => {
  assert.deepEqual(readCounts(counts), counts);
  assert.equal(readCounts({ ...counts, input: -1 }), undefined);
  assert.equal(readCounts({ ...counts, output: '9' }), undefined);
  assert.deepEqual(readCounts({ output: 7 }), { input: 0, cacheCreation: 0, cacheRead: 0, output: 7 }, 'a missing key is 0, as tokenUsage reads a partial usage');
  assert.equal(readCounts({}), undefined);
  assert.equal(readCounts({ output: 7, input: -1 }), undefined);
  assert.equal(readCounts('none'), undefined);
  assert.equal(readCounts(undefined), undefined);
});

test('a set of records reports the counts it has and how many steps had them', () => {
  assert.deepEqual(sumCounts([{ usage: counts, tokens: 43_912 }, { usage: counts, tokens: 43_912 }, { tokens: 5_000 }, {}]), {
    usage: { input: 24, cacheCreation: 6_000, cacheRead: 80_000, output: 1_800 }, stepsWithCounts: 2, steps: 3
  }, 'a step that used nothing, such as one that has not run, is not one of the steps');
  assert.deepEqual(sumCounts([{ tokens: 10 }, {}]), { stepsWithCounts: 0, steps: 1 });
});
