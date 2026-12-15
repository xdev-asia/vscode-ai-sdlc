import { existsSync, readFileSync } from 'node:fs';
import { request } from 'node:http';
import { join } from 'node:path';
import { keyFile, proof, sameProof, token } from './auth';
import { daemonFile, type DaemonInfo } from './paths';

/**
 * Finding and starting the daemon, without the command line. `cli.ts` and the desktop app (`src/desktop/daemon-link.ts`) both call
 * this; the app must never import `cli.ts`, whose `require.main === module` block would run in a bundle. Nothing here has an effect
 * on import: no `require.main` check, no spawn, no file write.
 */

/** A program on the daemon's port could not prove it holds daemon.key. Check with `instanceof`, not by text. */
export class DaemonRefused extends Error {}

/** The daemon did not answer in time after it was started; `logPath` is its `daemon.log`. */
export class DaemonStartFailed extends Error {
  constructor(readonly logPath: string) {
    super(`The daemon did not start. See ${logPath}.`);
  }
}

function post(port: number, path: string, body: unknown, timeoutMs: number): Promise<{ status: number; body: Record<string, unknown> }> {
  return new Promise((resolve, reject) => {
    const data = JSON.stringify(body);
    const req = request({
      host: '127.0.0.1', port, path, method: 'POST', timeout: timeoutMs,
      headers: { Host: `127.0.0.1:${port}`, 'Content-Type': 'application/json', 'Content-Length': Buffer.byteLength(data) },
    }, response => {
      const chunks: Buffer[] = [];
      response.on('data', (chunk: Buffer) => chunks.push(chunk));
      response.on('end', () => {
        let parsed: Record<string, unknown> = {};
        try { parsed = JSON.parse(Buffer.concat(chunks).toString('utf8')); } catch { /* not JSON */ }
        resolve({ status: response.statusCode ?? 0, body: parsed });
      });
    });
    req.on('timeout', () => req.destroy(new Error('timed out')));
    req.on('error', reject);
    req.end(data);
  });
}

/** daemon.json and daemon.key of the data folder; undefined when either is missing or the port is not valid. */
export function readInfo(data: string): { info: DaemonInfo; key: Buffer } | undefined {
  const infoPath = join(data, daemonFile), keyPath = join(data, keyFile);
  if (!existsSync(infoPath) || !existsSync(keyPath)) return undefined;
  try {
    const info = JSON.parse(readFileSync(infoPath, 'utf8')) as DaemonInfo;
    if (!Number.isInteger(info.port) || info.port <= 0 || info.port > 65535) return undefined;
    return { info, key: readFileSync(keyPath) };
  } catch { return undefined; }
}

/**
 * Steps 1 to 3 of part 3.10, then `action`: the daemon proves itself first; only then does the command prove itself
 * and send the request. Throws DaemonRefused when the program on the port cannot prove it holds daemon.key.
 */
export async function provenRequest(port: number, key: Buffer, action: 'code' | 'status' | 'stop', timeoutMs = 5000): Promise<Record<string, unknown>> {
  const clientChallenge = token();
  const hello = await post(port, '/local/hello', { challenge: clientChallenge }, timeoutMs);
  const daemonChallenge = hello.body.challenge;
  if (hello.status !== 200 || typeof daemonChallenge !== 'string' || !sameProof(hello.body.proof, proof(key, 'daemon', port, clientChallenge, daemonChallenge))) {
    throw new DaemonRefused(`Something else holds port ${port}: it could not prove it is your xDev AI daemon. Nothing was opened. Stop that program, or start the daemon again.`);
  }
  const answer = await post(port, `/local/${action}`, { challenge: daemonChallenge, proof: proof(key, 'client', port, daemonChallenge, clientChallenge) }, timeoutMs);
  if (answer.status !== 200) throw new Error(`The daemon refused ${action}: ${String(answer.body.error ?? answer.status)}`);
  return answer.body;
}

export interface FoundDaemon {
  info: DaemonInfo;
  key: Buffer;
  status: Record<string, unknown>;
}

/**
 * The daemon of the data folder, proven with daemon.key, or undefined when none answers. Throws DaemonRefused when the recorded port
 * is held by a program that cannot prove itself.
 */
export async function findDaemon(data: string, timeoutMs = 5000): Promise<FoundDaemon | undefined> {
  const found = readInfo(data);
  if (!found) return undefined;
  try {
    return { ...found, status: await provenRequest(found.info.port, found.key, 'status', timeoutMs) };
  } catch (error) {
    if (error instanceof DaemonRefused) throw error;
    return undefined;
  }
}

export interface EnsureDaemonOptions {
  data: string;
  port?: number;
  /** Starts the daemon process, detached. `env` is what the caller wants it to inherit (the desktop app's PATH). */
  spawnDaemon(data: string, port: number | undefined, env?: NodeJS.ProcessEnv): void;
  env?: NodeJS.ProcessEnv;
  /** How long one request to the daemon may take (default 5 s). */
  timeoutMs?: number;
  /** How long to wait for a started daemon to answer; default the larger of `timeoutMs` and 10 s (tests lower it). */
  startWaitMs?: number;
}

export interface EnsuredDaemon {
  port: number;
  pid: number;
  key: Buffer;
  /**
   * True when this call spawned a daemon process, false when a proven daemon already answered. Also true for the loser of a race:
   * its process ended at the lock and the daemon returned is the other caller's, so `pid` need not be the process this call spawned.
   */
  started: boolean;
}

/**
 * Reuses the proven daemon of the data folder, or starts one with `spawnDaemon` and waits for it (as `xdev-ai start` does). Two
 * callers at once may both start one; the second process ends at the lock and `findDaemon` then finds the first, so neither throws.
 * Throws DaemonRefused for a program that holds the port without proof, DaemonStartFailed when nothing answers in time.
 */
export async function ensureDaemon(options: EnsureDaemonOptions): Promise<EnsuredDaemon> {
  const { data } = options;
  const timeoutMs = options.timeoutMs ?? 5000;
  let found = await findDaemon(data, timeoutMs);
  let started = false;
  if (!found) {
    options.spawnDaemon(data, options.port, options.env);
    started = true;
    const deadline = Date.now() + (options.startWaitMs ?? Math.max(timeoutMs, 10_000));
    while (!found && Date.now() < deadline) {
      await new Promise(resolve => setTimeout(resolve, 200));
      // A squatter after the spawn: when daemon.json names a port that a program without daemon.key answers on, findDaemon throws
      // DaemonRefused here and it leaves this function as it is. The spawn has already happened (`started` is never returned), and
      // the caller reports DaemonRefused, not DaemonStartFailed. What the spawned process does next is up to the daemon itself.
      found = await findDaemon(data, timeoutMs);
    }
    if (!found) throw new DaemonStartFailed(join(data, 'daemon.log'));
  }
  return { port: found.info.port, pid: found.info.pid, key: found.key, started };
}
