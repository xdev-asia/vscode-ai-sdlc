import { createHash, createHmac, randomBytes, timingSafeEqual } from 'node:crypto';
import { existsSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { restrictToUser, writePrivateFile } from './private-file';

/** Spec part 3.10: the key, the mutual proof, the one-time code, the session secret, and the limits around them. */

export const keyFile = 'daemon.key';
export const sessionsFile = 'sessions.json';

/** 32 random bytes in base64url: challenges, codes, and session secrets all have this shape. */
export function token(): string {
  return randomBytes(32).toString('base64url');
}

/** A base64url string of exactly 32 bytes, as a challenge must be. */
export function isToken(value: unknown): value is string {
  return typeof value === 'string' && /^[A-Za-z0-9_-]{43}$/.test(value) && Buffer.from(value, 'base64url').length === 32;
}

/** Reads daemon.key from the data folder, or writes a new one only this user can read. */
export function loadOrCreateKey(dataFolder: string): Buffer {
  const path = join(dataFolder, keyFile);
  if (existsSync(path)) {
    const key = readFileSync(path);
    if (key.length !== 32) throw new Error(`${path} is not a key of 32 bytes; remove it to make a new one.`);
    restrictToUser(path);
    return key;
  }
  const key = randomBytes(32);
  writePrivateFile(path, key);
  return key;
}

/**
 * `HMAC-SHA256(key, label | port | first | second)` in base64url. The daemon proves itself with label `daemon` and
 * (client challenge, daemon challenge); the client with label `client` and (daemon challenge, client challenge).
 * The pty host control channel has its own proof over raw bytes, with the roles `ptyhost` and `daemon` (pty-protocol.ts).
 */
export function proof(key: Buffer, label: string, port: number, first: string, second: string): string {
  return createHmac('sha256', key).update([label, String(port), first, second].join('|')).digest('base64url');
}

/** Compares two proofs in constant time. */
export function sameProof(a: unknown, b: string): boolean {
  if (typeof a !== 'string') return false;
  const left = Buffer.from(a), right = Buffer.from(b);
  return left.length === right.length && timingSafeEqual(left, right);
}

function sha256(text: string): string {
  return createHash('sha256').update(text).digest('hex');
}

/**
 * Daemon challenges of `/local/hello`: each good once, for `ttlMs`, and at most `max` outstanding. When `max` are open, the
 * oldest is dropped: `xdev-ai` sends its proof right after its hello, so a local process that floods hellos cannot keep it out
 * (refusing new hellos instead would let one process block `xdev-ai` for 30 seconds).
 */
export class Challenges {
  private readonly open = new Map<string, { client: string; expires: number }>();
  constructor(private readonly options: { ttlMs?: number; max?: number; now?: () => number } = {}) {}

  private now(): number { return (this.options.now ?? Date.now)(); }

  private sweep(): void {
    const now = this.now();
    for (const [key, entry] of this.open) if (entry.expires <= now) this.open.delete(key);
  }

  /** A new daemon challenge for the client's; the oldest open one is dropped when `max` are open. */
  issue(client: string): string {
    this.sweep();
    while (this.open.size >= (this.options.max ?? 64)) this.open.delete(this.open.keys().next().value as string);
    const challenge = token();
    this.open.set(challenge, { client, expires: this.now() + (this.options.ttlMs ?? 30_000) });
    return challenge;
  }

  /** The client challenge paired with a daemon challenge, removing it whether or not the caller's proof holds. */
  take(challenge: unknown): string | undefined {
    if (typeof challenge !== 'string') return undefined;
    const entry = this.open.get(challenge);
    this.open.delete(challenge);
    return entry && entry.expires > this.now() ? entry.client : undefined;
  }

  get outstanding(): number { this.sweep(); return this.open.size; }
}

/** One-time codes: 256 bits, good once, for 60 seconds. Kept as hashes. */
export class OneTimeCodes {
  private readonly open = new Map<string, number>();
  constructor(private readonly options: { ttlMs?: number; max?: number; now?: () => number } = {}) {}

  private now(): number { return (this.options.now ?? Date.now)(); }

  issue(): string {
    const now = this.now();
    for (const [key, expires] of this.open) if (expires <= now) this.open.delete(key);
    while (this.open.size >= (this.options.max ?? 16)) this.open.delete(this.open.keys().next().value as string);
    const code = token();
    this.open.set(sha256(code), now + (this.options.ttlMs ?? 60_000));
    return code;
  }

  take(code: unknown): boolean {
    if (typeof code !== 'string' || code.length > 100) return false;
    const key = sha256(code), expires = this.open.get(key);
    this.open.delete(key);
    return expires !== undefined && expires > this.now();
  }
}

/** More than `max` failed trades within `windowMs` refuse the endpoint for `blockMs`. */
export class FailureLimit {
  private failures: number[] = [];
  private until = 0;
  constructor(private readonly options: { max?: number; windowMs?: number; blockMs?: number; now?: () => number } = {}) {}

  private now(): number { return (this.options.now ?? Date.now)(); }

  blocked(): boolean {
    return this.now() < this.until;
  }

  fail(): void {
    const now = this.now();
    this.failures = this.failures.filter(at => at > now - (this.options.windowMs ?? 60_000));
    this.failures.push(now);
    if (this.failures.length >= (this.options.max ?? 10)) {
      this.until = now + (this.options.blockMs ?? 60_000);
      this.failures = [];
    }
  }
}

export interface SessionRecord {
  /** Public id of the session, used by the shell to ask the daemon to prove itself. */
  id: string;
  /** SHA-256 of the secret, hex. */
  hash: string;
  created: number;
  lastUsed: number;
}

/** Session secrets, kept as SHA-256 hashes in sessions.json so a daemon restart keeps them. */
export class Sessions {
  private records: SessionRecord[] = [];
  private saved = new Map<string, number>();
  constructor(
    private readonly file: string,
    private readonly options: { idleMs?: number; maxMs?: number; now?: () => number; log?(line: string): void } = {}) {
    this.load();
  }

  private now(): number { return (this.options.now ?? Date.now)(); }

  private load(): void {
    if (!existsSync(this.file)) return;
    try {
      const data = JSON.parse(readFileSync(this.file, 'utf8')) as { sessions?: SessionRecord[] };
      this.records = (data.sessions ?? []).filter(r => r && typeof r.id === 'string' && /^[0-9a-f]{64}$/.test(r.hash));
      restrictToUser(this.file);
    } catch (error) {
      // Every shell must sign in again; say so rather than start with no sessions in silence.
      this.options.log?.(`sessions: could not read ${sessionsFile}, starting with no sessions: ${(error as Error)?.message ?? String(error)}`);
      this.records = [];
    }
    for (const r of this.records) this.saved.set(r.id, r.lastUsed);
  }

  private live(record: SessionRecord, now: number): boolean {
    return now - record.lastUsed < (this.options.idleMs ?? 12 * 3600_000) && now - record.created < (this.options.maxMs ?? 7 * 24 * 3600_000);
  }

  /** Writes the records as they are; only `expire` drops ended sessions, so that every ended session's sockets get closed. */
  private save(): void {
    writePrivateFile(this.file, JSON.stringify({ version: 1, sessions: this.records }, null, 2));
    this.saved = new Map(this.records.map(r => [r.id, r.lastUsed]));
  }

  create(): { id: string; secret: string } {
    const now = this.now(), secret = token(), id = randomBytes(16).toString('base64url');
    this.records.push({ id, hash: sha256(secret), created: now, lastUsed: now });
    this.save();
    return { id, secret };
  }

  /** The session of a secret, marking it used; undefined when unknown or ended. */
  check(secret: unknown): SessionRecord | undefined {
    if (typeof secret !== 'string' || secret.length > 100) return undefined;
    const now = this.now(), hash = Buffer.from(sha256(secret), 'hex');
    const record = this.records.find(r => timingSafeEqual(Buffer.from(r.hash, 'hex'), hash));
    if (!record || !this.live(record, now)) return undefined;
    record.lastUsed = now;
    if (now - (this.saved.get(record.id) ?? 0) > 60_000) {
      // Saving the last use is bookkeeping: a disk that refuses it (EPERM, EBUSY, full) must not refuse a valid secret.
      try {
        this.save();
      } catch (error) {
        this.saved.set(record.id, now);
        this.options.log?.(`sessions: could not save ${sessionsFile}: ${(error as Error)?.message ?? String(error)}`);
      }
    }
    return record;
  }

  /** Removes the sessions past their idle time or their age and returns their ids, so their sockets and streams can be closed. */
  expire(): string[] {
    const now = this.now();
    const gone = this.records.filter(r => !this.live(r, now)).map(r => r.id);
    if (!gone.length) return gone;
    this.records = this.records.filter(r => this.live(r, now));
    try {
      this.save();
    } catch (error) {
      this.options.log?.(`sessions: could not save ${sessionsFile}: ${(error as Error)?.message ?? String(error)}`);
    }
    return gone;
  }

  /**
   * The daemon's answer to a shell that wants it proven before it sends its secret again: an HMAC keyed with the
   * secret's hash, which the shell can compute and a program squatting the port cannot.
   */
  prove(id: unknown, challenge: unknown, port: number): string | undefined {
    if (typeof id !== 'string' || !isToken(challenge)) return undefined;
    const record = this.records.find(r => r.id === id);
    if (!record || !this.live(record, this.now())) return undefined;
    return sessionProof(record.hash, port, id, challenge);
  }

  end(id: string): void {
    this.records = this.records.filter(r => r.id !== id);
    this.save();
  }

  endAll(): void {
    this.records = [];
    this.save();
  }

  get count(): number { const now = this.now(); return this.records.filter(r => this.live(r, now)).length; }

  /** The public ids of the sessions, for ending their terminal streams at sign-out. */
  get ids(): string[] { return this.records.map(r => r.id); }
}

/** `HMAC-SHA256(sha256(secret), "session" | port | id | challenge)`, base64url; the shell computes the same. */
export function sessionProof(hashHex: string, port: number, id: string, challenge: string): string {
  return createHmac('sha256', Buffer.from(hashHex, 'hex')).update(['session', String(port), id, challenge].join('|')).digest('base64url');
}

/** Removes a session secret from text before it is logged or sent in an error. */
export function redact(text: string): string {
  return text
    .replace(/xdev\.auth\.[A-Za-z0-9_-]*/g, 'xdev.auth.[redacted]')
    .replace(/xdev\.ticket\.[A-Za-z0-9_.-]*/g, 'xdev.ticket.[redacted]')
    .replace(/(Bearer\s+)[^\s,"']+/gi, '$1[redacted]')
    .replace(/(code=)[A-Za-z0-9_-]+/g, '$1[redacted]');
}
