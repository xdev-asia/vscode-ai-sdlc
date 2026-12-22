'use strict';
/**
 * The record of reads and the security log (docs/specs/2026-12-11-oidc-sign-in-design.md, part 8), as a module on its
 * own: it writes and reads the files, and holds no request, no session and no account. The server wires it in.
 *
 * `dir` is the folder of the record itself (the server passes `<data>/access`). One JSON Lines file per month, named
 * after the UTC month of the entry's `t`: `2026-12.jsonl`. Only `node:` modules.
 *
 * Merged entries (`merge`). A merged entry is written once, when it starts, and its `count` is then bumped IN PLACE:
 * the line is written with spaces after the JSON (JSON.parse ignores them) and the next merge rewrites the same bytes,
 * at the offset kept in memory. Nothing is appended per bump, so a run's drawer that asks every 3 seconds is still one
 * entry of about 250 bytes an hour, and `list()` needs no rule for "a later line supersedes". Before it writes, it
 * reads the slot back; if the line is not there (another process wrote, or the file was changed), it starts a new line
 * instead. What it keeps in memory is lost on a restart: the first merge after one starts a new entry.
 *
 * The caps and the pending `dropped` counts are also in memory, and so also start again after a restart.
 */
const { appendFileSync, closeSync, createReadStream, existsSync, mkdirSync, openSync, readSync, readdirSync, statSync, unlinkSync, writeSync } = require('node:fs');
const { join } = require('node:path');
const readline = require('node:readline');
const { usernamePattern } = require('./store.cjs');

const DAY = 86_400_000;
const limits = {
  /** A page of `list()`. */
  page: 500,
  /** How long the record is kept, and the periods a page may ask for. */
  keepDays: 365, periods: [7, 30, 90, 365],
  /** One merged entry: one hour for a read, one minute for a security entry (failed sign-ins of one address). */
  readWindowMs: 3_600_000, securityWindowMs: 60_000,
  /** Bytes a day: entries made without a session, and reads. */
  capNoSession: 2 * 1024 * 1024, capReads: 50 * 1024 * 1024,
  /** The title of an object, and the reasons one merged sign-in entry lists. */
  title: 80, reasons: 8, reasonChars: 32,
  /** Space after a merged line for its growing `count`, and for its `reasons`. */
  slackCount: 32, slackReasons: 320,
  /** Merge states kept in memory. */
  states: 5000
};

const monthFile = /^(\d{4})-(\d{2})\.jsonl$/;
const monthOf = ms => new Date(ms).toISOString().slice(0, 7);
const dayOf = ms => new Date(ms).toISOString().slice(0, 10);

/** A person is a non-empty string; null, '' or a number is nobody. */
const person = value => typeof value === 'string' && value !== '';

/**
 * Which cap an entry counts against; `undefined` when it is never dropped.
 * - a read: `read`.
 * - a security entry with neither `user` nor `by`: nobody was signed in (a failed sign-in with `typed`, a refused
 *   callback): `nosession`.
 * - any other security entry: a signed-in person made it (also a refused re-check, or an owner's password sign-in).
 *   It is never dropped.
 */
function bucketOf(entry) {
  if (entry.kind === 'read') return 'read';
  if (entry.kind === 'security' && !person(entry.user) && !person(entry.by)) return 'nosession';
  return undefined;
}

/** What `list()` shows `may`: `{ owner, role, w, user, projects }`. See `sees()`. */
function sees(may, e) {
  if (!may) return false;
  if (may.owner === true) return true;
  const w = may.w;
  if (typeof w !== 'string' || w === '') return false;
  const security = e.kind === 'security' && (e.w === w || (Array.isArray(e.ws) && e.ws.includes(w)));
  const read = e.kind === 'read' && e.w === w;
  switch (may.role) {
    case 'Admin': return read || security;
    case 'Lead': {
      const project = typeof e.p === 'string' && Array.isArray(may.projects) && may.projects.includes(e.p);
      // Which item's versions were erased is said to those who see its project.
      return (read && project) || (security && (project || e.what !== 'versions' || e.p === undefined));
    }
    case 'Member': return read && typeof may.user === 'string' && e.user === may.user;
    // A Viewer sees nothing. The module answers an empty page; the route refuses with 403 before it asks.
    default: return false;
  }
}

function matches(filter, e) {
  if (filter.kind && e.kind !== filter.kind) return false;
  if (filter.user && e.user !== filter.user && e.typed !== filter.user) return false;
  if (filter.project && e.p !== filter.project) return false;
  if (filter.what && e.what !== filter.what) return false;
  return true;
}

class Access {
  /**
   * @param {string} dir folder of the record
   * @param {{ now?: () => number, caps?: { nosession?: number, read?: number } }} [options]
   */
  constructor(dir, options = {}) {
    this.dir = dir;
    this.now = options.now ?? Date.now;
    this.caps = { nosession: options.caps?.nosession ?? limits.capNoSession, read: options.caps?.read ?? limits.capReads };
    this.day = dayOf(this.now());
    this.used = { nosession: 0, read: 0 };
    this.dropped = { nosession: 0, read: 0 };
    /** key -> { until, file, offset, slot, entry } */
    this.states = new Map();
  }

  file(t) { return join(this.dir, `${monthOf(t)}.jsonl`); }

  /** An entry as it is kept: a time, a title cut to 80 characters, `typed` only when it could be a user name. */
  clean(entry) {
    const e = { ...entry };
    if (!Number.isFinite(e.t)) e.t = this.now();
    if (e.object && typeof e.object === 'object') {
      e.object = { ...e.object };
      if (typeof e.object.title === 'string') e.object.title = e.object.title.slice(0, limits.title);
    }
    if ('typed' in e) {
      const typed = typeof e.typed === 'string' ? e.typed.toLowerCase() : '';
      if (usernamePattern.test(typed)) e.typed = typed; else delete e.typed;
    }
    return e;
  }

  /** The day changed: tell what the caps dropped yesterday (one `dropped` entry for each cap), and count again. */
  roll() {
    const day = dayOf(this.now());
    if (day === this.day) return;
    const before = this.day;
    const counts = this.dropped;
    this.day = day;
    this.used = { nosession: 0, read: 0 };
    this.dropped = { nosession: 0, read: 0 };
    for (const cap of ['nosession', 'read']) {
      if (counts[cap] > 0) this.append({ t: this.now(), kind: 'security', what: 'dropped', detail: { cap, count: counts[cap], day: before } });
    }
  }

  /** Whether `bytes` more fit under the cap of `bucket` today. Counts the entry as dropped when they do not. */
  admit(bucket, bytes) {
    if (bucket === undefined) return true;
    if (this.used[bucket] + bytes > this.caps[bucket]) {
      this.dropped[bucket]++;
      return false;
    }
    this.used[bucket] += bytes;
    return true;
  }

  append(entry) {
    mkdirSync(this.dir, { recursive: true });
    appendFileSync(this.file(entry.t), `${JSON.stringify(entry)}\n`);
  }

  /** Writes one entry. Returns it as kept, or `false` when a cap dropped it. */
  add(entry) {
    const e = this.clean(entry);
    this.roll();
    const line = `${JSON.stringify(e)}\n`;
    if (!this.admit(bucketOf(e), Buffer.byteLength(line))) return false;
    mkdirSync(this.dir, { recursive: true });
    appendFileSync(this.file(e.t), line);
    return e;
  }

  /**
   * A second entry with the same `key` within the window is the same entry, with `count` bumped. A read: the key is the
   * session (or the machine) and the object, the window an hour. A failed sign-in: the address, a minute; the reasons
   * seen are listed in `reasons`. Returns the entry as kept (with `count`), or `false` when a cap dropped it.
   */
  merge(key, entry, windowMs) {
    const e = this.clean(entry);
    this.roll();
    const t = e.t;
    const state = this.states.get(key);
    if (state && t >= state.entry.t && t < state.until) {
      if (this.bump(state, e)) return state.entry;
      this.states.delete(key);
    } else if (state) {
      this.states.delete(key);
    }
    const window = windowMs ?? (e.kind === 'security' ? limits.securityWindowMs : limits.readWindowMs);
    const merged = { ...e, count: 1 };
    if (typeof e.reason === 'string') merged.reasons = [e.reason.slice(0, limits.reasonChars)];
    const json = JSON.stringify(merged);
    const slot = Buffer.byteLength(json) + (merged.reasons ? limits.slackReasons : limits.slackCount);
    if (!this.admit(bucketOf(merged), slot + 1)) return false;
    mkdirSync(this.dir, { recursive: true });
    const file = this.file(t);
    const offset = existsSync(file) ? statSync(file).size : 0;
    appendFileSync(file, `${json}${' '.repeat(slot - Buffer.byteLength(json))}\n`);
    this.sweep();
    this.states.set(key, { until: t + window, file, offset, slot, entry: merged });
    return merged;
  }

  /** Rewrites the line of `state` with the count one higher. `false` when the line is not where it was left. */
  bump(state, e) {
    const { file, offset, slot, entry } = state;
    let fd;
    try {
      fd = openSync(file, 'r+');
      const buffer = Buffer.alloc(slot + 1);
      if (readSync(fd, buffer, 0, slot + 1, offset) !== slot + 1 || buffer[slot] !== 0x0a) return false;
      const there = JSON.parse(buffer.toString('utf8', 0, slot));
      if (there.t !== entry.t || there.what !== entry.what || there.kind !== entry.kind) return false;
      const next = { ...entry, count: entry.count + 1 };
      if (entry.reasons && typeof e.reason === 'string') {
        const reason = e.reason.slice(0, limits.reasonChars);
        if (!next.reasons.includes(reason) && next.reasons.length < limits.reasons) next.reasons = [...next.reasons, reason];
      }
      let json = JSON.stringify(next);
      while (Buffer.byteLength(json) > slot && next.reasons?.length > 1) { next.reasons = next.reasons.slice(0, -1); json = JSON.stringify(next); }
      if (Buffer.byteLength(json) > slot) return false;
      const out = Buffer.from(`${json.padEnd(slot - (Buffer.byteLength(json) - json.length))}\n`);
      if (out.length !== slot + 1) return false;
      writeSync(fd, out, 0, out.length, offset);
      state.entry = next;
      return true;
    } catch {
      return false;
    } finally {
      if (fd !== undefined) closeSync(fd);
    }
  }

  /** Keeps the merge states few: the ended ones go first, then the oldest. */
  sweep() {
    if (this.states.size < limits.states) return;
    const now = this.now();
    for (const [key, state] of this.states) if (state.until <= now) this.states.delete(key);
    while (this.states.size >= limits.states) this.states.delete(this.states.keys().next().value);
  }

  /**
   * One page of the record, newest first, for `may` (`sees()`).
   * @param {{ days?: number, kind?: string, user?: string, project?: string, what?: string, before?: number }} filter
   * @param {{ owner?: boolean, role?: string, w?: string, user?: string, projects?: string[] }} may
   * @returns {Promise<{ entries: object[], more: boolean, next?: string, months: number }>} `next` is the `before` of the next page; `months` is how many files were read
   */
  async list(filter = {}, may = {}) {
    const now = this.now();
    const days = limits.periods.includes(Number(filter.days)) ? Number(filter.days) : limits.periods[0];
    const since = now - Math.min(days, limits.keepDays) * DAY;
    // The cursor `before` is `<t>.<line>`: the time of the last entry of the page and its line in its month file (the
    // same time is always the same month). Entries come in the order (t, line) newest first, so the next page is
    // the ones strictly before that pair and none is lost or repeated. A plain time is also taken: strictly before it.
    const cursor = /^(\d+)(?:\.(\d+))?$/.exec(String(filter.before ?? ''));
    const beforeT = cursor ? Number(cursor[1]) : Infinity;
    const beforeLine = cursor?.[2] === undefined ? -Infinity : Number(cursor[2]);
    const want = limits.page + 1;
    const files = this.files().filter(name => name.slice(0, 7) >= monthOf(since)).reverse();
    let keep = [];
    let months = 0;
    const compact = () => { keep.sort((a, b) => b.e.t - a.e.t || b.n - a.n); keep = keep.slice(0, want); };
    for (const name of files) {
      // Every entry of an older month is older than every entry of a newer one (the month is that of `t`).
      if (keep.length >= want) break;
      months++;
      try {
        const lines = readline.createInterface({ input: createReadStream(join(this.dir, name)), crlfDelay: Infinity });
        let n = -1;
        for await (const line of lines) {
          n++;
          let e;
          try { e = JSON.parse(line); } catch { continue; }
          if (!e || typeof e !== 'object' || !Number.isFinite(e.t) || e.t < since || e.t > beforeT) continue;
          if (e.t === beforeT && n >= beforeLine) continue;
          if (!sees(may, e) || !matches(filter, e)) continue;
          keep.push({ e, n });
          if (keep.length >= want * 4) compact();
        }
      } catch {
        // A file that cannot be read is left out; the rest of the record is still shown.
      }
      compact();
    }
    const page = keep.slice(0, limits.page);
    const more = keep.length > limits.page;
    const last = page[page.length - 1];
    return { entries: page.map(item => item.e), more, ...(more ? { next: `${last.e.t}.${last.n}` } : {}), months };
  }

  /** The month files, oldest first. */
  files() {
    try { return readdirSync(this.dir).filter(name => monthFile.test(name)).sort(); } catch { return []; }
  }

  /** Deletes the month files whose last day is more than 365 days ago. Returns their names. */
  prune() {
    const cutoff = this.now() - limits.keepDays * DAY;
    const gone = [];
    for (const name of this.files()) {
      const [, year, month] = monthFile.exec(name);
      const lastMs = Date.UTC(Number(year), Number(month), 1) - 1;
      if (lastMs >= cutoff) continue;
      try { unlinkSync(join(this.dir, name)); gone.push(name); } catch { /* left for the next prune */ }
    }
    if (gone.length > 0) for (const [key, state] of this.states) if (gone.some(name => join(this.dir, name) === state.file)) this.states.delete(key);
    return gone;
  }

  /** Bytes kept in the month files. */
  size() {
    let bytes = 0;
    for (const name of this.files()) {
      try { bytes += statSync(join(this.dir, name)).size; } catch { /* gone */ }
    }
    return bytes;
  }
}

module.exports = { Access, limits, sees };
