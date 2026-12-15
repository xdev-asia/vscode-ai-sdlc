const { spawnSync } = require('node:child_process');
const { createHash } = require('node:crypto');
const { build } = require('esbuild');
const { chmod, cp, copyFile, mkdir, readFile, rm, stat, writeFile } = require('node:fs/promises');
const { existsSync } = require('node:fs');
const { dirname, join, resolve, sep } = require('node:path');
const { buildPackage } = require('./pack-web.cjs');

// Stages build/desktop/ for the desktop app (docs/specs/2026-12-15-desktop-app-design.md, section 4, *Which Node, and where the files live*):
//
//   daemon/      the folder of the @xdev-asia/ai-web package (scripts/pack-web.cjs) with node_modules/@lydell holding the pty library of this platform
//   node/        the Node binary that runs the daemon and the pty host, and its LICENSE
//   stage.json   { version, node, platform, arch, nodeSha256 }
//
// The app's installer takes these as its resources. Run it on the target platform, after `npm run build`:
//
//   node scripts/desktop-stage.cjs [--node <file>] [--node-license <file>] [--strict] [--smoke] [--out <folder>] [--main-out <file>]
//
// --out and --main-out move the staged folder and the app bundle away from build/desktop and desktop/app/main.js (the tests use temp folders).
//
// --node defaults to the Node that runs this script. --strict is for CI: it fails when that Node is not major version 24 (the version the
// repository's CI tests with) or when no LICENSE of Node was found. After staging it also bundles the app's main process into
// desktop/app/main.js (bundleMain): --smoke makes that the smoke build (spec check D12), otherwise the release build.

const root = resolve(__dirname, '..');
const defaultOut = join(root, 'build', 'desktop');
const nodeMajor = 24;

/** The LICENSE of a Node distribution: beside the binary (the Windows zip) or in its parent folder (the tarballs hold bin/node). */
function findNodeLicense(node) {
  for (const directory of [dirname(node), dirname(dirname(node))]) {
    for (const name of ['LICENSE', 'LICENSE.txt']) {
      const path = join(directory, name);
      if (existsSync(path)) return path;
    }
  }
  return undefined;
}

/** What `--strict` refuses, as sentences. */
function strictProblems({ version, hasLicense }) {
  const problems = [];
  const match = /^v(\d+)\./.exec(String(version));
  if (!match) problems.push(`The Node version "${version}" is not understood.`);
  else if (Number(match[1]) !== nodeMajor) problems.push(`The staged Node has major version ${match[1]}; the app bundles Node ${nodeMajor}.`);
  if (!hasLicense) problems.push('No LICENSE of Node was found beside the binary or in its parent folder; pass --node-license.');
  return problems;
}

function nodeVersion(node) {
  const result = spawnSync(node, ['--version'], { encoding: 'utf8', timeout: 30_000, windowsHide: true });
  if (result.status !== 0) throw new Error(`${node} --version failed: ${result.stderr || result.error || `exit ${result.status}`}`);
  return result.stdout.trim();
}

/** The pty library as the daemon finds it: @lydell/node-pty, and the prebuilt package of this platform and CPU that it loads. */
function ptyPackages() {
  const names = ['node-pty', `node-pty-${process.platform}-${process.arch}`];
  return names.map(name => ({ name, from: join(root, 'node_modules', '@lydell', name) }));
}

async function stageDesktop({ out = defaultOut, node = process.execPath, nodeLicense, strict = false } = {}) {
  out = resolve(out);
  node = resolve(node);
  const isFile = await stat(node).then(info => info.isFile(), () => false);
  if (!isFile) throw new Error(`The Node binary ${node} was not found.`);
  if (node.startsWith(`${out}${sep}`)) throw new Error(`The Node binary ${node} is inside the folder that is staged (${out}).`);

  let license;
  if (nodeLicense) {
    if (!existsSync(nodeLicense)) throw new Error(`The Node LICENSE file ${nodeLicense} was not found.`);
    license = resolve(nodeLicense);
  } else {
    license = findNodeLicense(node);
  }
  const version = nodeVersion(node);
  if (strict) {
    const problems = strictProblems({ version, hasLicense: Boolean(license) });
    if (problems.length) throw new Error(`--strict refuses this Node:\n${problems.map(problem => `- ${problem}`).join('\n')}`);
  }
  const pty = ptyPackages();
  for (const { name, from } of pty) {
    if (!existsSync(from)) throw new Error(`@lydell/${name} is not installed in ${join(root, 'node_modules')}: run npm ci on ${process.platform} ${process.arch} (the platform package is an optional dependency).`);
  }

  await rm(join(out, 'node'), { recursive: true, force: true });
  await rm(join(out, 'stage.json'), { force: true });
  await buildPackage({ out: join(out, 'daemon') });
  for (const { name, from } of pty) await cp(from, join(out, 'daemon', 'node_modules', '@lydell', name), { recursive: true, dereference: true });

  const staged = join(out, 'node', process.platform === 'win32' ? 'node.exe' : 'node');
  await mkdir(dirname(staged), { recursive: true });
  await copyFile(node, staged);
  if (process.platform !== 'win32') await chmod(staged, 0o755);
  if (license) await copyFile(license, join(out, 'node', 'LICENSE'));

  const rootPackage = JSON.parse(await readFile(join(root, 'package.json'), 'utf8'));
  const info = {
    version: rootPackage.version,
    node: nodeVersion(staged),
    platform: process.platform,
    arch: process.arch,
    nodeSha256: createHash('sha256').update(await readFile(staged)).digest('hex')
  };
  await writeFile(join(out, 'stage.json'), `${JSON.stringify(info, null, 2)}\n`);
  return out;
}

const defaultMain = join(root, 'desktop', 'app', 'main.js');

/**
 * `ws` (reached through src/daemon/pty-client.ts, for findPtyHost) tries `require('bufferutil')` and `require('utf-8-validate')` inside try/catch
 * and goes on without them. The app's main process opens no socket, so both are bundled as a module that throws: the bundle then requires no
 * module that is not a Node built-in except electron.
 */
const optionalWsModules = {
  name: 'optional-ws-modules',
  setup(pluginBuild) {
    pluginBuild.onResolve({ filter: /^(bufferutil|utf-8-validate)$/ }, args => ({ path: args.path, namespace: 'optional-ws-module' }));
    pluginBuild.onLoad({ filter: /.*/, namespace: 'optional-ws-module' }, args => ({ contents: `throw new Error(${JSON.stringify(`${args.path} is not bundled`)});`, loader: 'js' }));
  }
};

/**
 * Bundles the app's main process, desktop/src/main.ts, into one CommonJS file (default desktop/app/main.js). Only `electron` stays external.
 * `smoke` sets the define XDEV_AI_DESKTOP_SMOKE to "1" (the smoke branch of main.ts stays) or "0" (minifySyntax folds the test and drops the
 * branch, so the release bundle holds no smoke code: check D12). main.ts never imports src/daemon/cli.ts, so `runCli(` is not in either (D20).
 */
async function bundleMain({ outFile = defaultMain, smoke = false } = {}) {
  outFile = resolve(outFile);
  await rm(outFile, { force: true });
  await build({
    entryPoints: [join(root, 'desktop', 'src', 'main.ts')], outfile: outFile, bundle: true, platform: 'node', format: 'cjs', target: 'es2022',
    external: ['electron'], plugins: [optionalWsModules], define: { 'process.env.XDEV_AI_DESKTOP_SMOKE': smoke ? '"1"' : '"0"' }, minifySyntax: true, legalComments: 'none', logLevel: 'warning'
  });
  return outFile;
}

module.exports = { stageDesktop, findNodeLicense, strictProblems, bundleMain, defaultOut };

function parseArguments(argv) {
  const options = { strict: false, smoke: false };
  for (let index = 0; index < argv.length; index++) {
    const arg = argv[index];
    if (arg === '--strict') options.strict = true;
    else if (arg === '--smoke') options.smoke = true;
    else if (arg === '--node' || arg === '--node-license' || arg === '--out' || arg === '--main-out') {
      const value = argv[++index];
      if (value === undefined || value.startsWith('--')) throw new Error(`The option ${arg} needs a value.`);
      options[{ '--node': 'node', '--node-license': 'nodeLicense', '--out': 'out', '--main-out': 'mainOut' }[arg]] = value;
    } else throw new Error(`Unknown option ${arg}.`);
  }
  return options;
}

if (require.main === module) {
  (async () => {
    let options;
    try {
      options = parseArguments(process.argv.slice(2));
    } catch (error) {
      console.error(`${error.message}\nUsage: node scripts/desktop-stage.cjs [--node <file>] [--node-license <file>] [--strict] [--smoke] [--out <folder>] [--main-out <file>]`);
      process.exitCode = 2;
      return;
    }
    const { smoke, mainOut, ...stageOptions } = options;
    const out = await stageDesktop(stageOptions);
    console.log(`Staged ${out}`);
    console.log((await readFile(join(out, 'stage.json'), 'utf8')).trim());
    console.log(`Bundled ${await bundleMain({ smoke, outFile: mainOut })} (${smoke ? 'smoke' : 'release'} build)`);
  })().catch(error => {
    console.error(error.message);
    process.exitCode = 1;
  });
}
