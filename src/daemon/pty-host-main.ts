/**
 * The pty host's process: `node pty-host-main.js --data <folder> [--port <n>]`. Started detached by the daemon (pty-client.ts
 * `startPtyHost`), it reads daemon.key, listens on 127.0.0.1, and writes ptyhost.json (pid, port, protocol) in the data folder.
 * It refuses to start beside a live pty host of the same folder, and removes ptyhost.json when it stops, if the file still names it.
 */
import { appendFileSync, readFileSync, renameSync, unlinkSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { redact } from './auth';
import { logCrashes } from './crash-log';
import { findPtyHost } from './pty-client';
import { PtyHost } from './pty-host';
import { daemonKeyFile, ptyHostFile, ptyProtocolVersion } from './pty-protocol';

export function parseArguments(argv: readonly string[]): { data: string; port: number } {
  const value = (name: string) => {
    const index = argv.indexOf(name);
    return index >= 0 ? argv[index + 1] : undefined;
  };
  const data = value('--data');
  if (!data) throw new Error('--data <folder> is required.');
  const port = Number(value('--port') ?? 0);
  if (!Number.isInteger(port) || port < 0 || port > 65_535) throw new Error('--port takes a port number.');
  return { data, port };
}

function packageVersion(): string {
  try {
    return String(JSON.parse(readFileSync(join(__dirname, '..', '..', 'package.json'), 'utf8')).version ?? '');
  } catch {
    return '';
  }
}

export async function runPtyHost(argv: readonly string[]): Promise<PtyHost> {
  const { data, port } = parseArguments(argv);
  const record = join(data, ptyHostFile);
  const running = findPtyHost(data);
  if (running && running.pid !== process.pid) throw new Error(`A pty host (process ${running.pid}) already serves ${data}.`);
  const key = readFileSync(join(data, daemonKeyFile));
  // XDEV_AI_PTY_CONPTY_DLL=1 tries node-pty's own conpty.dll on Windows (spec part 3.5: tried in phase 1).
  const host = new PtyHost({ key, version: packageVersion(), useConptyDll: process.env.XDEV_AI_PTY_CONPTY_DLL === '1' });
  const listening = await host.listen(port);
  const temporary = `${record}.${process.pid}.tmp`;
  writeFileSync(temporary, JSON.stringify({ pid: process.pid, port: listening, protocol: ptyProtocolVersion, startedAt: new Date().toISOString() }), { mode: 0o600 });
  renameSync(temporary, record);
  const removeRecord = () => {
    try {
      if (JSON.parse(readFileSync(record, 'utf8')).pid === process.pid) unlinkSync(record);
    } catch {
      // Gone or replaced.
    }
  };
  host.once('stopped', () => {
    removeRecord();
    process.exit(0);
  });
  for (const signal of ['SIGINT', 'SIGTERM', 'SIGHUP', 'SIGBREAK'] as const) process.on(signal, () => void host.stop());
  process.on('exit', removeRecord);
  return host;
}

/** Appends a line to ptyhost.log in the data folder; nothing when there is no folder to write to. */
function logLine(argv: readonly string[], line: string): void {
  try {
    appendFileSync(join(parseArguments(argv).data, 'ptyhost.log'), `${new Date().toISOString()} ${redact(line)}\n`);
  } catch {
    // No folder to write to.
  }
}

if (require.main === module) {
  const argv = process.argv.slice(2);
  // After the start, an error no handler caught is logged and the pty host goes on: ending it would end every terminal.
  logCrashes(process, line => logLine(argv, line));
  runPtyHost(argv).catch(error => {
    logLine(argv, `could not start: ${error instanceof Error ? error.stack ?? error.message : String(error)}`);
    process.exit(1);
  });
}
