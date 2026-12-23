import { spawnSync } from 'node:child_process';
import { chmodSync, existsSync, mkdirSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { homedir, userInfo } from 'node:os';
import { dirname, join } from 'node:path';
import { defaultPort } from './paths';

/**
 * `xdev-ai service` (docs/specs/2026-12-23-service-install-design.md): a systemd unit of the person, so that the daemon starts with the
 * computer. Linux only. No administrator rights are used, and nothing is installed while the person's services end at sign-out.
 */

export const serviceUnit = 'xdev-ai.service';
const mark = '# Written by xdev-ai service install. `xdev-ai service remove` takes it away.';

export interface CommandResult { status: number | null; stdout: string; stderr: string }

/** The computer as the service needs it; tests play one. */
export interface ServiceHost {
  platform: NodeJS.Platform;
  home: string;
  env: NodeJS.ProcessEnv;
  /** The person's user name, or the number of a user that has none, as in a container. */
  readonly user: string;
  uid: number;
  /** The program and the script that the unit starts. */
  node: string;
  main: string;
  /** Whether systemd runs this computer. */
  systemd(): boolean;
  exists(path: string): boolean;
  run(command: string, args: string[], env: NodeJS.ProcessEnv): CommandResult;
  /** How long the service manager of the person may take to come after linger was turned on. */
  waitMs?: number;
}

export function currentServiceHost(): ServiceHost {
  const uid = process.getuid?.() ?? -1;
  return {
    platform: process.platform, home: homedir(), env: process.env, uid,
    // Asked only where it is needed: `userInfo` throws for a user that the computer has no entry for, and every command makes this host.
    get user() {
      try {
        return userInfo().username;
      } catch {
        return String(uid);
      }
    },
    node: process.execPath, main: join(__dirname, 'main.js'), systemd: () => existsSync('/run/systemd/system'), exists: existsSync,
    run(command, args, env) {
      const { status, stdout, stderr, error } = spawnSync(command, args, { encoding: 'utf8', env, timeout: 30_000 });
      return { status: error ? null : status, stdout: stdout ?? '', stderr: stderr || (error?.message ?? '') };
    }
  };
}

/** What the unit starts. */
export interface UnitFacts { node: string; main: string; data: string; port: number }

/** One quoted word of a unit file. `$` stands for a variable only in the arguments of a command, and there `$$` is a `$`. */
function word(text: string, argument = false): string {
  if (/[\r\n]/.test(text)) throw new Error(`A value with a line break cannot be written into a systemd unit: ${JSON.stringify(text.slice(0, 80))}`);
  const safe = text.replace(/\\/g, '\\\\').replace(/"/g, '\\"').replace(/%/g, '%%');
  return `"${argument ? safe.replace(/\$/g, '$$$$') : safe}"`;
}

export function unitText({ node, main, data, port, env }: UnitFacts & { env: Record<string, string> }): string {
  return [
    mark, '[Unit]', 'Description=xDev AI daemon', 'StartLimitIntervalSec=300', 'StartLimitBurst=5', '',
    '[Service]', `ExecStart=${word(node)} ${word(main, true)} --data ${word(data, true)} --port ${port}`,
    ...Object.entries(env).map(([name, value]) => `Environment=${word(`${name}=${value}`)}`),
    // The terminals are children of the daemon that outlive it. A test run that is killed for its memory does not end the others.
    'KillMode=process', 'OOMPolicy=continue',
    // 4: a daemon already runs for this data folder (`alreadyRunsCode` in main.ts).
    'Restart=on-failure', 'RestartSec=5', 'RestartPreventExitStatus=4', '',
    '[Install]', 'WantedBy=default.target', ''
  ].join('\n');
}

/** What a unit that `unitText` wrote starts; undefined for any other text. */
export function readUnit(text: string): UnitFacts | undefined {
  const quoted = '"((?:[^"\\\\]|\\\\.)*)"';
  const found = text.startsWith(mark) && new RegExp(`^ExecStart=${quoted} ${quoted} --data ${quoted} --port (\\d+)$`, 'm').exec(text);
  if (!found) return undefined;
  const plain = (value: string) => value.replace(/\\(.)/g, '$1').replace(/%%/g, '%');
  const argument = (value: string) => plain(value).replace(/\$\$/g, '$');
  return { node: plain(found[1]), main: argument(found[2]), data: argument(found[3]), port: Number(found[4]) };
}

const networkNames = ['HTTP_PROXY', 'HTTPS_PROXY', 'ALL_PROXY', 'NO_PROXY'].flatMap(name => [name, name.toLowerCase()]);
const carried = ['PATH', ...networkNames, 'NODE_EXTRA_CA_CERTS', 'SSL_CERT_FILE', 'SSL_CERT_DIR'];

/** The variables that go into the unit, and the names of those that hold a user name or a password and stay out of it. */
function environmentOf(env: NodeJS.ProcessEnv): { env: Record<string, string>; secret: string[] } {
  const set = carried.filter(name => env[name]);
  // NO_PROXY is a list of names; in an address, whatever stands before an @ is a user name with or without a password.
  const secret = set.filter(name => networkNames.includes(name) && !/^no_proxy$/i.test(name) && env[name]!.includes('@'));
  return { env: Object.fromEntries(set.filter(name => !secret.includes(name)).map(name => [name, env[name]!])), secret };
}

export const unitFile = (host: ServiceHost) => join(host.home, '.config', 'systemd', 'user', serviceUnit);
/** What the person added with `systemctl edit`. */
const editsFolder = (host: ServiceHost) => `${unitFile(host)}.d`;
/** The person's folder for units until the computer stops. One of the same name in `unitFile` counts before it. */
const passingFile = (host: ServiceHost) => join(host.env.XDG_RUNTIME_DIR || `/run/user/${host.uid}`, 'systemd', 'user', serviceUnit);

/** The text of the unit, or undefined when there is none. */
function unitNow(host: ServiceHost): string | undefined {
  try {
    return readFileSync(unitFile(host), 'utf8');
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return undefined;
    throw error;
  }
}

/** The unit for a command that also has to work where nobody reads units: a folder that cannot be read has none. */
function unitIfAny(host: ServiceHost): string | undefined {
  try {
    return host.platform === 'linux' ? unitNow(host) : undefined;
  } catch {
    return undefined;
  }
}

/** The environment for a command to systemd. A terminal of code-server does not name the folder of the person's service manager. */
function managerEnvironment(host: ServiceHost): NodeJS.ProcessEnv {
  const folder = `/run/user/${host.uid}`;
  return host.env.XDG_RUNTIME_DIR || !host.exists(folder) ? host.env : { ...host.env, XDG_RUNTIME_DIR: folder };
}

const manage = (host: ServiceHost, ...args: string[]) => host.run('systemctl', ['--user', ...args], managerEnvironment(host));

function must(host: ServiceHost, ...args: string[]): void {
  const done = manage(host, ...args);
  if (done.status !== 0) throw new Error(`systemctl --user ${args.join(' ')} failed: ${done.stderr.trim() || `status ${done.status}`}`);
}

/** What systemd says of the unit: active, activating (also while it waits to start a crashed daemon again), failed, inactive. */
const activity = (host: ServiceHost) => manage(host, 'is-active', serviceUnit).stdout.trim();

/** How a person types a command to systemd here. */
const typed = (host: ServiceHost, command: string, program = 'systemctl') => `${host.env.XDG_RUNTIME_DIR ? '' : `XDG_RUNTIME_DIR=/run/user/${host.uid} `}${program} --user ${command}`;
/** The command that writes the unit again without changing what it starts. */
const again = (unit: UnitFacts, folder: string) => `xdev-ai service install${unit.port === defaultPort ? '' : ` --port ${unit.port}`}${folder}`;
/** A folder as one argument for the shell. */
const quoted = (path: string) => `'${path.replace(/'/g, `'\\''`)}'`;

/** Whether the person's services run without a sign-in. For somebody who is not signed in, `loginctl` knows nothing: that is off too. */
const lingers = (host: ServiceHost) => host.run('loginctl', ['show-user', host.user, '-p', 'Linger', '--value'], host.env).stdout.trim() === 'yes';

export type ServiceState =
  | { state: 'none' }
  /** `foreign`: somebody else wrote the file. */
  | { state: 'foreign'; file: string }
  | { state: 'on' | 'off' | 'signed-in' | 'gone'; unit: UnitFacts; missing?: string };

export function serviceState(host: ServiceHost): ServiceState {
  const text = unitIfAny(host);
  if (text === undefined) return { state: 'none' };
  const unit = readUnit(text);
  if (!unit) return { state: 'foreign', file: unitFile(host) };
  const missing = missingProgram(host, unit);
  if (missing) return { state: 'gone', unit, missing };
  if (!lingers(host)) return { state: 'signed-in', unit };
  return { state: manage(host, 'is-enabled', serviceUnit).status === 0 ? 'on' : 'off', unit };
}

const missingProgram = (host: ServiceHost, unit: UnitFacts) => [unit.node, unit.main].find(path => !host.exists(path));

/** The unit when it is ours and for this data folder: `start` and `stop` then go by it. */
export function unitFor(host: ServiceHost, data: string): UnitFacts | undefined {
  const text = unitIfAny(host), unit = text === undefined ? undefined : readUnit(text);
  return unit?.data === data ? unit : undefined;
}

/** Has systemd start the daemon. The count of starts is cleared first: systemd counts those by hand too, and refuses the sixth in five minutes. */
export function startService(host: ServiceHost, unit: UnitFacts, folder = ''): void {
  const missing = missingProgram(host, unit);
  if (missing) throw new Error(`The service starts a program that is gone: ${missing}. Install it again with ${again(unit, folder)}.`);
  manage(host, 'reset-failed', serviceUnit);
  must(host, 'start', serviceUnit);
}

/** Keeps the service off where no daemon answers: systemd starts one that crashed again five seconds later. True when it was about to. */
export function stopService(host: ServiceHost): boolean {
  const before = activity(host);
  manage(host, 'stop', serviceUnit);
  return before === 'activating' || before === 'active';
}

export interface InstallOptions {
  data: string;
  port: number;
  /** The process of the daemon that runs for the data folder: it goes on, and is not started. */
  running?: number;
  /** Has the service start the daemon with `startService`, and waits for the port that it answers on. */
  start(begin: () => void): Promise<number>;
  /** ` --data <folder>` when the person gave one: the commands that the messages name need it too. */
  folder?: string;
  dryRun?: boolean;
  /** Asks y/N; absent when nobody can answer. */
  confirm?(question: string): Promise<boolean> | boolean;
  out(text: string): void;
}

/** Why the service cannot be installed on this computer, whatever the person says. */
function refusal(host: ServiceHost): string | undefined {
  if (host.platform !== 'linux') return 'xdev-ai service works on Linux only for now.';
  if (/[\\/]_npx[\\/]/.test(host.main)) return 'npx keeps this program in a folder that npm may clear. Run npm install -g @xdev-asia/ai-web, then xdev-ai service install.';
  if (!host.systemd()) return 'systemd does not run this computer, so xDev AI cannot be started by it.';
  if (/["'\\\u0000-\u001f]/.test(host.node)) return `systemd starts no program with a quote, a backslash or a tab in its path: ${host.node}.`;
  return undefined;
}

/** Turns linger on when the person says yes; true when it did. Without it the service would end at sign-out, with its terminals and steps. */
async function allowWithoutSignIn(host: ServiceHost, { confirm, folder = '' }: InstallOptions): Promise<boolean> {
  if (lingers(host)) return false;
  const command = `loginctl enable-linger ${host.user}`;
  const agreed = await confirm?.(`Your services run only while you are signed in. For xDev AI to start with the computer, they must run while nobody is signed in (“linger”).
The daemon then works with the sign-ins and tokens in its data folder while you are away, and carries out what people approve on the operations web where you turned that on.
Turn it on with ${command}? [y/N] `);
  if (!agreed) throw new Error(`Nothing was installed: without it, xDev AI would stop when you sign out. To allow it, run ${command}, then xdev-ai service install${folder} again.`);
  const done = host.run('loginctl', ['enable-linger', host.user], host.env);
  if (done.status !== 0) throw new Error(`Nothing was installed: ${command} was refused (${done.stderr.trim() || `status ${done.status}`}). Ask an administrator to run sudo ${command}.`);
  return true;
}

async function managerAnswers(host: ServiceHost): Promise<boolean> {
  for (const end = Date.now() + (host.waitMs ?? 10_000); ;) {
    if (manage(host, 'show', '-p', 'Version').status === 0) return true;
    if (Date.now() >= end) return false;
    await new Promise(resolve => setTimeout(resolve, 200));
  }
}

export async function installService(host: ServiceHost, options: InstallOptions): Promise<void> {
  const { out, data, port, running, folder = '' } = options, file = unitFile(host), facts = { node: host.node, main: host.main, data, port };
  const refused = refusal(host);
  if (refused) throw new Error(refused);
  const { env, secret } = environmentOf(host.env), text = unitText({ ...facts, env });
  if (options.dryRun) {
    out(`${file}:\n\n${text}\nCommands:\n${[
      `loginctl enable-linger ${host.user}   (when your services end at sign-out, after you say yes)`, 'systemctl --user daemon-reload', `systemctl --user enable ${serviceUnit}`,
      ...(running !== undefined ? [] : [`systemctl --user reset-failed ${serviceUnit}`, `systemctl --user start ${serviceUnit}`])
    ].map(line => `  ${line}\n`).join('')}Nothing was changed.\n`);
    return;
  }
  const before = unitNow(host), known = before === undefined ? undefined : readUnit(before);
  if (before !== undefined && !before.startsWith(mark)) throw new Error(`${file} was not written by xdev-ai, so it is left as it is. Move it away first.`);
  // systemd does not start a unit that runs, and the daemon of the other folder would belong to a unit that names this one.
  if (known && known.data !== data && activity(host) === 'active') {
    throw new Error(`The service runs the daemon of another data folder: ${known.data}. There is one service for each person. Stop that daemon first: xdev-ai stop --data ${quoted(known.data)}`);
  }
  const allowed = await allowWithoutSignIn(host, options);
  try {
    if (!await managerAnswers(host)) throw new Error(`The service manager of ${host.user} does not answer (systemctl --user). Nothing was installed.`);
    mkdirSync(dirname(file), { recursive: true });
    const write = (content: string) => { writeFileSync(file, content, { mode: 0o600 }); chmodSync(file, 0o600); };
    write(text);
    try {
      must(host, 'daemon-reload');
      must(host, 'enable', serviceUnit);
    } catch (error) {
      if (before === undefined) rmSync(file, { force: true });
      else write(before);
      manage(host, 'daemon-reload');
      throw error;
    }
  } catch (error) {
    if (!allowed) throw error;
    throw new Error(`${(error as Error).message}\nYour services now run while nobody is signed in. To undo that: loginctl disable-linger ${host.user}`);
  }
  // Asked before it is said that it works: a data folder that cannot be written ends the daemon at each start.
  let uses = port;
  if (running === undefined) {
    try {
      uses = await options.start(() => startService(host, facts, folder));
    } catch (error) {
      throw new Error(`The service is installed (${file}), but its daemon did not start. ${(error as Error).message}\nWhat systemd says: ${typed(host, `status ${serviceUnit}`)}. To take the service away: xdev-ai service remove`);
    }
  }
  out(`xDev AI starts with the computer from now on: port ${port}, data folder ${data} (${file}).\n`);
  if (uses !== port) out(`Another program holds port ${port} now, so the daemon runs on port ${uses} until its next start. To choose another port: xdev-ai service install --port <port>${folder}\n`);
  const changes = known ? ([['port', known.port, port], ['data folder', known.data, data], ['program', known.main, host.main], ['Node.js', known.node, host.node]] as const).filter(([, was, is]) => was !== is) : [];
  if (changes.length) out(`Changed: ${changes.map(([what, was, is]) => `${what} ${was} is now ${is}`).join('; ')}.\n`);
  for (const name of secret) {
    out(`${name} holds a user name or a password, so it was not copied into the service. To add it: ${typed(host, `edit ${serviceUnit}`)}, with the lines [Service] and Environment="${name}=…", where a % is written %%.\n`);
  }
  if (secret.length) out(`Then close the file that this makes, since other users of the computer can read it: chmod 600 ${quoted(join(editsFolder(host), 'override.conf'))}. It counts after xdev-ai stop${folder} and xdev-ai start${folder}.\n`);
  if (host.env.SSH_AUTH_SOCK) out('The service does not have the SSH agent of this shell (SSH_AUTH_SOCK): a push with a key that needs the agent can fail.\n');
  if (running === undefined) return;
  if (Number(manage(host, 'show', serviceUnit, '-p', 'MainPID', '--value').stdout) === running) {
    out(before === text ? 'Its daemon runs already, and nothing changed.\n' : `Its daemon goes on as it is. What changed counts after xdev-ai stop${folder} and xdev-ai start${folder}; terminals keep running.\n`);
    return;
  }
  out(`The daemon that runs now goes on as it is. The service takes over at the next start of the computer, or when you run xdev-ai stop --terminals${folder} (it ends every terminal and working step) and xdev-ai start${folder}.\n`);
}

export function removeService(host: ServiceHost, out: (text: string) => void): void {
  if (host.platform !== 'linux') throw new Error('xdev-ai service works on Linux only for now.');
  const file = unitFile(host), text = unitNow(host);
  if (text === undefined) { out('The xDev AI service is not installed.\n'); return; }
  if (!text.startsWith(mark)) throw new Error(`${file} was not written by xdev-ai, so it is left as it is.`);
  const answers = manage(host, 'show', '-p', 'Version').status === 0, passing = passingFile(host);
  if (answers) {
    if (activity(host) === 'active') {
      // systemd would forget KillMode with the file, and end every terminal at the next stop or crash. This copy is gone when the computer stops.
      mkdirSync(dirname(passing), { recursive: true });
      writeFileSync(passing, text, { mode: 0o600 });
    } else {
      // Nothing runs in it: a daemon that crashed is not started again.
      manage(host, 'stop', serviceUnit);
      rmSync(passing, { force: true });
    }
    must(host, 'disable', serviceUnit);
  } else rmSync(join(dirname(file), 'default.target.wants', serviceUnit), { force: true });
  rmSync(file, { force: true });
  if (answers) manage(host, 'daemon-reload');
  out('xDev AI no longer starts with the computer. A daemon that runs goes on until xdev-ai stop.\n');
  if (edits(host).length) out(`What you added to the service yourself is still there, and a new install would use it: ${edits(host).map(quoted).join(', ')}\n`);
  out(`Your services may still run while nobody is signed in. If nothing else needs that: loginctl disable-linger ${host.user}\n`);
}

/** The files that `systemctl edit` made; a password can be in one. */
function edits(host: ServiceHost): string[] {
  try {
    return readdirSync(editsFolder(host)).map(name => join(editsFolder(host), name));
  } catch {
    return [];
  }
}

/** What `status` says of the service, for the daemon of this data folder. `running`: one answers. */
export function serviceLine(host: ServiceHost, data: string, folder = '', running = true): string | undefined {
  if (host.platform !== 'linux') return undefined;
  const found = serviceState(host);
  // Where it could not be installed, nothing is offered.
  if (found.state === 'none') return refusal(host) ? undefined : `It does not start with the computer. To change that: xdev-ai service install${folder}.`;
  if (found.state === 'foreign') return `${found.file} was not written by xdev-ai, so nothing is known of its service.`;
  if (found.unit.data !== data) {
    return `The service starts with another data folder: ${found.unit.data}. To have it start this one: xdev-ai stop --data ${quoted(found.unit.data)}, then xdev-ai service install --data ${quoted(data)}`;
  }
  if (found.state === 'gone') return `The service cannot start: ${found.missing} is gone. Install it again: ${again(found.unit, folder)}`;
  if (found.state === 'signed-in') return `The service ends when you sign out, and starts only when you sign in. To change that: loginctl enable-linger ${host.user}`;
  if (found.state === 'off') return `The service is turned off. To turn it on: ${again(found.unit, folder)}`;
  const does = running ? '' : activity(host);
  if (does === 'activating' || does === 'failed') {
    return `The service ${does === 'failed' ? 'gave up: its daemon ended at every start' : 'is starting its daemon, or tries again after it ended'}. Why it ends: ${typed(host, `-u ${serviceUnit}`, 'journalctl')}`;
  }
  return 'It starts with the computer.';
}
