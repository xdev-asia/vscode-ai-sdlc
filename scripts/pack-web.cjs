const { build } = require('esbuild');
const { spawnSync } = require('node:child_process');
const { cp, mkdir, readFile, rm, writeFile } = require('node:fs/promises');
const { existsSync } = require('node:fs');
const { dirname, join, resolve } = require('node:path');

// Builds the npm package of the standalone daemon, @xdev-asia/ai-web, in build/ai-web/ (docs/specs/2026-12-12-standalone-web-design.md, part 3.11).
// Run it after `npm run build`: it bundles the daemon's tsc output in dist/ and copies the page (dist/daemon/web/) and media/.
//
//   node scripts/pack-web.cjs          build the folder
//   node scripts/pack-web.cjs --pack   and then `npm pack` it into build/ (the tarball, which is ignored by git)
//
// Everything is bundled except the pty library, which has native files and is the package's one dependency: @lydell/node-pty
// (prebuilt binaries for win32, darwin and linux on x64 and arm64) first, node-pty as the loader's second choice (src/daemon/node-pty.ts).

const root = resolve(__dirname, '..');
const defaultOut = join(root, 'build', 'ai-web');
const ptyLibrary = { name: '@lydell/node-pty', version: '1.2.0-beta.19' };
// ws can use these two when they are installed; neither is, so they stay out of the bundle.
const external = ['@lydell/node-pty', 'node-pty', 'bufferutil', 'utf-8-validate'];

// The MIT text of xterm.js (node_modules/@xterm/xterm/LICENSE, as dist/daemon/web/app.js.LICENSE.txt holds it), for its packages that
// ship no LICENSE file of their own (@xterm/headless, @xterm/addon-serialize) when @xterm/xterm is not installed beside them.
const xtermLicense = `Copyright (c) 2017-2019, The xterm.js authors (https://github.com/xtermjs/xterm.js)
Copyright (c) 2014-2016, SourceLair Private Company (https://www.sourcelair.com)
Copyright (c) 2012-2013, Christopher Jeffrey (https://github.com/chjj/)

Permission is hereby granted, free of charge, to any person obtaining a copy
of this software and associated documentation files (the "Software"), to deal
in the Software without restriction, including without limitation the rights
to use, copy, modify, merge, publish, distribute, sublicense, and/or sell
copies of the Software, and to permit persons to whom the Software is
furnished to do so, subject to the following conditions:

The above copyright notice and this permission notice shall be included in
all copies or substantial portions of the Software.

THE SOFTWARE IS PROVIDED "AS IS", WITHOUT WARRANTY OF ANY KIND, EXPRESS OR
IMPLIED, INCLUDING BUT NOT LIMITED TO THE WARRANTIES OF MERCHANTABILITY,
FITNESS FOR A PARTICULAR PURPOSE AND NONINFRINGEMENT. IN NO EVENT SHALL THE
AUTHORS OR COPYRIGHT HOLDERS BE LIABLE FOR ANY CLAIM, DAMAGES OR OTHER
LIABILITY, WHETHER IN AN ACTION OF CONTRACT, TORT OR OTHERWISE, ARISING FROM,
OUT OF OR IN CONNECTION WITH THE SOFTWARE OR THE USE OR OTHER DEALINGS IN
THE SOFTWARE.`;

async function licenseFile(directory) {
  for (const name of ['LICENSE', 'LICENSE.md', 'LICENSE.txt', 'license']) {
    try { return (await readFile(join(directory, name), 'utf8')).trim(); } catch { /* try the next name */ }
  }
  return undefined;
}

async function licenseOf(directory) {
  const own = await licenseFile(directory);
  if (own) return own;
  const { name, license } = JSON.parse(await readFile(join(directory, 'package.json'), 'utf8'));
  if (String(name).startsWith('@xterm/') && license === 'MIT') {
    return (await licenseFile(join(dirname(directory), 'xterm'))) ?? xtermLicense;
  }
  return `License: ${license ?? 'see the package'}`;
}

/** Bundles `entryPoints` (name -> file) into `outdir`; returns the node_modules folders that went into the bundles. */
async function bundle(entryPoints, outdir, extra = {}) {
  const { metafile } = await build({
    // The ES module build first: jsonc-parser's main is a UMD file that requires its parts by a `require` it is handed, which esbuild cannot follow.
    entryPoints, outdir, bundle: true, platform: 'node', format: 'cjs', target: 'node20', external, mainFields: ['module', 'main'],
    metafile: true, legalComments: 'none', logLevel: 'warning', absWorkingDir: root, ...extra
  });
  const dependencies = new Set();
  for (const output of Object.values(metafile.outputs)) {
    for (const input of Object.keys(output.inputs)) {
      const pkg = /^(.*node_modules\/(?:@[^/]+\/)?[^/]+)\//.exec(input.replace(/\\/g, '/'));
      if (pkg) dependencies.add(resolve(root, pkg[1]));
    }
  }
  return dependencies;
}

function readme(version) {
  return `# @xdev-asia/ai-web

xDev AI as a web page on your own computer, without VS Code: a small local daemon (a Node.js process) and a page in your browser with
Squad and its Board, Terminals for Claude Code, Codex and Gemini CLI, Accounts with their quota, Projects with trust, and Settings.

**Preview (${version}).** This is phase 2 of the standalone version: terminals, accounts, projects, settings, Squad with its SDLC workflow, the MCP
server, and of phase 3 the link to the operations web and the knowledge repository. Of the VS Code extension it does not have yet: the project
overview, API profiles and their chat, Notion, Spec Kit, and the audit log page.

## Use

\`\`\`
npx @xdev-asia/ai-web
\`\`\`

With no command this starts the daemon when none runs and opens the page in your browser with a one-time code. The daemon listens on
\`127.0.0.1\` only (port 8790; a busy port falls back to a free one).

| Command | What it does |
| --- | --- |
| \`start [--port <port>] [--no-open]\` | Start the daemon when none runs, then open the page |
| \`stop [--terminals]\` | Stop the daemon; the terminals keep running. With \`--terminals\`, also the pty host and every terminal |
| \`open [--print]\` | Open the page with a new one-time code; with \`--print\`, print the address with the code instead |
| \`status\` | Show whether the daemon runs, and where, and the \`ssh\` command that reaches it from another computer |
| \`service install [--port <port>] [--dry-run]\` | On Linux with systemd: have the daemon start with the computer, see **On a server** |
| \`service remove\` | Take that back; a daemon that runs goes on |
| \`import-settings <file>\` | Copy the \`xdevAi.*\` keys of a VS Code user \`settings.json\`; asks y/N for each key that names a program, or that MCP, observe or knowledge use |

Every command takes \`--data <folder>\`; any other option is refused with the usage. \`xdev-ai --version\` prints the version. To install the command: \`npm install -g @xdev-asia/ai-web\`, then run \`xdev-ai\`.

## Squad and MCP

Add the project's folder in **Projects** and trust it, then choose it at the top of **Squad**. The view and the Board are those of the extension, with the
same state when both use one data folder; a run that VS Code works on shows here as running elsewhere, and the other way round. In a project that is
not trusted you can look at both, and Squad starts nothing; taking the trust back stops what runs there and closes its questions.
A step goes on with every page closed, until the daemon stops; a step started in VS Code ends with its window.

- **Questions come up on the page**, on every page that is open; the first answer counts. With no page open a question that changes something is refused,
  and a confirmation that an MCP client waits for stays until a page opens.
- **MCP.** Each trusted project has its own MCP server with its own token while \`xdevAi.mcp.autoStart\` is on or you start it in the **MCP** tab. The terminals of
  the project get \`XDEV_AI_MCP_URL\` and \`XDEV_AI_MCP_TOKEN\`. "VS Code" in \`xdevAi.mcp.confirmIn\` means this page here. The projects share the setting of the fixed port, so
  only the first server that starts has it: a client you start yourself finds the server of another project through the variables, not through the port.
- **Auto approve** is on the **Workflow** tab: **Turn on auto approve…** lets you choose who approves the requirements, then asks once and says what goes on without a
  question and what still asks. With **I approve the requirements** (product owner mode) a card takes your idea, shows the requirements with their questions, and
  then what needs you. It holds for every project of this data folder, and a project cannot turn it on.
- **The team's operations web and knowledge repository** are in the section **Team** on the **Project** tab. **Connect** asks for the address, lets this machine in
  with the browser or a token, and shows what is sent before anything is. A connected project goes on without a page, also after the daemon starts again.
  With the team library, skills, Squad memory and artifacts are the same on every machine of the project. When the documents are in a repository beside the code, add a
  \`.code-workspace\` file with both folders as the project, then press **Choose**. When VS Code uses the same data folder, one of the two sends a project at a time.
- **Open a run's folder.** Set \`xdevAi.web.editorCommand\` to a program such as \`code\`; without it the folder is only named.
- **Commands from the project's own settings** (service, worktree set-up and check commands in its \`.vscode/settings.json\` or workspace file) run after you read and
  agree to them: with the button of the notice, or **Review Workspace Commands** on the **Project** tab of Squad, where you can also withdraw it. A changed command asks
  again. An agreement given in VS Code does not count here. Commands in your own settings (**Settings**, level User) run without it.

## On a server

The daemon listens on \`127.0.0.1\` only. From another computer you reach it through an SSH tunnel:

1. On the server: \`xdev-ai start --no-open\`. Without a display no browser is started in any case.
2. Once: set \`xdevAi.web.terminalPort\` to a fixed port, for example \`{ "xdevAi.web.terminalPort": 8791 }\` in \`settings.json\` of the data folder, then
   run \`xdev-ai stop --terminals\` (it ends every terminal) and \`xdev-ai start --no-open\`. Without it the terminals' port changes when their host starts again.
3. On the server: \`xdev-ai status\`. Run the \`ssh\` command it prints on your computer. Both ends must use the same port numbers: the daemon
   answers only to its own address. When \`ssh\` says that it cannot listen to a port, your computer uses that port already, for example for
   the desktop app: start the server's daemon with another \`--port\`. With \`-o ExitOnForwardFailure=yes\` \`ssh\` stops then, instead of going
   on without that port.
4. On the server: \`xdev-ai open --print\`. Open the address on your computer within 60 seconds; it is good once.

**Start with the computer.** On the server, once: \`xdev-ai service install\` (with \`--port\` when you use another one). After a restart of the server, a
power cut or a crash, the daemon then runs again without anybody signing in. It is a systemd service of your user and needs no administrator, except where the
computer keeps people from running services while they are signed out; the command says so. \`--dry-run\` shows what it would do.

- **What a restart ends.** Terminals and working steps end with the computer. Start a step again yourself. Projects that are sent to the operations web go on by themselves; another
  one, and its MCP server, start when you open it on the page.
- The daemon then runs while you are signed out, with the sign-ins and tokens in its data folder.
- \`xdev-ai stop\` still stops it, until \`xdev-ai start\` or the next restart. \`xdev-ai status\` says whether it starts with the computer.
- It keeps the \`PATH\` and the proxy settings of the shell you installed it from. Run the command again after you change them, after an update of Node.js by a version
  manager, or to change the port; it counts after \`xdev-ai stop\` and \`xdev-ai start\`, and the terminals keep running. It does not have your SSH agent: a push with a key that needs the agent can fail.

Terminals run on when you close the browser or the tunnel. Several people on one server each use their own user, with their own \`--port\` and
\`xdevAi.web.terminalPort\`.

## Data folder

By default the daemon uses the folder xDev AI keeps in VS Code's global storage when it finds one, so accounts and runs are shared with the
extension; with several editors, code-server among them, it asks you to choose one with \`--data\`. Without VS Code it uses its own folder
(\`%LOCALAPPDATA%\\xdev-ai\` on Windows, \`~/Library/Application Support/xdev-ai\` on macOS, \`$XDG_DATA_HOME/xdev-ai\` or \`~/.local/share/xdev-ai\` on Linux). It holds \`daemon.key\`
(proves the daemon to the command), \`daemon.json\`, \`settings.json\`, \`projects.json\`, \`trust.json\`, and the logs. Keep it private: the
files that hold keys are readable by your user only.

## Requirements

- Node.js 20.3 or newer.
- Windows, macOS, or Linux, on x64 or arm64. The terminals use \`@lydell/node-pty\`, which lists prebuilt binaries for these six combinations;
  nothing is compiled when you install. Install without \`--omit=optional\`: the binary for your platform is an optional dependency.
- **Linux:** the page is opened with \`xdg-open\`. Without a display (a server, a container) use \`open --print\` and a tunnel, as above. **Preview status:** this package was run on Windows, and by its tests on Linux x64. macOS uses the same code and the prebuilt binaries, but was not run.

If no pty library loads, the pty host cannot start: the Terminals page shows its reason, which names your platform and CPU and where to
report it (https://github.com/xdev-asia/vscode-ai-sdlc/issues), and \`ptyhost.log\` in the data folder holds the whole text.

## License

Apache-2.0. The licenses of the code bundled in this package are in THIRD-PARTY-NOTICES.txt.
`;
}

async function buildPackage({ out = defaultOut } = {}) {
  const dist = join(root, 'dist');
  const rootPackage = JSON.parse(await readFile(join(root, 'package.json'), 'utf8'));
  for (const file of ['daemon/cli.js', 'daemon/main.js', 'daemon/pty-host-main.js', 'daemon/web/app.js', 'workspace-key.js']) {
    try { await readFile(join(dist, file)); } catch { throw new Error(`dist/${file} is missing: run npm run build first.`); }
  }
  await rm(out, { recursive: true, force: true });
  await mkdir(join(out, 'dist', 'daemon'), { recursive: true });

  const dependencies = new Set();
  const add = found => { for (const directory of found) dependencies.add(directory); };
  // The command carries the shebang; `npm install` makes the bin file executable.
  add(await bundle({ cli: join(dist, 'daemon', 'cli.js') }, join(out, 'dist', 'daemon'), { banner: { js: '#!/usr/bin/env node' } }));
  add(await bundle({ main: join(dist, 'daemon', 'main.js'), 'pty-host-main': join(dist, 'daemon', 'pty-host-main.js') }, join(out, 'dist', 'daemon')));
  // Check 16 compares this file's key with the one the extension computes; it needs vscode-uri, so it is bundled with it.
  add(await bundle({ 'workspace-key': join(dist, 'workspace-key.js') }, join(out, 'dist')));

  const notices = await Promise.all([...dependencies].sort().map(async directory => `${directory.replace(/\\/g, '/').split('node_modules/').at(-1)}\n\n${await licenseOf(directory)}`));
  await writeFile(join(out, 'THIRD-PARTY-NOTICES.txt'), `${notices.join('\n\n---\n\n')}\n\nThe page (dist/daemon/web/app.js) bundles the code listed in dist/daemon/web/app.js.LICENSE.txt.\n`);

  await mkdir(join(out, 'dist', 'daemon', 'web'), { recursive: true });
  for (const name of ['app.js', 'app.css', 'view-theme.css', 'app.js.LICENSE.txt']) await cp(join(dist, 'daemon', 'web', name), join(out, 'dist', 'daemon', 'web', name));
  await cp(join(root, 'media'), join(out, 'media'), { recursive: true });
  await cp(join(root, 'LICENSE'), join(out, 'LICENSE'));
  await writeFile(join(out, 'README.md'), readme(rootPackage.version));

  // The daemon reads the settings' schemas from the package.json beside dist/ (settings.ts readScopes), as it does in the extension, so the
  // package keeps `contributes.configuration` there: no change to the daemon.
  const manifest = {
    name: '@xdev-asia/ai-web',
    version: rootPackage.version,
    description: 'xDev AI in your browser, without VS Code: terminals for Claude Code, Codex and Gemini CLI, accounts with quota, projects and settings, from a local daemon.',
    license: rootPackage.license,
    repository: rootPackage.repository,
    bugs: rootPackage.bugs,
    homepage: 'https://github.com/xdev-asia/vscode-ai-sdlc#readme',
    keywords: ['xdev', 'ai', 'claude-code', 'codex', 'gemini-cli', 'terminal', 'daemon'],
    bin: { 'xdev-ai': 'dist/daemon/cli.js' },
    engines: { node: '>=20.3' },
    files: ['dist', 'media', 'README.md', 'LICENSE', 'THIRD-PARTY-NOTICES.txt'],
    dependencies: { [ptyLibrary.name]: ptyLibrary.version },
    contributes: { configuration: rootPackage.contributes.configuration }
  };
  await writeFile(join(out, 'package.json'), `${JSON.stringify(manifest, null, 2)}\n`);
  return out;
}

/** `npm pack` in `folder`: `dryRun` lists the files and the size without writing the tarball. Returns npm's JSON for the package. */
function npmPack(folder, { dryRun = false, destination } = {}) {
  const args = ['pack', ...(dryRun ? ['--dry-run'] : []), '--json', ...(destination ? ['--pack-destination', destination] : []), '--ignore-scripts'];
  // npm's own script, run by this Node.js: from the npm that started us, else the one that ships beside node (Windows), else `npm` on the PATH.
  const beside = join(dirname(process.execPath), 'node_modules', 'npm', 'bin', 'npm-cli.js');
  const cli = [process.env.npm_execpath, beside].find(path => path && /\.c?js$/.test(path) && existsSync(path));
  const result = cli
    ? spawnSync(process.execPath, [cli, ...args], { cwd: folder, encoding: 'utf8' })
    : spawnSync(process.platform === 'win32' ? 'npm.cmd' : 'npm', args, { cwd: folder, encoding: 'utf8', shell: process.platform === 'win32' });
  if (result.status !== 0) throw new Error(`npm pack failed: ${result.stderr || result.error}`);
  return JSON.parse(result.stdout)[0];
}

module.exports = { buildPackage, npmPack, defaultOut };

if (require.main === module) {
  (async () => {
    const out = await buildPackage();
    console.log(`Built ${out}`);
    if (process.argv.includes('--pack')) {
      const packed = npmPack(out, { destination: join(root, 'build') });
      console.log(`${packed.filename}: ${packed.size} bytes packed, ${packed.unpackedSize} unpacked, ${packed.entryCount} files`);
    }
  })().catch(error => {
    console.error(error);
    process.exitCode = 1;
  });
}
