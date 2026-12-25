// The card of product owner mode in the page of the Squad view, from an idea to a Release draft: the same walk in a browser frame of the
// daemon (run-web-view.cjs) and in a window of VS Code (suite-owner.cjs). The stand-in for Claude Code is the one of test/daemon-flow.cjs.
const assert = require('node:assert/strict');
const { writeFileSync } = require('node:fs');
const { join } = require('node:path');

const ownerTasks = [{ role: 'Implement', brief: 'REQ-1: Write NEW.md' }, { role: 'Review', brief: 'REQ-1: Look at the change' }];

/**
 * `run(expression)` evaluates in the page of the view, whose Workflow tab is shown and where the mode is on; `folder` is one of the test.
 * Returns the titles of the card in the order they were shown.
 */
async function driveOwnerCard({ run, folder, shot = async () => {} }) {
  const titles = [];
  const until = async (expression, what, ms = 60_000) => {
    for (const end = Date.now() + ms; ;) {
      const title = await run(`document.getElementById('owner-card').hidden ? '' : document.getElementById('owner-title').textContent`);
      if (title && title !== titles.at(-1)) titles.push(title);
      const found = await run(expression);
      if (found) return found;
      if (Date.now() > end) throw new Error(`${what} did not come. The card: ${titles.join(' → ')}. ${await run(`document.getElementById('workflow-panel').innerText.slice(0, 600)`)}`);
      await new Promise(done => setTimeout(done, 50));
    }
  };
  const card = title => until(`${title}.test(document.getElementById('owner-title').textContent)`, `the card ${title}`);
  const text = id => run(`document.getElementById('${id}').innerText`);
  /** What of the tab a person can see. */
  const shown = id => run(`document.getElementById('${id}').offsetParent !== null`);
  const click = expression => until(`(() => { const button = ${expression}; if (!button || button.disabled || !button.offsetParent) return false; button.click(); return true; })()`, `the button ${expression}`);
  const button = id => `document.getElementById('${id}')`;

  await card(/^What is your idea\?$/);
  assert.deepEqual([await shown('owner-idea'), await shown('workflow-stages'), await shown('owner-more')], [true, false, true]);
  await shot('owner-idea');
  const gate = join(folder, 'design-may-go');
  await run(`document.getElementById('owner-idea').value = ${JSON.stringify(`A page about new things. Design waits for ${gate}`)}`);
  await click(button('owner-start'));

  await card(/^The requirements are ready$/);
  assert.match(await run(`document.getElementById('owner-draft').value`), /REQ-1: NEW\.md is there/);
  assert.equal(await text('owner-questions').then(value => value.replace(/\s+/g, ' ').trim()), 'Q-1: Which colour? Recommended: blue');
  assert.ok(await shown('owner-send-back'));
  await shot('owner-requirements');
  await click(button('owner-approve'));

  await card(/^Working · Design$/);
  assert.ok(await shown('owner-stop'));
  await shot('owner-working');
  await click(button('owner-stop'));

  await card(/^Your turn · Design$/);
  assert.equal(await text('owner-go'), 'Go on');
  assert.ok((await text('owner-text')).length > 5);
  await shot('owner-needs');
  writeFileSync(gate, '');
  await click(button('owner-go'));

  await card(/^The release is ready$/);
  assert.match(await text('owner-results'), /✓ REQ-1: NEW\.md is there · done/);
  assert.match(await text('owner-facts'), /^1 of 1 checks passed · 2 AI reviews, 2 on the same account/);
  assert.match(await text('owner-links'), /Changes: [\s\S]*Evidence file/);
  assert.equal(await text('owner-go'), 'Approve and commit changelog');
  await shot('owner-release');
  await click(button('owner-more'));
  assert.deepEqual([await shown('workflow-stages'), await shown('owner-card')], [true, true]);
  await click(button('owner-more'));
  return titles;
}

module.exports = { driveOwnerCard, ownerTasks };
