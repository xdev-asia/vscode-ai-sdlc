// Which host of a computer sends a project: src/observe-turn.ts. The two hosts together are in test/daemon-observe.test.cjs.
const assert = require('node:assert/strict');
const { existsSync, mkdtempSync, rmSync } = require('node:fs');
const { tmpdir } = require('node:os');
const { join } = require('node:path');
const { test } = require('node:test');
const { ObserveTurn } = require('../dist/observe-turn.js');

function folder(t) {
  const root = mkdtempSync(join(tmpdir(), 'xdev-turn-'));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  return root;
}

test('a host that ends while it takes the turn leaves no file behind', async t => {
  const root = folder(t);
  await Promise.all(Array.from({ length: 40 }, async (_, index) => {
    const file = join(root, String(index), 'k.observe.json'), host = new ObserveTurn(file, 'VS Code');
    const taken = host.other();
    await new Promise(resolve => setTimeout(resolve, index % 8));
    host.release();
    await taken;
    assert.equal(existsSync(file), false, `released after ${index % 8} ms`);
  }));
});

test('of two hosts that start together only one is told to send', async t => {
  const root = folder(t);
  await Promise.all(Array.from({ length: 40 }, async (_, index) => {
    const file = join(root, `${index}.observe.json`), hosts = ['VS Code', 'The xDev AI page'].map(name => new ObserveTurn(file, name));
    const others = await Promise.all(hosts.map(async (host, at) => {
      await new Promise(resolve => setTimeout(resolve, at * (index % 4)));
      return host.other();
    }));
    assert.equal(others.filter(other => other === undefined).length, 1, JSON.stringify(others));
  }));
});

test('a host can look who sends without taking the turn', async t => {
  const file = join(folder(t), 'k.observe.json'), clock = { now: 1_000_000 };
  const [code, page] = ['VS Code', 'The xDev AI page'].map(name => new ObserveTurn(file, name, () => clock.now));
  assert.equal(await page.look(), undefined);
  assert.equal(existsSync(file), false);
  await code.other();
  assert.deepEqual([await page.look(), await code.look()], ['VS Code', undefined]);
  clock.now += 91_000;
  assert.equal(await page.look(), undefined);
});

test('a host renews its turn while a long sync goes on, and takes none that is not its own', async t => {
  const file = join(folder(t), 'k.observe.json'), clock = { now: 1_000_000 }, now = () => clock.now;
  const code = new ObserveTurn(file, 'VS Code', now), page = new ObserveTurn(file, 'The xDev AI page', now);
  assert.equal(await code.other(), undefined);
  for (let round = 0; round < 5; round++) {
    clock.now += 40_000;
    await code.renew();
    assert.equal(await page.other(), 'VS Code', `after ${40 * (round + 1)} s`);
  }
  await page.renew();
  assert.equal(await page.look(), 'VS Code');
  code.release();
  await code.renew();
  assert.equal(await page.other(), undefined);
});
