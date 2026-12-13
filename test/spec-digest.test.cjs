const assert = require('node:assert/strict');
const { test } = require('node:test');
const { capDigests, digestHash, digestName, digestSpec, isDigestName, isSpecText, specsNamedIn } = require('../dist/spec-digest.js');

/** A spec of the repository's template, 447 lines: three short key sections, a long Design, and many sections that are not key. */
function fixture() {
  const lines = ['# Token savings design', '', 'This paragraph sits before the first section.', ''];
  lines.push('## Goal', 'Cut the tokens that parallel workers spend reading the same spec.', 'Keep the answer the same.', '');
  lines.push('## Non-goals', '- A new model.', '- A new store.', '');
  lines.push('## Background');
  lines.push('Background first paragraph, which says why this matters.', '');
  for (let i = 0; i < 40; i++) lines.push(`Background detail ${i}: a long line that only a worker that needs it should read.`);
  lines.push('');
  lines.push('## Design');
  lines.push('The chosen design, in one paragraph.', '');
  for (let i = 0; i < 150; i++) lines.push(`Design detail ${i}: ${'word '.repeat(12).trim()}`);
  lines.push('');
  for (const name of ['Rollout', 'Measuring', 'Appendix A', 'Appendix B', 'Appendix C']) {
    lines.push(`## ${name}`, `${name} first paragraph.`, '');
    for (let i = 0; i < 30; i++) lines.push(`${name} detail ${i}: some text that makes the section long.`);
    lines.push('');
  }
  lines.push('## Files and symbols to change', 'src/spec-digest.ts (new)', 'src/squad-plan.ts', '');
  lines.push('## Acceptance checks');
  for (let i = 1; i <= 8; i++) lines.push(`${i}. Check ${i}: run \`npm test\` and see ${i} named tests pass.`);
  lines.push('');
  lines.push('## Open questions', '1. Does the worker still read the whole spec?', '2. Is two tasks the right threshold?');
  // Pad with a final section to reach 447 lines exactly.
  lines.push('', '## Notes', 'Notes first paragraph.', '');
  while (lines.length < 447) lines.push(`Notes detail ${lines.length}.`);
  return lines.join('\n');
}

const section = (text, heading) => {
  const lines = text.split('\n');
  const start = lines.indexOf(heading);
  assert.ok(start >= 0, `${heading} is in the text`);
  const end = lines.findIndex((line, index) => index > start && (/^## /.test(line) || line.startsWith('Cut: ')));
  return lines.slice(start, end < 0 ? undefined : end).join('\n').trimEnd();
};

test('spec digest check 1: specsNamedIn finds a spec two briefs name, and ignores fences, missing files and a lone task', () => {
  const known = new Set(['docs/specs/x.md', 'docs/other.md']);
  const isSpec = path => known.has(path);
  const briefs = [
    'Build step 1 of `docs/specs/x.md`, section "Feature 2".',
    'Read docs/specs/x.md. Then see:\n```\ncat docs/other.md\n```\nand docs/missing.md, https://example.com/docs/other.md, ../docs/other.md.'
  ];
  assert.deepEqual(specsNamedIn(briefs, isSpec), [{ path: 'docs/specs/x.md', tasks: [0, 1] }],
    'the path in the fence, the missing file, the address and the path above the folder are all ignored');
  assert.deepEqual(specsNamedIn([briefs[0]], isSpec), [], 'one task gets none');
  assert.deepEqual(specsNamedIn([briefs[0], 'The same spec twice: docs/specs/x.md and ./docs/specs/x.md.'], isSpec),
    [{ path: 'docs/specs/x.md', tasks: [0, 1] }], 'a leading ./ names the same file, and one task naming it twice counts once');
  assert.deepEqual(specsNamedIn(['See docs/specs/x.md.', 'See docs/specs/x.md.'], () => false), [], 'a path that does not exist');
  assert.deepEqual(specsNamedIn(['docs/specs/x.md', 'docs/specs/x.md', 'docs/specs/x.md'], isSpec), [{ path: 'docs/specs/x.md', tasks: [0, 1, 2] }]);
  assert.deepEqual(specsNamedIn([], isSpec), []);
});

test('spec digest: isSpecText needs enough lines and more characters than the cap', () => {
  const text = fixture();
  assert.equal(text.split('\n').length, 447);
  assert.equal(isSpecText(text, 120, 3_000), true);
  assert.equal(isSpecText(text, 500, 3_000), false, 'fewer lines than the minimum');
  assert.equal(isSpecText(text, 120, 200_000), false, 'smaller than the cap: it is not digested');
  assert.equal(isSpecText('', 20, 500), false);
});

test('spec digest check 2: digestSpec of 447 lines fits the cap, keeps the key sections whole, lists what was cut, and is stable', () => {
  const text = fixture();
  const digest = digestSpec(text, 3_000);
  assert.ok(digest.length <= 3_000, `${digest.length} characters`);
  assert.ok(digest.length > 1_500, 'it uses the room it has');
  assert.match(digest, /^# Token savings design\n/);
  for (const heading of ['## Goal', '## Acceptance checks', '## Open questions']) {
    assert.equal(section(digest, heading), section(text, heading), `${heading} is whole`);
  }
  assert.equal(section(digest, '## Non-goals'), section(text, '## Non-goals'));
  assert.match(section(digest, '## Files and symbols to change'), /src\/spec-digest\.ts \(new\)/);
  // A section that is not key is its heading and its first paragraph.
  assert.equal(section(digest, '## Background'), '## Background\nBackground first paragraph, which says why this matters.');
  assert.ok(!digest.includes('Background detail 0'));
  // Design is key but long: it is cut at a line, and says so.
  assert.ok(digest.includes('Design detail 0:') && !digest.includes('Design detail 149:'));
  const cut = digest.split('\n').find(line => line.startsWith('Cut: '));
  assert.ok(cut, 'a Cut line');
  for (const heading of ['Design', 'Background', 'Rollout', 'Appendix A']) assert.ok(cut.includes(heading), `${heading} is listed as cut`);
  for (const heading of ['Goal', 'Acceptance checks', 'Open questions']) assert.ok(!cut.split('; ').includes(heading), `${heading} is not cut`);
  assert.equal(digestSpec(text, 3_000), digest, 'the same input gives the same output');
  assert.equal(digestSpec(text.replace(/\n/g, '\r\n'), 3_000), digest, 'line endings do not change it');
  // Other caps: never over, and a small cap still keeps the title.
  for (const cap of [500, 1_000, 8_000, 20_000]) {
    const smaller = digestSpec(text, cap);
    assert.ok(smaller.length <= cap, `cap ${cap}: ${smaller.length}`);
    assert.match(smaller, /^# Token savings design/);
  }
});

test('spec digest: a spec without the template headings is its title and first paragraphs; a fence is not a heading', () => {
  const text = ['# Notes', '', '## Intro', 'First paragraph.', 'Still the first.', '', 'Second paragraph.', '', '```', '## Not a heading', '```', '', '## Later', 'Later text.'].join('\n');
  assert.equal(digestSpec(text, 500), ['# Notes', '', '## Intro', 'First paragraph.', 'Still the first.', '', '## Later', 'Later text.', '', 'Cut: Intro'].join('\n'));
  assert.equal(digestSpec('no heading at all', 500), 'no heading at all');
});

test('spec digest: digestHash is the first 12 characters of the SHA-256, and the artifact name is the prefix, the path and the plan', () => {
  assert.equal(digestHash('abc'), 'ba7816bf8f01');
  assert.equal(digestHash('abc'), digestHash('abc'));
  assert.notEqual(digestHash('abc'), digestHash('abd'));
  assert.equal(digestName('docs/specs/x.md', '58ec0992-1111-2222-3333-444444444444'), 'Digest: docs/specs/x.md (58ec0992)');
  assert.equal(isDigestName('Digest: docs/specs/x.md (58ec0992)'), true);
  assert.equal(isDigestName('  digest:   x'), true);
  assert.equal(isDigestName('My digest: x'), false);
  assert.equal(isDigestName('Digest of x'), false);
});

test('spec digest check 6: four digests of 3,000 characters in one prompt are cut to the 6,000 total', () => {
  const entries = [1, 2, 3, 4].map(n => ({ spec: `docs/specs/${n}.md`, digest: `${n}`.repeat(3_000), sha: 'a'.repeat(12), full_spec: `docs/specs/${n}.md` }));
  const capped = capDigests(entries, 6_000);
  assert.equal(capped.reduce((sum, entry) => sum + entry.digest.length, 0) <= 6_000, true);
  assert.deepEqual(capped.map(entry => entry.spec), ['docs/specs/1.md', 'docs/specs/2.md'], 'the digests that no longer fit are left out, not cut to nothing');
  assert.equal(capped[0].digest.length, 3_000, 'the first digests are whole');
  assert.deepEqual(capDigests(entries, 7_000).map(entry => entry.digest.length <= 3_000), [true, true, true],
    'the third is cut to the room that is left');
  const third = capDigests(entries, 7_000)[2].digest;
  assert.ok(third.length <= 1_000 && /read the full file/.test(third), 'it says it was cut');
  assert.deepEqual(capDigests([], 6_000), []);
  assert.deepEqual(capDigests(entries.slice(0, 2), 6_000), entries.slice(0, 2), 'under the total nothing changes');
});

test('spec digest check 7: the settings are declared with the defaults, minimum and maximum, and read within them', () => {
  const { digestOptions } = require('../dist/spec-digest.js');
  const { contributes } = require('../package.json');
  const properties = Array.isArray(contributes.configuration) ? Object.assign({}, ...contributes.configuration.map(item => item.properties)) : contributes.configuration.properties;
  const own = key => properties[`xdevAi.squad.${key}`];
  assert.deepEqual([own('specDigest').type, own('specDigest').default, own('specDigest').scope], ['boolean', true, 'window']);
  assert.deepEqual([own('specDigestMinLines').type, own('specDigestMinLines').default, own('specDigestMinLines').minimum], ['integer', 120, 20]);
  assert.deepEqual([own('specDigestMaxChars').type, own('specDigestMaxChars').default, own('specDigestMaxChars').minimum, own('specDigestMaxChars').maximum], ['integer', 3_000, 500, 20_000]);
  for (const key of ['specDigest', 'specDigestMinLines', 'specDigestMaxChars']) assert.ok(own(key).markdownDescription, `${key} is described`);

  assert.deepEqual(digestOptions(true, 120, 3_000), { minLines: 120, maxChars: 3_000 });
  assert.equal(digestOptions(false, 120, 3_000), undefined, 'off');
  assert.deepEqual(digestOptions(undefined, undefined, undefined), { minLines: 120, maxChars: 3_000 }, 'the defaults when nothing is set');
  assert.deepEqual(digestOptions(true, 5, 100), { minLines: 20, maxChars: 500 }, 'the least');
  assert.deepEqual(digestOptions(true, 1_000, 1_000_000), { minLines: 1_000, maxChars: 20_000 }, 'the most');
  assert.deepEqual(digestOptions(true, 'x', NaN), { minLines: 120, maxChars: 3_000 });
});
