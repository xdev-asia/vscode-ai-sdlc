// Check D9 of docs/specs/2026-12-15-desktop-app-design.md: scripts/desktop-stage.cjs stages build/desktop/ (the daemon package folder, the pty
// library of this platform, and a Node binary); the staged folder, laid out as the packed app's resources, starts the daemon with its own Node.
const assert = require('node:assert/strict');
const { execFile, spawn } = require('node:child_process');
const { createHash } = require('node:crypto');
const { builtinModules } = require('node:module');
const { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, realpathSync, rmSync, statSync, writeFileSync } = require('node:fs');
const { tmpdir } = require('node:os');
const { join } = require('node:path');
const { promisify } = require('node:util');
const { test, describe, before, after } = require('node:test');
const { stageDesktop, findNodeLicense, strictProblems, bundleMain } = require('../scripts/desktop-stage.cjs');
const { appLayout, daemonSpawn } = require('../dist/desktop/app-support.js');
const { ensureDaemon, findDaemon } = require('../dist/daemon/daemon-start.js');
const { findPtyHost } = require('../dist/daemon/pty-client.js');

const run = promisify(execFile);
const root = join(__dirname, '..');

let skip = false;
try {
  require('@lydell/node-pty');
} catch (error) {
  skip = `@lydell/node-pty does not load here: ${error.message}`;
}

const alive = pid => { try { process.kill(pid, 0); return true; } catch (error) { return error.code === 'EPERM'; } };

async function waitFor(check, ms) {
  const end = Date.now() + ms;
  for (;;) {
    const value = check();
    if (value || Date.now() > end) return value;
    await new Promise(resolve => setTimeout(resolve, 100));
  }
}

function find(folder, name) {
  for (const entry of readdirSync(folder, { withFileTypes: true })) {
    const path = join(folder, entry.name);
    if (entry.isDirectory()) { const found = find(path, name); if (found) return found; } else if (entry.name === name) return path;
  }
  return undefined;
}

describe('findNodeLicense and strictProblems', () => {
  test('the LICENSE comes from beside the binary, else from its parent folder', () => {
    const folder = realpathSync(mkdtempSync(join(tmpdir(), 'xdev-nodelicense-')));
    try {
      mkdirSync(join(folder, 'beside'));
      mkdirSync(join(folder, 'parent', 'bin'), { recursive: true });
      mkdirSync(join(folder, 'none', 'bin'), { recursive: true });
      writeFileSync(join(folder, 'beside', 'LICENSE'), 'beside text');
      writeFileSync(join(folder, 'parent', 'LICENSE'), 'parent text');
      assert.equal(findNodeLicense(join(folder, 'beside', 'node.exe')), join(folder, 'beside', 'LICENSE'));
      assert.equal(findNodeLicense(join(folder, 'parent', 'bin', 'node')), join(folder, 'parent', 'LICENSE'));
      assert.equal(findNodeLicense(join(folder, 'none', 'bin', 'node')), undefined);
    } finally {
      rmSync(folder, { recursive: true, force: true });
    }
  });

  test('strict wants Node 24 and a LICENSE', () => {
    assert.deepEqual(strictProblems({ version: 'v24.1.0', hasLicense: true }), []);
    assert.equal(strictProblems({ version: 'v22.14.0', hasLicense: true }).length, 1);
    assert.match(strictProblems({ version: 'v22.14.0', hasLicense: true })[0], /major version 22/);
    assert.equal(strictProblems({ version: 'v24.1.0', hasLicense: false }).length, 1);
    assert.match(strictProblems({ version: 'v24.1.0', hasLicense: false })[0], /LICENSE/);
    assert.equal(strictProblems({ version: 'v25.0.0', hasLicense: false }).length, 2);
    assert.equal(strictProblems({ version: 'nonsense', hasLicense: true }).length, 1);
  });
});

// D12 and D20 of the spec: the app's main process is bundled from desktop/src/main.ts. The release bundle holds no smoke code and no runCli
// (it never imports src/daemon/cli.ts); the smoke bundle holds the smoke code; the only module it requires that is not a Node built-in is electron.
describe('bundleMain', () => {
  let folder, release, smoke;
  before(async () => {
    folder = realpathSync(mkdtempSync(join(tmpdir(), 'xdev-bundle-')));
    release = join(folder, 'release', 'main.js');
    smoke = join(folder, 'smoke', 'main.js');
    assert.equal(await bundleMain({ outFile: release, smoke: false }), release);
    assert.equal(await bundleMain({ outFile: smoke, smoke: true }), smoke);
  });
  after(() => rmSync(folder, { recursive: true, force: true }));

  const requires = source => [...source.matchAll(/(?<!['`])\brequire\("([^"]+)"\)/g)].map(match => match[1]);

  test('the release bundle has no runCli( and no smoke marker', () => {
    const source = readFileSync(release, 'utf8').replace(/\r\n/g, '\n');
    assert.equal(source.includes('runCli('), false, 'D20: cli.ts is not in the bundle');
    assert.equal(source.includes('__XDEV_AI_SMOKE__'), false, 'D12: no smoke code in the release build');
    assert.equal(source.includes('XDEV_AI_DESKTOP_SMOKE'), false, 'the define left no environment read');
  });

  test('the smoke bundle has the marker and no runCli(', () => {
    const source = readFileSync(smoke, 'utf8').replace(/\r\n/g, '\n');
    assert.equal(source.includes('__XDEV_AI_SMOKE__'), true);
    assert.equal(source.includes('runCli('), false);
  });

  test('the only module required that is not a Node built-in is electron', () => {
    const builtins = new Set([...builtinModules, ...builtinModules.map(name => `node:${name}`)]);
    for (const file of [release, smoke]) {
      const names = requires(readFileSync(file, 'utf8').replace(/\r\n/g, '\n'));
      assert.deepEqual([...new Set(names.filter(name => !builtins.has(name)))], ['electron'], file);
    }
  });

  test('each bundle is one file', () => {
    for (const file of [release, smoke]) assert.deepEqual(readdirSync(join(file, '..')), ['main.js']);
  });
});

describe('the command', () => {
  const script = join(root, 'scripts', 'desktop-stage.cjs');
  const fails = async args => {
    try { await run(process.execPath, [script, ...args], { cwd: tmpdir(), timeout: 60_000 }); } catch (error) { return error; }
    return assert.fail(`${args.join(' ')} did not fail`);
  };

  test('an unknown option or a missing value prints the usage and exits 2', async () => {
    for (const args of [['--bogus'], ['--node'], ['--node-license', '--strict']]) {
      const error = await fails(args);
      assert.equal(error.code, 2, args.join(' '));
      assert.match(error.stderr, /Usage: node scripts\/desktop-stage\.cjs/);
    }
  });

  test('a node file or a license file that is not there exits 1 before staging anything', async () => {
    assert.equal((await fails(['--node', join(tmpdir(), 'xdev-no-such-node')])).code, 1);
    const error = await fails(['--node-license', join(tmpdir(), 'xdev-no-such-license')]);
    assert.equal(error.code, 1);
    assert.match(error.stderr, /LICENSE/);
  });

  // --out and --main-out keep the output out of the repository (build/desktop, desktop/app/main.js).
  let outFolder;
  before(() => { outFolder = realpathSync(mkdtempSync(join(tmpdir(), 'xdev-cmd-'))); });
  after(() => rmSync(outFolder, { recursive: true, force: true, maxRetries: 10, retryDelay: 200 }));

  test('--smoke also writes the smoke bundle of the app', { skip, timeout: 180_000 }, async () => {
    const appMain = join(outFolder, 'smoke-app', 'main.js');
    const { stdout } = await run(process.execPath, [script, '--smoke', '--node-license', join(root, 'LICENSE'), '--out', join(outFolder, 'smoke-stage'), '--main-out', appMain], { cwd: tmpdir(), timeout: 120_000 });
    assert.match(stdout, /Staged /);
    assert.match(stdout, /smoke build/);
    assert.equal(readFileSync(appMain, 'utf8').replace(/\r\n/g, '\n').includes('__XDEV_AI_SMOKE__'), true);
  });

  test('with no --smoke it stages with the Node that runs it, and writes the release bundle of the app', { skip, timeout: 180_000 }, async () => {
    const appMain = join(outFolder, 'release-app', 'main.js');
    const out = join(outFolder, 'release-stage');
    const { stdout } = await run(process.execPath, [script, '--node-license', join(root, 'LICENSE'), '--out', out, '--main-out', appMain], { cwd: tmpdir(), timeout: 120_000 });
    assert.match(stdout, /Staged /);
    assert.match(stdout, /release build/);
    assert.equal(readFileSync(appMain, 'utf8').replace(/\r\n/g, '\n').includes('__XDEV_AI_SMOKE__'), false);
    const info = JSON.parse(readFileSync(join(out, 'stage.json'), 'utf8').replace(/\r\n/g, '\n'));
    assert.equal(info.node, process.version);
    assert.ok(existsSync(join(out, 'daemon', 'dist', 'daemon', 'main.js')));
    assert.ok(existsSync(join(out, 'node', process.platform === 'win32' ? 'node.exe' : 'node')));
  });
});

describe('the staged desktop folder', { skip }, () => {
  let folder, stage, license, layout, data, cli;
  before(async () => {
    folder = realpathSync(mkdtempSync(join(tmpdir(), 'xdev-stage-')));
    stage = join(folder, 'desktop');
    license = join(folder, 'NODE-LICENSE');
    writeFileSync(license, 'Node.js is licensed for use as follows: test text\n');
    data = join(folder, 'data');
    await stageDesktop({ out: stage, node: process.execPath, nodeLicense: license });
    layout = appLayout({ packaged: true, resourcesPath: stage });
    cli = layout.cli;
  });
  after(async () => {
    try { await run(layout.node, [cli, 'stop', '--terminals', '--data', data], { cwd: folder, timeout: 60_000 }); } catch { /* not running */ }
    const late = findPtyHost(data);
    if (late && alive(late.pid)) try { process.kill(late.pid); } catch { /* gone */ }
    rmSync(folder, { recursive: true, force: true, maxRetries: 10, retryDelay: 200 });
  });

  test('daemon/node_modules holds only @lydell, with node-pty and the package of this platform', () => {
    const modules = join(stage, 'daemon', 'node_modules');
    assert.deepEqual(readdirSync(modules), ['@lydell']);
    assert.deepEqual(readdirSync(join(modules, '@lydell')).sort(), ['node-pty', `node-pty-${process.platform}-${process.arch}`].sort());
  });

  test('stage.json names the root version, the Node it holds, the platform and the checksum of the binary', () => {
    const info = JSON.parse(readFileSync(join(stage, 'stage.json'), 'utf8').replace(/\r\n/g, '\n'));
    assert.equal(info.version, JSON.parse(readFileSync(join(root, 'package.json'), 'utf8').replace(/\r\n/g, '\n')).version);
    assert.equal(info.node, process.version);
    assert.equal(info.platform, process.platform);
    assert.equal(info.arch, process.arch);
    assert.equal(info.nodeSha256, createHash('sha256').update(readFileSync(layout.node)).digest('hex'));
    assert.deepEqual(Object.keys(info).sort(), ['arch', 'node', 'nodeSha256', 'platform', 'version']);
  });

  test('the bundles require only Node built-ins and the pty libraries', () => {
    const allowed = new Set([...builtinModules, ...builtinModules.map(name => `node:${name}`), '@lydell/node-pty', 'node-pty', 'bufferutil', 'utf-8-validate']);
    for (const file of ['dist/daemon/cli.js', 'dist/daemon/main.js', 'dist/daemon/pty-host-main.js', 'dist/workspace-key.js']) {
      // A `require` inside a text is not one the file runs: ajv holds some, for the code it can write out.
      const source = readFileSync(join(stage, 'daemon', file), 'utf8').replace(/\r\n/g, '\n');
      for (const [, name] of source.matchAll(/(?<!['`])\brequire\("([^"]+)"\)/g)) assert.ok(allowed.has(name), `${file} requires ${name}, which the stage does not hold`);
    }
  });

  test('node/ holds the binary and its LICENSE; the binary is executable off Windows', () => {
    assert.deepEqual(readdirSync(join(stage, 'node')).sort(), ['LICENSE', process.platform === 'win32' ? 'node.exe' : 'node']);
    assert.equal(readFileSync(join(stage, 'node', 'LICENSE'), 'utf8').replace(/\r\n/g, '\n'), readFileSync(license, 'utf8').replace(/\r\n/g, '\n'));
    assert.equal(statSync(layout.node).size, statSync(process.execPath).size);
    if (process.platform !== 'win32') assert.equal(statSync(layout.node).mode & 0o111, 0o111, 'executable by all');
  });

  test('on macOS the pty library keeps spawn-helper executable', { skip: process.platform !== 'darwin' && 'not macOS' }, () => {
    const helper = find(join(stage, 'daemon', 'node_modules'), 'spawn-helper');
    assert.ok(helper, 'spawn-helper is staged');
    assert.notEqual(statSync(helper).mode & 0o111, 0);
  });

  test('the app starts the daemon from the staged folder with its own Node, and the stop command ends it with the pty host', { timeout: 180_000 }, async () => {
    const spawnDaemon = (folderOfData, port, env) => {
      const { command, args, options } = daemonSpawn(layout, folderOfData, port, env);
      spawn(command, args, options).unref();
    };
    const started = await ensureDaemon({ data, port: 0, spawnDaemon, env: process.env, timeoutMs: 30_000 });
    assert.equal(started.started, true);
    const found = await findDaemon(data, 10_000);
    assert.equal(found.status.version, JSON.parse(readFileSync(join(root, 'package.json'), 'utf8').replace(/\r\n/g, '\n')).version);
    // The daemon starts its detached pty host once it listens: wait for its record, so that the stop finds it.
    const host = await waitFor(() => findPtyHost(data), 30_000);
    assert.ok(host, 'the daemon started its pty host');
    const stopped = await run(layout.node, [cli, 'stop', '--terminals', '--data', data], { cwd: folder, timeout: 60_000 });
    assert.match(stopped.stdout, /Stopped/);
    for (const pid of [started.pid, host.pid]) assert.equal(await waitFor(() => !alive(pid), 15_000), true, `process ${pid} ended with the stop`);
    assert.equal(existsSync(join(stage, 'daemon', 'dist', 'daemon', 'main.js')), true);
  });

  test('strict fails before anything is staged when the Node is not 24 or has no LICENSE', async () => {
    const empty = join(folder, 'strict');
    const problems = strictProblems({ version: process.version, hasLicense: true });
    if (problems.length) {
      await assert.rejects(stageDesktop({ out: empty, node: process.execPath, nodeLicense: license, strict: true }), /major version/);
      assert.equal(existsSync(empty), false, 'nothing was staged');
    } else {
      await assert.rejects(stageDesktop({ out: empty, node: process.execPath, nodeLicense: join(folder, 'missing-license'), strict: true }), /LICENSE/);
    }
  });

  test('a missing node file is an error', async () => {
    await assert.rejects(stageDesktop({ out: join(folder, 'nonode'), node: join(folder, 'no-such-node') }), /no-such-node/);
  });
});

// The workflow is read as text (no YAML parser in the repository): these are the rules of spec section 8 and the reviewer's decisions of 2026-12-15.
describe('.github/workflows/desktop.yml', () => {
  const text = readFileSync(join(root, '.github', 'workflows', 'desktop.yml'), 'utf8').replace(/\r\n/g, '\n');
  const lines = text.split('\n');
  const code = lines.filter(line => !line.trim().startsWith('#'));
  /** The lines of one job (from `  name:` to the next job or the end). */
  const jobLines = name => {
    const start = lines.findIndex(line => line === `  ${name}:`);
    assert.notEqual(start, -1, `job ${name} exists`);
    let end = lines.length;
    for (let index = start + 1; index < lines.length; index++) if (/^ {2}\S/.test(lines[index])) { end = index; break; }
    return lines.slice(start, end);
  };

  test('the top-level permissions are contents: read, and only the release job writes', () => {
    assert.match(text, /^permissions:\n {2}contents: read\n/m);
    assert.deepEqual(code.map(line => line.trim()).filter(line => line.startsWith('permissions:')), ['permissions:', 'permissions:']);
    const writers = code.filter(line => /contents:\s*write/.test(line));
    assert.equal(writers.length, 1);
    assert.equal(jobLines('release').filter(line => /^ {6}contents: write$/.test(line)).length, 1, 'the release job holds contents: write');
    assert.equal(jobLines('build').some(line => /permissions:|write/.test(line)), false, 'the build job asks for nothing more');
    assert.equal(code.some(line => /id-token|actions:\s*write|packages:\s*write/.test(line)), false);
  });

  test('it uses no secret, no signing material, and no Linux or arm runner', () => {
    assert.equal(text.includes('secrets.'), false, 'no secrets. anywhere, not even in a comment');
    assert.equal(/CSC_LINK|CSC_KEY_PASSWORD|APPLE_|notariz|signtool|codesign/i.test(code.join('\n')), false, 'signing is not wired (open question 3)');
    const runners = code.filter(line => /^\s*(?:-\s*)?(?:os|runs-on):/.test(line)).map(line => line.replace(/^\s*(?:-\s*)?(?:os|runs-on):\s*/, '').trim());
    assert.ok(runners.length >= 3, 'the matrix and the release job name runners');
    for (const runner of runners) {
      if (runner.startsWith('${{')) continue;
      assert.match(runner, /^(windows|macos)-latest$/, `runner ${runner}`);
    }
    assert.deepEqual(runners.filter(runner => !runner.startsWith('${{')).sort(), ['macos-latest', 'windows-latest', 'windows-latest']);
    assert.equal(/ubuntu|linux|-arm|arm64\s*$/im.test(code.filter(line => /os:|runs-on:/.test(line)).join('\n')), false);
    assert.equal(/\bwin-arm64|windows-11-arm|--arm64|--x64|AppImage|\.deb\b/.test(code.join('\n')), false);
  });

  test('every uses: is pinned to a 40-character SHA and every checkout drops the credentials', () => {
    const uses = code.filter(line => /\buses:/.test(line));
    assert.ok(uses.length >= 4, 'checkout, setup-node, upload-artifact, download-artifact');
    for (const line of uses) assert.match(line, /uses:\s*[\w.-]+\/[\w.-]+@[0-9a-f]{40}(\s|$)/, line);
    const checkouts = code.map((line, index) => ({ line, index })).filter(({ line }) => /uses:\s*actions\/checkout@/.test(line));
    assert.ok(checkouts.length >= 1);
    for (const { index } of checkouts) {
      const next = code.slice(index + 1, index + 8).join('\n');
      assert.match(next.split(/\n\s*-\s/)[0], /persist-credentials:\s*false/, 'persist-credentials: false follows the checkout');
    }
  });

  test('electron-builder never publishes and the signing search is off', () => {
    const calls = code.filter(line => /electron-builder/.test(line) && !/^\s*-?\s*name:/.test(line));
    assert.ok(calls.length >= 2, 'the --dir pack and the installer pack');
    for (const line of calls) assert.match(line, /--publish never/, line);
    assert.match(text, /^ {6}CSC_IDENTITY_AUTO_DISCOVERY: 'false'$/m);
    assert.equal(/latest\.yml|--publish always|--publish onTag/.test(code.join('\n')), false, 'no update feed');
  });

  test('the triggers are the v* tags, workflow_dispatch with a tag, and a pull request on the desktop paths', () => {
    const on = text.slice(text.indexOf('\non:\n'), text.indexOf('\npermissions:'));
    assert.match(on, /push:\n {4}tags: \['v\*'\]/);
    assert.match(on, /workflow_dispatch:\n {4}inputs:\n {6}tag:/);
    assert.match(on, /pull_request:\n {4}paths:/);
    for (const path of ['desktop/**', 'scripts/desktop-stage.cjs', 'src/desktop/**', 'src/daemon/**', '.github/workflows/desktop.yml']) {
      assert.ok(on.includes(`'${path}'`), `a pull request on ${path} runs it`);
    }
    assert.equal(/branches:/.test(on), false, 'a branch push runs nothing');
  });

  test('the build job: two targets, fail-fast off, 30 minutes, bash, and a pull request stops after the smoke', () => {
    const build = jobLines('build').join('\n');
    assert.match(build, /fail-fast: false/);
    assert.match(build, /timeout-minutes: 30/);
    assert.match(build, /shell: bash/);
    assert.match(build, /out\/win-unpacked/);
    assert.match(build, /out\/mac-arm64/);
    assert.match(build, /node-version: 24/);
    assert.match(build, /--smoke --strict --node /);
    assert.match(build, /--node-license /);
    assert.match(build, /SHASUMS256\.txt/);
    assert.match(build, /https:\/\/nodejs\.org\/dist\//);
    assert.match(build, /xDev AI\.exe/);
    assert.match(build, /xDev AI\.app\/Contents\/MacOS\/xDev AI/);
    assert.match(build, /runCli\(/, 'D20: the release bundle is checked for runCli(');
    assert.match(build, /__XDEV_AI_SMOKE__/, 'D12: the release bundle is checked for the smoke marker');
    assert.match(build, /spawn-helper/);
    assert.match(build, /hdiutil attach/);
    assert.match(build, /GITHUB_STEP_SUMMARY/);
    assert.match(build, /-c\.extraMetadata\.version="\$version"/);
    assert.match(build, /node_platform: win-x64\n\s+node_archive: zip\n/);
    assert.match(build, /node_platform: darwin-arm64\n\s+node_archive: tar\.gz\n/);
    // Everything from the release re-bundle on is skipped in a pull request.
    const steps = build.split(/\n {6}- /);
    const smokeStep = steps.findIndex(step => /Run the packed app/.test(step));
    assert.ok(smokeStep > 0, 'a step runs the packed app');
    assert.equal(/pull_request/.test(steps[smokeStep]), false, 'the smoke runs in a pull request');
    for (const step of steps.slice(smokeStep + 1)) assert.match(step, /if: github\.event_name != 'pull_request'/, step.split('\n')[0]);
    const tagStep = steps.find(step => /Check the release tag/.test(step));
    assert.match(tagStep, /if: github\.event_name != 'pull_request'/);
    assert.match(tagStep, /\^\[0-9\]\+\\\.\[0-9\]\+\\\.\[0-9\]\+\$/);
  });

  test('the release job runs only in this repository with DESKTOP_RELEASE, creates or uploads, and never overwrites', () => {
    const release = jobLines('release').join('\n');
    assert.match(release, /needs: build/);
    assert.match(release, /github\.repository == 'xdev-asia\/vscode-ai-sdlc'/);
    assert.match(release, /vars\.DESKTOP_RELEASE == 'true'/);
    assert.match(release, /github\.event_name != 'pull_request'/);
    assert.match(release, /SHA256SUMS/);
    assert.match(release, /gh release view/);
    assert.match(release, /gh release create .*--verify-tag/s);
    assert.match(release, /gh release upload/);
    assert.equal(/--clobber/.test(text), false);
    assert.equal(/^\s+run:.*\b(npm|npx|node)\b/m.test(release), false, 'the release job runs no repository code');
    assert.match(release, /sparse-checkout: CHANGELOG\.md/, 'it reads only the CHANGELOG, for the notes');
  });

  test('the release notes and the create-or-upload are those of publish.yml, so either workflow may create the release', () => {
    const publish = readFileSync(join(root, '.github', 'workflows', 'publish.yml'), 'utf8').replace(/\r\n/g, '\n');
    const release = jobLines('release').join('\n');
    // The same awk program over the version's CHANGELOG section, and the same fallback to generated notes.
    const awk = "/^## / { in_release = ($2 == version); next }\n              in_release { print }";
    assert.ok(publish.includes(awk), 'publish.yml still has the awk program this test copies');
    assert.ok(release.includes(awk), 'desktop.yml takes the same CHANGELOG section');
    for (const piece of ['notes_args=(--generate-notes)', 'notes_args=(--notes-file "$notes")', 'grep -q \'[^[:space:]]\' "$notes"', '--verify-tag', '--title "xDev AI $TAG"']) {
      assert.ok(publish.includes(piece.replace('$TAG', '$GITHUB_REF_NAME')) || publish.includes(piece), `publish.yml has ${piece}`);
      assert.ok(release.includes(piece), `desktop.yml has ${piece}`);
    }
    // The loser of the race uploads instead of failing.
    assert.match(release, /if ! gh release create .*"\$\{notes_args\[@\]\}"; then\n\s+gh release view "\$TAG" --json assets >\/dev\/null\n\s+upload_missing/);
    assert.match(release, /grep -Fxq/);
  });

  test('the packed smoke run must print its own ok line, and the desktop code is type-checked before packing', () => {
    const build = jobLines('build').join('\n');
    const smoke = build.slice(build.indexOf('Run the packed app'), build.indexOf('Bundle the release main process'));
    assert.match(smoke, /grep -Eq .*"marker":"__XDEV_AI_SMOKE__"/);
    assert.match(smoke, /"ok":true/);
    assert.ok(build.indexOf('npx tsc -p desktop/tsconfig.json') > build.indexOf('working-directory: desktop\n        run: npm ci'));
    assert.ok(build.indexOf('npx tsc -p desktop/tsconfig.json') < build.indexOf('electron-builder --dir'));
  });

  test('a pull request that changes what the app is built from runs it', () => {
    const on = text.slice(text.indexOf('\non:\n'), text.indexOf('\npermissions:'));
    for (const path of ['scripts/pack-web.cjs', 'package.json']) assert.ok(on.includes(`'${path}'`), path);
  });

  test('the tag and the other inputs reach the shell through env, never inside a script', () => {
    const risky = code.filter(line => /\$\{\{.*(inputs\.|github\.event\.|github\.head_ref|github\.ref_name)/.test(line));
    assert.ok(risky.length >= 3);
    for (const line of risky) {
      assert.match(line, /^\s*(TAG|ref):/, `${line.trim()} is not an env or with value`);
      assert.equal(/^\s*run:/.test(line), false);
    }
  });
});
