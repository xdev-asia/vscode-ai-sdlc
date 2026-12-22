const assert = require('node:assert/strict');
const { readFileSync } = require('node:fs');
const { join } = require('node:path');
const { describe, test } = require('node:test');

describe('.github/workflows/publish.yml', () => {
  const lines = readFileSync(join(__dirname, '..', '.github', 'workflows', 'publish.yml'), 'utf8').replace(/\r\n/g, '\n').split('\n');
  const jobs = new Map();
  let job;
  for (const line of lines.slice(lines.indexOf('jobs:') + 1)) {
    const name = /^ {2}([\w-]+):$/.exec(line)?.[1];
    if (name) jobs.set(name, job = []);
    else job?.push(line);
  }
  const needs = name => /^ {4}needs: \[?([^\]]+)\]?$/m.exec(jobs.get(name).join('\n'))?.[1].split(',').map(item => item.trim()).sort() ?? [];

  test('every job that publishes waits for the build, the Windows tests and the VS Code window tests', () => {
    const publishers = [...jobs].filter(([, body]) => body.some(line => /gh release (create|upload)|vsce publish|ovsx@\S+ publish/.test(line))).map(([name]) => name);
    assert.deepEqual(publishers.sort(), ['github-release', 'marketplace', 'open-vsx']);
    for (const name of publishers) assert.deepEqual(needs(name), ['build', 'host', 'windows'], name);
  });

  test('no publishing job runs after a failed test job', () => {
    for (const [name, body] of jobs) assert.equal(body.some(line => /\b(always|failure|cancelled)\(\)|continue-on-error: true/.test(line)), false, name);
  });
});
