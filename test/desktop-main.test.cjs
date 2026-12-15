// The Electron app of docs/specs/2026-12-15-desktop-app-design.md (desktop/): what can be checked without running Electron. The window itself is
// run by the smoke step (check D12, scripts/desktop-stage.cjs --smoke).
const assert = require('node:assert/strict');
const { execFile } = require('node:child_process');
const { existsSync, readFileSync, readdirSync } = require('node:fs');
const { join } = require('node:path');
const { promisify } = require('node:util');
const { test, describe } = require('node:test');

const run = promisify(execFile);
const root = join(__dirname, '..');
const desktop = join(root, 'desktop');
const installed = existsSync(join(desktop, 'node_modules', 'electron', 'electron.d.ts'));
const sources = readdirSync(join(desktop, 'src')).filter(name => name.endsWith('.ts'));

describe('desktop/src', () => {
  test('type-checks with strict on (npx tsc -p desktop/tsconfig.json)', { skip: !installed && 'desktop/node_modules is not installed (npm ci in desktop/)', timeout: 180_000 }, async () => {
    const tsc = join(root, 'node_modules', 'typescript', 'lib', 'tsc.js');
    const config = JSON.parse(readFileSync(join(desktop, 'tsconfig.json'), 'utf8').replace(/\r\n/g, '\n'));
    assert.equal(config.compilerOptions.noEmit, true);
    assert.equal(config.compilerOptions.strict, true);
    try {
      await run(process.execPath, [tsc, '-p', join(desktop, 'tsconfig.json')], { cwd: root, timeout: 170_000 });
    } catch (error) {
      assert.fail(`tsc failed:\n${error.stdout}${error.stderr}`);
    }
  });

  test('only main.ts imports electron, and nothing imports src/daemon/cli.ts (D20)', () => {
    assert.ok(sources.includes('main.ts'));
    for (const name of sources) {
      const source = readFileSync(join(desktop, 'src', name), 'utf8').replace(/\r\n/g, '\n');
      assert.equal(/from 'electron'|require\('electron'\)|import\('electron'\)/.test(source), name === 'main.ts', `${name}: electron import`);
      assert.equal(/daemon\/cli['"]/.test(source), false, `${name} imports cli.ts`);
    }
    for (const name of readdirSync(join(root, 'src', 'desktop'))) {
      const source = readFileSync(join(root, 'src', 'desktop', name), 'utf8').replace(/\r\n/g, '\n');
      assert.equal(/from 'electron'|daemon\/cli['"]|from '\.\.\/daemon\/cli/.test(source), false, `src/desktop/${name}`);
    }
  });

  test('the window is never started without the Chromium sandbox', () => {
    for (const name of sources) assert.equal(readFileSync(join(desktop, 'src', name), 'utf8').replace(/\r\n/g, '\n').includes('no-sandbox'), false, name);
    assert.equal(readFileSync(join(desktop, 'electron-builder.yml'), 'utf8').replace(/\r\n/g, '\n').includes('no-sandbox'), false);
  });
});

describe('desktop/electron-builder.yml', () => {
  const text = readFileSync(join(desktop, 'electron-builder.yml'), 'utf8').replace(/\r\n/g, '\n');

  test('names the app, the targets and the resources of the spec', () => {
    for (const line of [
      'appId: asia.xdev.ai', 'productName: xDev AI', 'npmRebuild: false', 'publish: null', 'icon: ../server/public/icon-512.png',
      'artifactName: xDev-AI-Setup-${version}-x64.${ext}', 'artifactName: xDev-AI-${version}-arm64.${ext}',
      '- from: ../build/desktop/daemon', '- from: ../build/desktop/node', '- app/main.js', '- package.json',
      // electron-builder leaves node_modules out of an extraResources folder: the daemon's pty library needs its own entry.
      '- from: ../build/desktop/daemon/node_modules\n    to: daemon/node_modules'
    ]) assert.ok(text.includes(line), line);
    assert.match(text, /target: nsis\s+arch: x64/);
    assert.match(text, /target: dmg\s+arch: arm64/);
  });

  test('has no linux section and no certificate; macOS gets an ad-hoc signature after the fuses change', () => {
    assert.equal(/^linux:/m.test(text), false);
    assert.equal(/^\s*(certificateFile|certificatePassword|signingHashAlgorithms|notarize):/m.test(text), false);
    assert.equal(/^\s*identity: null/m.test(text), false, 'identity: null leaves the binary changed by the fuses unsigned');
    assert.match(text, /^ {2}identity: '-'$/m);
    assert.match(text, /^ {2}hardenedRuntime: false$/m, 'an ad-hoc signature with the hardened runtime needs an entitlement');
    assert.match(text, /platformPackager\.js:254-255/, 'the comment names the app-builder-lib lines it relies on');
  });

  test('the app reports a download through a save dialog, a refusal once, and a smoke run that loses its window as a failure', () => {
    const main = readFileSync(join(desktop, 'src', 'main.ts'), 'utf8').replace(/\r\n/g, '\n');
    assert.match(main, /will-download/);
    assert.match(main, /showSaveDialogSync/);
    assert.match(main, /downloadFileName\(/);
    assert.match(main, /refusals\.note\(details\.url\)/);
    assert.equal(/refusedNavigations\+\+/.test(main), false);
    assert.match(main, /window-all-closed', \(\) => \{\n\s+if \(process\.env\.XDEV_AI_DESKTOP_SMOKE === '1' && smoke\) \{ failSmoke\(/);
    assert.match(main, /requestSingleInstanceLock\(\)\) \{\n\s+if \(process\.env\.XDEV_AI_DESKTOP_SMOKE === '1' && smoke\) failSmoke\(/);
  });

  test('turns off the RunAsNode and node CLI inspect fuses, under keys electron-builder knows', () => {
    assert.match(text, /^electronFuses:\n\s+runAsNode: false\n\s+enableNodeCliInspectArguments: false$/m);
    if (!existsSync(join(desktop, 'node_modules', 'app-builder-lib', 'scheme.json'))) return;
    const scheme = JSON.parse(readFileSync(join(desktop, 'node_modules', 'app-builder-lib', 'scheme.json'), 'utf8').replace(/\r\n/g, '\n'));
    const fuses = Object.keys(scheme.definitions.FuseOptionsV1.properties);
    for (const key of ['runAsNode', 'enableNodeCliInspectArguments']) assert.ok(fuses.includes(key), key);
  });
});

test('desktop/package.json runs electron-builder from main app/main.js, and the root script stages first', () => {
  const pkg = JSON.parse(readFileSync(join(desktop, 'package.json'), 'utf8').replace(/\r\n/g, '\n'));
  assert.equal(pkg.main, 'app/main.js');
  assert.match(pkg.scripts.pack, /^electron-builder /);
  const rootPackage = JSON.parse(readFileSync(join(root, 'package.json'), 'utf8').replace(/\r\n/g, '\n'));
  assert.equal(rootPackage.scripts['desktop:pack'], 'node scripts/desktop-stage.cjs && npm --prefix desktop run pack');
  const ignore = readFileSync(join(root, '.gitignore'), 'utf8').replace(/\r\n/g, '\n').split(/\r?\n/);
  for (const line of ['desktop/app/', 'desktop/out/']) assert.ok(ignore.includes(line), line);
});
