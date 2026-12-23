#!/usr/bin/env node
'use strict';
/**
 * The shared operations web of xDev AI: people sign in with a user name and a password and see the runs, workflows,
 * cost and kept documents of the whole team. Each machine sends its data with a token that an admin issues here.
 * The web shows, and says yes only to what a machine with approvals turned on offers; that machine carries it out.
 * On a phone it installs as an app, and push notifications without a payload say that something waits.
 * No dependencies; Node 20 or newer.
 *
 *   node server/ops-server.cjs [--port 8787] [--host 127.0.0.1] [--data ops-data] [--cert file --key file] [--trust-proxy] [--push-subject mailto:…]
 *     [--oidc-issuer https://… --oidc-client-id id --oidc-client-secret-file file --public-url https://… [--oidc-scopes '…'] [--break-glass]]
 *   node server/ops-server.cjs reset-password <username> [--data ops-data]
 *   node server/ops-server.cjs backup <new file> [--data ops-data]
 *   node server/ops-server.cjs restore <file> [--data ops-data]
 */
const { createHash, randomBytes, scrypt, timingSafeEqual } = require('node:crypto');
const { existsSync, mkdirSync, readFileSync, renameSync, writeFileSync } = require('node:fs');
const http = require('node:http');
const https = require('node:https');
const { join, resolve } = require('node:path');
const { createBackup, restoreBackup } = require('./backup.cjs');
const { Library } = require('./library.cjs');
const { PayloadError, Store, readPayload } = require('./store.cjs');
const { readBaseline, valueCsv, valueRows } = require('./value.cjs');
const { allLimits, isHex, offerKinds, mayDecide, mayDecideOffer, refPattern, staleMs, usernamePattern } = require('./store.cjs');
const { Push, PUSH_KINDS, OWNER_KINDS, PUSH_HOSTS, limits: pushLimits, endpointOf, readSubscription, subjectOf } = require('./push.cjs');
const { Provider, OidcError, secureUrl, verifyIdToken, kidOf, pkce, safeReturn, asciiEmail, usernameFrom } = require('./oidc.cjs');
const { Access, limits: accessLimits } = require('./access.cjs');
/** A merge, a push, and a deploy need the password typed this recently; they use the git sign-in of the machine's owner. */
const strongKinds = ['merge', 'push', 'deploy'];
const freshPasswordMs = 10 * 60_000;
/** A machine with offers asks for decisions this often, in seconds; more slowly when many machines send. */
const asking = { seconds: 3, busySeconds: 5, busyMachines: 50 };

const roles = ['Admin', 'Lead', 'Member', 'Viewer'];
const tokenPattern = /^xdo_[A-Za-z0-9_-]{43}$/;
const projectPattern = /^[0-9a-f]{16}$/;
const cookieName = 'xdev_ops';
/** A session ends after this long without a request, and at the latest a week after sign-in. */
const sessionIdleMs = 12 * 3_600_000;
const sessionMaxMs = 7 * 86_400_000;
/**
 * Sign-in with the company's provider (docs/specs/2026-12-11-oidc-sign-in-design.md): a session opened there ends
 * 24 hours after sign-in at the latest; a login transaction lives 10 minutes, and at most 1,000 wait; at most 500
 * accounts wait for an Admin, and one with no sign-in for 90 days is removed; a failure of the provider opens the
 * owners' password for 15 minutes.
 */
const oidcLimits = { sessionMaxMs: 86_400_000, loginMs: 10 * 60_000, logins: 1_000, waiting: 500, waitingDays: 90, codeChars: 2048, breakGlassMs: 15 * 60_000 };
/** The reasons a refused sign-in shows on the page; the log keeps the exact one. */
const signinReasons = ['expired', 'provider', 'token', 'locked', 'setup', 'full', 'again'];
const minPassword = 10;
const bodyLimit = { form: 64 * 1024, ingest: 2 * 1024 * 1024, library: 8 * 1024 * 1024 };
/** Wrong passwords, setup codes and tokens allowed in a quarter of an hour, per user name and per address. */
const throttle = { windowMs: 15 * 60_000, user: 5, address: 30 };
/** A machine that asks to be let in waits this long for a person to allow it on the web. */
const connect = { ms: 10 * 60_000, waiting: 200, perAddress: 20, perOwner: 30, alphabet: 'ABCDEFGHJKLMNPQRSTUVWXYZ23456789' };
/** Browsers that wait for changes: how many at once, and how often a silent line keeps a connection open. */
const streaming = { all: 400, perUser: 8, beatMs: 20_000 };
const files = {
  '/': ['index.html', 'text/html; charset=utf-8'], '/app.js': ['app.js', 'text/javascript; charset=utf-8'],
  '/app.css': ['app.css', 'text/css; charset=utf-8'], '/icon.svg': ['icon.svg', 'image/svg+xml'], '/qr.js': ['qr.js', 'text/javascript; charset=utf-8'],
  // The site as an app on a phone: its manifest and icons, and the service worker with the one page it keeps.
  '/manifest.webmanifest': ['manifest.webmanifest', 'application/manifest+json'], '/sw.js': ['sw.js', 'text/javascript; charset=utf-8'],
  '/offline.html': ['offline.html', 'text/html; charset=utf-8'], '/icon-192.png': ['icon-192.png', 'image/png'], '/icon-512.png': ['icon-512.png', 'image/png'],
  '/icon-maskable-512.png': ['icon-maskable-512.png', 'image/png'], '/apple-touch-icon.png': ['apple-touch-icon.png', 'image/png']
};
const headers = {
  'Content-Security-Policy': "default-src 'none'; script-src 'self'; style-src 'self' 'unsafe-inline'; img-src 'self' data:; connect-src 'self'; manifest-src 'self'; worker-src 'self'; base-uri 'none'; form-action 'self'; frame-ancestors 'none'",
  'X-Content-Type-Options': 'nosniff', 'X-Frame-Options': 'DENY', 'Referrer-Policy': 'no-referrer'
};

class HttpError extends Error {
  constructor(status, message) {
    super(message);
    this.status = status;
  }
}

const sha256 = value => createHash('sha256').update(value).digest('hex');
const plain = (value, max) => typeof value === 'string' ? value.replace(/\s+/g, ' ').trim().slice(0, max) : '';

function send(res, status, body, extra = {}) {
  const data = Buffer.from(JSON.stringify(body));
  res.writeHead(status, { ...headers, 'Content-Type': 'application/json; charset=utf-8', 'Content-Length': data.length, 'Cache-Control': 'no-store', ...extra });
  res.end(data);
}

function readBody(req, limit) {
  return new Promise((done, fail) => {
    if (!/^application\/json\b/i.test(req.headers['content-type'] ?? '')) return fail(new HttpError(415, 'Send JSON.'));
    const chunks = [];
    let size = 0, over = false;
    req.on('data', chunk => {
      if (over) return;
      size += chunk.length;
      if (size > limit) {
        over = true;
        fail(new HttpError(413, 'The request is too large.'));
      } else chunks.push(chunk);
    });
    req.on('end', () => {
      if (over) return;
      try {
        const value = JSON.parse(Buffer.concat(chunks).toString('utf8'));
        if (!value || typeof value !== 'object' || Array.isArray(value)) throw new Error('not an object');
        done(value);
      } catch {
        fail(new HttpError(400, 'The body is not a JSON object.'));
      }
    });
    req.on('error', fail);
  });
}

function createOps({
  dataDir, now = Date.now, log = () => {}, scryptN = 32768, secureCookies = false, trustProxy = false,
  publicDir = join(__dirname, 'public'), keepEventsDays, keepAuditDays,
  // Who sends the pushes. `pushHosts` and `pushHttp` let a stand-in push service on this machine in: for tests only.
  pushSubject, pushHosts = PUSH_HOSTS, pushHttp = false,
  // Sign-in with the company's provider: { issuer, clientId, clientSecret, publicUrl, scopes, breakGlass }. Off without it.
  oidc,
  // The daily caps of the record, in bytes ({ nosession, read }): for tests only.
  accessCaps
} = {}) {
  if (!dataDir) throw new Error('Name the data folder.');
  const subject = subjectOf(pushSubject);
  let provider, publicUrl, scopes;
  if (oidc) {
    if (!oidc.publicUrl) throw new Error('--public-url is needed with --oidc-issuer.');
    publicUrl = secureUrl(oidc.publicUrl, '--public-url', { root: true });
    provider = new Provider({ issuer: oidc.issuer, clientId: oidc.clientId, clientSecret: oidc.clientSecret, now, log });
    const asked = String(oidc.scopes || 'openid email profile').split(/\s+/).filter(Boolean);
    scopes = (asked.includes('openid') ? asked : ['openid', ...asked]).join(' ');
  }
  const redirectUri = publicUrl && new URL('/auth/callback', publicUrl).href;
  /** Over an https public URL both cookies carry `__Host-`, so another site under the same domain cannot plant them. */
  const hostCookies = publicUrl?.protocol === 'https:';
  const sessionCookie = hostCookies ? `__Host-${cookieName}` : cookieName, loginCookie = hostCookies ? `__Host-${cookieName}_login` : `${cookieName}_login`;
  mkdirSync(dataDir, { recursive: true, mode: 0o700 });
  const store = new Store(dataDir, { now, keepEventsDays, keepAuditDays });
  const library = new Library(dataDir, now);
  const usersFile = join(dataDir, 'users.json');
  const saved = existsSync(usersFile) ? JSON.parse(readFileSync(usersFile, 'utf8')) : {};
  const users = new Map((saved.users ?? []).map(user => [user.username, user]));
  const machines = new Map((saved.machines ?? []).map(machine => [machine.id, machine]));
  const byToken = new Map([...machines.values()].map(machine => [machine.hash, machine]));
  /** Identities that may not sign in, kept after their account is gone; changed by owners only. */
  let locks = Array.isArray(saved.locks) ? saved.locks.filter(lock => lock && typeof lock.iss === 'string' && typeof lock.sub === 'string') : [];
  /** User names of deleted accounts: a new account gets one only on purpose (`reuse: true`). */
  const retired = new Set(Array.isArray(saved.retired) ? saved.retired.filter(name => typeof name === 'string') : []);
  const identityKey = (iss, sub) => `${iss}\n${sub}`;
  /** Accounts by the provider's `iss` and `sub`: one identity belongs to one account. */
  const byIdentity = new Map();
  const indexIdentities = () => {
    byIdentity.clear();
    for (const user of users.values()) if (user.oidc?.iss && user.oidc?.sub) byIdentity.set(identityKey(user.oidc.iss, user.oidc.sub), user);
  };
  indexIdentities();
  const lockOf = (iss, sub) => locks.find(lock => lock.iss === iss && lock.sub === sub);
  const lockId = lock => sha256(identityKey(lock.iss, lock.sub)).slice(0, 16);
  /**
   * Workspaces: each is one team with its own admins, members, machines, projects, and a library that all of its
   * projects share. A person's role is per workspace. The owners of the server are Admin in every workspace.
   */
  const spaces = new Map((saved.workspaces ?? []).map(space => [space.id, space]));
  function newSpace(name) {
    const space = { id: randomBytes(4).toString('hex'), name, created: now() };
    spaces.set(space.id, space);
    return space;
  }
  /** The workspace that holds what was kept before workspaces, and where an account made without one goes. */
  const firstSpace = () => spaces.values().next().value ?? newSpace('Workspace');
  /**
   * The library a workspace shares with all of its projects is kept like a project's, under this id. It is not the
   * shape of a project's id, so no machine can name it as a project and write to it: it changes on the web only.
   */
  const shelfOf = w => `w-${w}`;
  // Data from before workspaces: one workspace holds all of it, and the admins of then own the server.
  for (const user of users.values()) {
    if (user.spaces) continue;
    user.spaces = { [firstSpace().id]: { role: user.role, projects: user.projects } };
    user.owner = user.role === 'Admin';
    delete user.role;
    delete user.projects;
  }
  for (const machine of machines.values()) machine.w ??= firstSpace().id;
  if ([...store.projects.values(), ...store.accounts.values(), ...store.audit].some(item => !item.w)) {
    for (const item of [...store.projects.values(), ...store.accounts.values(), ...store.audit]) item.w ??= firstSpace().id;
    store.save();
  }
  // The workspace this made has to be the same one after a restart.
  if (spaces.size && !saved.workspaces) saveUsers();
  // The first start of this version: the names of the stored data that no account has are retired.
  if (!Array.isArray(saved.retired)) {
    for (const name of storedNames()) if (!users.has(name)) retired.add(name);
    if (existsSync(usersFile) || retired.size) saveUsers();
  }
  /** Sessions by the hash of their cookie, so a copy of this map does not sign anyone in. */
  const sessions = new Map();
  const failures = new Map();
  /** Login transactions with the provider, by the hash of their cookie, oldest first. In memory: a restart ends them. */
  const logins = new Map();
  /**
   * An account waits for an Admin when it is in no workspace and is not an owner's: a first sign-in with the provider
   * makes one. It is saved with `spaces: {}`.
   */
  const waiting = user => !user.owner && !Object.keys(user.spaces ?? {}).some(id => spaces.has(id));
  /** Accounts that do not wait: the first-admin setup is open while there is none. */
  const settled = () => [...users.values()].filter(user => !waiting(user)).length;
  /** Typed with the first admin account, so the first visitor of a new server cannot take it over. */
  let setupCode = settled() ? undefined : randomBytes(6).toString('hex').replace(/(.{4})(?=.)/g, '$1-');
  const dummySalt = randomBytes(16).toString('hex');
  /** Machines that ask to be let in, by their code. In memory only: a restart ends the requests that wait. */
  const requests = new Map();
  /** Browsers that are told when something they may see changed. */
  const streams = new Set();
  /** Push notifications. A person's phones are kept with the person (`user.push.subs`), with the kinds that notify them. */
  const push = new Push(dataDir, {
    now, log, subject, hosts: pushHosts, insecure: pushHttp,
    subscriptionsOf: username => {
      const user = users.get(username);
      return user && !user.disabled ? user.push?.subs ?? [] : [];
    },
    gone: (username, endpoint) => {
      const user = users.get(username);
      if (!user?.push?.subs) return;
      user.push.subs = user.push.subs.filter(item => item.endpoint !== endpoint);
      saveUsers();
    }
  });
  const kindsOf = user => user.push?.kinds ?? PUSH_KINDS;
  /**
   * The record of reads and the security log (part 8), one JSON Lines file a month in `<data>/access`. It works with
   * OIDC off too. A write that fails is logged and does not fail the request: the person still gets what they asked for.
   */
  const access = new Access(join(dataDir, 'access'), { now, caps: accessCaps });
  /** The workspaces a person is in now; none for an owner or a waiting person. */
  const wsOf = user => {
    if (!user || user.owner) return undefined;
    const ids = Object.keys(user.spaces ?? {}).filter(id => spaces.has(id));
    return ids.length ? ids : undefined;
  };
  const clean = entry => Object.fromEntries(Object.entries(entry).filter(([, item]) => item !== undefined));
  function record(entry) {
    try {
      return access.add(clean({ t: now(), ...entry }));
    } catch (error) {
      log(`access: ${error?.message ?? error}`);
      return false;
    }
  }
  function recordMerged(key, entry, windowMs) {
    try {
      return access.merge(key, clean({ t: now(), ...entry }), windowMs);
    } catch (error) {
      log(`access: ${error?.message ?? error}`);
      return false;
    }
  }
  /**
   * A security entry about `user` (an account, or a user name), made by `by` when that is someone else. `ws` is where
   * `user` is at this moment. `req` gives the address.
   */
  function security(what, { req, user, by, ...rest } = {}) {
    const account = typeof user === 'string' ? users.get(user) : user, name = typeof user === 'string' ? user : user?.username;
    const maker = typeof by === 'string' ? by : by?.username;
    return record({ kind: 'security', what, user: name, ...(maker && maker !== name ? { by: maker } : {}), ws: wsOf(account), ...rest, from: req ? address(req) : undefined });
  }
  /** A read of the web: one entry per session and object an hour, merged with a `count`. */
  function recordRead(req, user, what, objectKey, { p, object } = {}) {
    return recordMerged(`r:${cookie(req) ?? '-'}:${what}:${objectKey}`, { kind: 'read', what, user: user.username, via: 'web', w: user.w, p, object, from: address(req) });
  }
  /** A read by a machine: one entry per machine and object an hour. */
  function recordMachineRead(req, machine, what, objectKey, { p, object } = {}) {
    return recordMerged(`m:${machine.id}:${what}:${objectKey}`, { kind: 'read', what, user: machine.owner, via: 'machine', machine: machine.id, w: machine.w, p, object, from: address(req) });
  }
  /** The owners of the server who may be told: every owner whose account is not locked. */
  const ownerNames = () => [...users.values()].filter(user => user.owner && !user.disabled).map(user => user.username);

  function saveUsers() {
    writeFileSync(`${usersFile}.tmp`, JSON.stringify({ users: [...users.values()], machines: [...machines.values()], workspaces: [...spaces.values()], locks, retired: [...retired] }, null, 1), { mode: 0o600 });
    renameSync(`${usersFile}.tmp`, usersFile);
  }
  /** The user names the stored data holds, and the owners of machines: a new account is never given one of them by accident. */
  function storedNames() {
    const names = store.names();
    for (const machine of machines.values()) if (typeof machine.owner === 'string') names.add(machine.owner);
    return names;
  }
  /** Whether a user name may not go to a new account: an account has it, it is retired, or the stored data holds it. */
  function nameTaken(name, names = storedNames()) {
    return users.has(name) || retired.has(name) || names.has(name);
  }
  /** Removes an account and keeps its name as retired. */
  function removeAccount(user) {
    users.delete(user.username);
    retired.add(user.username);
    endSessions(user.username);
    if (user.oidc) indexIdentities();
  }

  const derive = (password, salt) => new Promise((done, fail) =>
    scrypt(password.normalize('NFKC'), salt, 64, { N: scryptN, r: 8, p: 1, maxmem: 256 * scryptN * 8 }, (error, key) => error ? fail(error) : done(key)));
  async function setPassword(user, password) {
    user.salt = randomBytes(16).toString('hex');
    user.hash = (await derive(password, user.salt)).toString('hex');
  }
  /** Takes as long for a user name that does not exist as for one that does. */
  async function passwordFits(user, password) {
    const key = await derive(password, user?.salt ?? dummySalt);
    const kept = user?.hash ? Buffer.from(user.hash, 'hex') : Buffer.alloc(64);
    return kept.length === key.length && timingSafeEqual(kept, key) && Boolean(user?.hash);
  }
  function password(value) {
    if (typeof value !== 'string' || value.length < minPassword || value.length > 200) throw new HttpError(400, `Mật khẩu cần từ ${minPassword} ký tự.`);
    return value;
  }

  function blocked(key) {
    const item = failures.get(key);
    if (!item) return false;
    if (now() - item.first > throttle.windowMs) return failures.delete(key) && false;
    return item.count >= item.max;
  }
  function failed(key, max) {
    const item = failures.get(key);
    if (item && now() - item.first <= throttle.windowMs) item.count++;
    else failures.set(key, { first: now(), count: 1, max });
    if (failures.size > 10_000) for (const old of [...failures.keys()].slice(0, 5_000)) failures.delete(old);
  }
  const address = req => (trustProxy && String(req.headers['x-forwarded-for'] ?? '').split(',')[0].trim()) || req.socket.remoteAddress || 'unknown';

  /** A session opened with the provider ends 24 hours after sign-in at the latest; one opened with a password after a week. */
  const maxOf = session => session.via === 'oidc' ? oidcLimits.sessionMaxMs : sessionMaxMs;
  const ended = session => now() - session.seen > sessionIdleMs || now() - session.created > maxOf(session);
  const secureRequest = req => hostCookies || secureCookies || Boolean(req.socket.encrypted) || (trustProxy && req.headers['x-forwarded-proto'] === 'https');
  /** Adds a cookie to the answer: the callback sets two (the session, and the cleared transaction). */
  function addCookie(res, value) {
    const held = res.getHeader('Set-Cookie');
    res.setHeader('Set-Cookie', held === undefined ? [value] : [...[].concat(held), value]);
  }
  /**
   * Opens a session. `via` is `password` or `oidc`; `authAt` is the provider's time of the sign-in (the earlier of
   * `auth_time` and `iat`), for the re-check before a merge, a push or a deploy.
   */
  function openSession(res, req, user, { via = 'password', authAt = 0 } = {}) {
    const token = randomBytes(32).toString('base64url');
    for (const [key, session] of sessions) if (ended(session)) sessions.delete(key);
    const session = { username: user.username, created: now(), seen: now(), via, ...(via === 'oidc' ? { authAt } : {}) };
    sessions.set(sha256(token), session);
    addCookie(res, `${sessionCookie}=${token}; Path=/; HttpOnly; SameSite=Strict; Max-Age=${maxOf(session) / 1000}${secureRequest(req) ? '; Secure' : ''}`);
    return session;
  }
  /** The hash of a cookie's value. Over an https public URL only the `__Host-` names are read: a plain `xdev_ops` is ignored. */
  function cookie(req, wanted = sessionCookie) {
    for (const part of String(req.headers.cookie ?? '').split(';')) {
      const [name, value] = part.trim().split('=');
      if (name === wanted && value) return sha256(value);
    }
    return undefined;
  }
  function sessionOf(req) {
    const key = cookie(req), session = key && sessions.get(key);
    if (!session) return undefined;
    const user = users.get(session.username);
    if (!user || user.disabled || ended(session)) return sessions.delete(key) && undefined;
    session.seen = now();
    return user;
  }
  function endSessions(username) {
    for (const [key, session] of sessions) if (session.username === username) sessions.delete(key);
  }

  /** A change comes from this site's own page: a header a form of another site cannot send, and the same origin. */
  function ownPage(req) {
    if (req.headers['x-requested-with'] !== 'xdev-ops') throw new HttpError(403, 'Yêu cầu không đến từ trang điều hành.');
    const origin = req.headers.origin;
    if (!origin) return;
    let host;
    try { host = new URL(origin).host; } catch { host = undefined; }
    const expected = (trustProxy && req.headers['x-forwarded-host']) || req.headers.host;
    if (host !== expected) throw new HttpError(403, 'Yêu cầu không đến từ trang điều hành.');
  }

  const roleIn = (user, w) => user.owner ? 'Admin' : user.spaces?.[w]?.role;
  /** The workspaces a person may open, with the role in each. */
  const spacesOf = user => [...spaces.values()].filter(space => roleIn(user, space.id)).map(space => ({ id: space.id, name: space.name, role: roleIn(user, space.id) }));
  /** A person as one workspace sees them: the role and the projects there. Without a workspace named, the first one. */
  function actorIn(user, wanted) {
    const mine = spacesOf(user), space = mine.find(item => item.id === wanted) ?? mine[0];
    if (!space) throw new HttpError(403, 'Tài khoản này chưa thuộc workspace nào. Nhờ Admin của một workspace thêm bạn vào.');
    return {
      username: user.username, name: user.name, owner: user.owner === true, role: space.role, w: space.id, space: space.name,
      projects: space.role === 'Admin' ? 'all' : user.spaces?.[space.id]?.projects ?? 'all'
    };
  }
  /**
   * Who signed in, and the workspaces to choose from. `role` is the role in the first of them. With OIDC on it also
   * says how the session was opened, the account's email, and whether the account waits for an Admin.
   */
  const identity = (user, session) => ({
    user: {
      username: user.username, name: user.name, role: spacesOf(user)[0]?.role ?? 'Viewer', owner: user.owner === true,
      ...(provider ? { via: session?.via ?? 'password', email: user.email ?? user.oidc?.email, linked: Boolean(user.oidc), password: Boolean(user.hash), idp: new URL(provider.issuer).host, ...(waiting(user) ? { waiting: true } : {}) } : {})
    },
    workspaces: spacesOf(user),
    ...(provider && waiting(user) ? { waiting: true } : {})
  });
  const view = (user, w) => ({
    username: user.username, name: user.name, role: roleIn(user, w), projects: user.owner ? 'all' : user.spaces[w].projects, owner: user.owner === true,
    elsewhere: Object.keys(user.spaces).some(id => id !== w && spaces.has(id)), disabled: user.disabled === true, created: user.created, lastLogin: user.lastLogin,
    ...(user.email ? { email: user.email } : {}),
    ...(user.oidc ? { linked: { how: user.oidc.how, at: user.oidc.linked, email: user.oidc.email, verified: user.oidc.verified === true, locked: Boolean(lockOf(user.oidc.iss, user.oidc.sub)) } } : {}),
    ...(provider ? { password: Boolean(user.hash) } : {})
  });
  /** The names a workspace shows: its members, the owners of its machines, and those machines. */
  const directory = w => {
    const own = [...machines.values()].filter(machine => machine.w === w);
    return {
      users: [...users.values()].filter(user => user.spaces?.[w] || own.some(machine => machine.owner === user.username)).map(({ username, name }) => ({ username, name })),
      machines: own.map(({ id, label, owner }) => ({ id, label, owner }))
    };
  };
  const owners = except => [...users.values()].filter(user => user.owner && !user.disabled && user.username !== except).length;

  /** A person's role and projects in one workspace. */
  function memberFields(input, current) {
    const role = input.role === undefined ? current?.role : input.role;
    if (!roles.includes(role)) throw new HttpError(400, 'Chọn một vai trò.');
    let projects = input.projects === undefined ? current?.projects ?? (role === 'Member' ? [] : 'all') : input.projects;
    if (role === 'Admin') projects = 'all';
    if (projects !== 'all' && !(Array.isArray(projects) && projects.length <= 200 && projects.every(id => typeof id === 'string' && projectPattern.test(id)))) {
      throw new HttpError(400, 'Danh sách dự án không hợp lệ.');
    }
    return { role, projects };
  }

  /**
   * An email an Admin types: ASCII, lower case, at most 254 characters, and no other account's, nor the verified email
   * the provider gave another account. Undefined for an empty value.
   */
  function emailFor(value, self) {
    if (value === undefined || value === null || value === '') return undefined;
    const email = asciiEmail(typeof value === 'string' ? value.trim() : value);
    if (!email) throw new HttpError(400, 'Email chỉ gồm chữ không dấu (ASCII), có @, tối đa 254 ký tự.');
    const other = [...users.values()].find(user => user !== self && (user.email === email || (user.oidc?.verified === true && asciiEmail(user.oidc.email) === email)));
    if (other) throw new HttpError(409, `Email này đã thuộc tài khoản ${other.username}.`);
    return email;
  }

  /**
   * Makes an account in one workspace. Without a workspace named (the first admin, the command line), the account
   * goes to the first workspace, and an Admin made that way owns the server. Without a user name it is made from the
   * email. A retired name is given only with `reuse: true`. With OIDC on only an owner's account has a password.
   */
  async function createUser({ username, name, role, password: typed, projects, w, owner, email: typedEmail, reuse }) {
    const email = emailFor(typedEmail);
    let id = plain(username, 40).toLowerCase();
    if (!id && email) id = usernameFrom({ email }, name => nameTaken(name));
    const shown = plain(name, 60);
    if (!usernamePattern.test(id)) throw new HttpError(400, 'Tên đăng nhập gồm 2 đến 32 chữ thường, số, dấu chấm, gạch nối hoặc gạch dưới.');
    if (users.has(id)) throw new HttpError(409, 'Tên đăng nhập này đã có.');
    if (retired.has(id) && reuse !== true) throw new HttpError(409, 'Tên đăng nhập này của một tài khoản đã xoá. Dùng lại thì tài khoản mới thấy những gì tài khoản cũ thấy; xác nhận để dùng lại.');
    if (!shown) throw new HttpError(400, 'Nhập tên hiển thị.');
    const member = memberFields({ role, projects });
    const user = {
      username: id, name: shown, created: now(), spaces: { [(spaces.get(w) ?? firstSpace()).id]: member }, owner: owner ?? (w === undefined && member.role === 'Admin'),
      ...(email ? { email } : {})
    };
    // With the provider on, an account that is not an owner's signs in there only: it gets no password.
    if (provider && !user.owner) {
      if (typed !== undefined && typed !== null && typed !== '') throw new HttpError(400, 'Khi đăng nhập bằng tài khoản công ty, chỉ chủ máy chủ có mật khẩu.');
    } else await setPassword(user, password(typed));
    users.set(id, user);
    retired.delete(id);
    saveUsers();
    return user;
  }

  async function resetPassword(username) {
    const user = users.get(username);
    if (!user) throw new Error(`No user is named ${username}.`);
    if (provider && !user.owner) throw new Error(`${username} is not an owner: with OIDC on only the owners of the server have a password.`);
    const fresh = randomBytes(12).toString('base64url');
    await setPassword(user, fresh);
    user.disabled = false;
    endSessions(username);
    saveUsers();
    security('password', { user, by: 'reset-password', detail: { how: 'command' } });
    return fresh;
  }

  /** The machine a request's token belongs to, and its user. */
  function machineOf(req) {
    const from = `i:${address(req)}`;
    if (blocked(from)) throw new HttpError(429, 'Too many requests with a token that is not accepted. Try again later.');
    const header = String(req.headers.authorization ?? '');
    const token = header.startsWith('Bearer ') ? header.slice(7).trim() : '';
    const machine = tokenPattern.test(token) ? byToken.get(sha256(token)) : undefined;
    const owner = machine && users.get(machine.owner);
    if (!machine || !owner || owner.disabled) {
      failed(from, throttle.address);
      throw new HttpError(401, 'This token is not accepted. Ask an admin of the operations web for a new one.');
    }
    return { machine, owner };
  }

  /** Gives a machine a token. The token is returned once: only its hash is kept. */
  function issueMachine(label, owner, w) {
    const token = `xdo_${randomBytes(32).toString('base64url')}`;
    const machine = { id: randomBytes(6).toString('hex'), label, owner: owner.username, w, hash: sha256(token), created: now() };
    machines.set(machine.id, machine);
    byToken.set(machine.hash, machine);
    saveUsers();
    return { token, machine };
  }

  /** Withdraws a machine's token. What it sent stays; the knowledge list no longer names it as a clone of the team. */
  function dropMachine(machine, { req, by } = {}) {
    if (by) security('machine', { req, user: machine.owner, by, w: machine.w, detail: { action: 'revoked', machine: machine.id, label: machine.label } });
    machines.delete(machine.id);
    byToken.delete(machine.hash);
    store.forgetMachine(machine.id);
    push.forgetMachine(machine.id);
    if (library.forgetMachine(machine.id)) announce(undefined, 'library', machine.w);
  }

  /**
   * Who is told that an item of `kind` started to wait on the machine of `owner` in project `p` of workspace `w`: the
   * owner, and the Leads and Admins of the workspace; of a merge, a push, or a deploy the owner only. Each of them may
   * see the project, is not a Viewer, has a phone that takes notifications, and keeps that kind on.
   */
  function audience(w, p, owner, kind) {
    return [...users.values()].filter(user => {
      if (user.disabled || !user.push?.subs?.length || !kindsOf(user).includes(kind)) return false;
      const role = roleIn(user, w);
      if (!role || role === 'Viewer') return false;
      if (user.username !== owner && (OWNER_KINDS.includes(kind) || (role !== 'Admin' && role !== 'Lead'))) return false;
      return store.scope(actorIn(user, w)).project(p);
    }).map(user => user.username);
  }

  /** A phone of the person signed in: the server's key, subscribing and unsubscribing, the kinds that notify, and what waits. */
  async function pushRoute(req, res, route, account) {
    if (waiting(account)) throw new HttpError(403, 'Tài khoản này đang chờ Admin thêm vào một workspace.');
    if (route === 'GET /api/push/key') return send(res, 200, { key: push.publicKey, kinds: kindsOf(account), devices: account.push?.subs?.length ?? 0 });
    if (route === 'GET /api/push/pending') {
      // Only what the person may still see, in a workspace where they still are more than a Viewer.
      const may = event => {
        const role = roleIn(account, event.w);
        return Boolean(role) && role !== 'Viewer' && store.scope(actorIn(account, event.w)).project(event.p);
      };
      // A security event (an owner's password used, break-glass) is for the owners of the server, tied to no project.
      return send(res, 200, { events: push.pending(account.username, may, account.owner === true) });
    }
    if (route === 'POST /api/push/subscribe') {
      const subscription = readSubscription(await readBody(req, bodyLimit.form), pushHosts, pushHttp);
      if (!subscription) throw new HttpError(400, 'Địa chỉ nhận thông báo không hợp lệ: chỉ nhận địa chỉ https của dịch vụ đẩy của Google, Mozilla, Apple hoặc Microsoft.');
      // A phone belongs to the person signed in on it: whoever had it before no longer gets its pushes.
      for (const other of users.values()) {
        if (other !== account && other.push?.subs?.some(item => item.endpoint === subscription.endpoint)) other.push.subs = other.push.subs.filter(item => item.endpoint !== subscription.endpoint);
      }
      const mine = (account.push ??= {}), rest = (mine.subs ?? []).filter(item => item.endpoint !== subscription.endpoint);
      if (rest.length >= pushLimits.subscriptions) throw new HttpError(400, `Đã có ${pushLimits.subscriptions} máy nhận thông báo của bạn. Tắt thông báo trên một máy cũ trước.`);
      mine.subs = [...rest, { ...subscription, at: now() }];
      saveUsers();
      return send(res, 200, { ok: true, devices: mine.subs.length });
    }
    if (route === 'DELETE /api/push/subscribe') {
      const input = await readBody(req, bodyLimit.form), endpoint = endpointOf(input.endpoint, pushHosts, pushHttp);
      if (!endpoint) throw new HttpError(400, 'Yêu cầu không nêu máy nào.');
      if (account.push?.subs?.some(item => item.endpoint === endpoint)) {
        account.push.subs = account.push.subs.filter(item => item.endpoint !== endpoint);
        saveUsers();
      }
      return send(res, 200, { ok: true, devices: account.push?.subs?.length ?? 0 });
    }
    if (route === 'POST /api/push/kinds') {
      const input = await readBody(req, bodyLimit.form);
      if (!Array.isArray(input.kinds) || input.kinds.length > PUSH_KINDS.length || !input.kinds.every(kind => PUSH_KINDS.includes(kind))) throw new HttpError(400, 'Danh sách loại thông báo không hợp lệ.');
      (account.push ??= {}).kinds = PUSH_KINDS.filter(kind => input.kinds.includes(kind));
      saveUsers();
      return send(res, 200, { ok: true, kinds: account.push.kinds });
    }
    throw new HttpError(404, 'Not found.');
  }

  /**
   * Tells the browsers that wait that a project changed, or with no project, the library its workspace shares.
   * A browser hears only of what its user may see in the workspace it has open.
   */
  function announce(project, kind, w) {
    for (const stream of streams) {
      const user = users.get(stream.username), role = user && !user.disabled && sessions.has(stream.session) ? roleIn(user, stream.w) : undefined;
      if (!role) {
        streams.delete(stream);
        stream.res.end();
      } else if (project ? store.scope(actorIn(user, stream.w)).project(project) : stream.w === w) stream.res.write(`data: ${JSON.stringify({ kind, project })}\n\n`);
    }
  }

  /** What the machines of a project receive: the project's library, and what its workspace shares with every project. */
  function shelves(project, w) {
    const own = library.index(project), shared = library.index(shelfOf(w));
    const fill = (mine, theirs, key) => [...mine, ...theirs.filter(item => !mine.some(other => key(other) === key(item)))];
    return {
      rev: own.rev + shared.rev, ...(library.restored ? { restored: library.restored } : {}), skills: fill(own.skills, shared.skills, item => item.name.toLowerCase()), memory: fill(own.memory, shared.memory, item => item.id),
      artifacts: fill(own.artifacts, shared.artifacts, item => item.name.toLowerCase())
    };
  }

  /** A project belongs to the workspace whose machine sent it first. */
  function ownProject(id, machine) {
    const known = store.projects.get(id);
    if (known && known.w !== machine.w) throw new HttpError(409, 'This project is already sent to another workspace of this operations web. A project belongs to one workspace.');
  }

  /** Keeps a browser's request open and writes a line to it on every change (server-sent events). */
  function events(req, res, user) {
    if (streams.size >= streaming.all || [...streams].filter(stream => stream.username === user.username).length >= streaming.perUser) {
      throw new HttpError(429, 'Quá nhiều trang đang mở. Trang này tự hỏi lại máy chủ theo chu kỳ.');
    }
    res.writeHead(200, { ...headers, 'Content-Type': 'text/event-stream; charset=utf-8', 'Cache-Control': 'no-store', 'X-Accel-Buffering': 'no' });
    res.write('retry: 3000\n\n: connected\n\n');
    const stream = { res, username: user.username, session: cookie(req), w: user.w };
    streams.add(stream);
    req.on('close', () => streams.delete(stream));
  }

  function waitingRequest(code) {
    for (const [key, request] of requests) if (now() - request.created > connect.ms) requests.delete(key);
    return requests.get(plain(code, 20).toUpperCase());
  }

  /**
   * A machine asks to be let in without a token typed by hand: it gets a code to show and a secret to ask with.
   * A person who is signed in to the web allows the request by its code, and the machine then receives its token once.
   */
  async function connectMachine(req, res, path) {
    if (req.method !== 'POST') throw new HttpError(405, 'Send the request with POST.');
    const input = await readBody(req, bodyLimit.form);
    if (path === '/api/connect') {
      const from = `c:${address(req)}`;
      waitingRequest('');
      if (blocked(from) || requests.size >= connect.waiting) throw new HttpError(429, 'Too many machines are waiting to be let in. Try again in a few minutes.');
      failed(from, connect.perAddress);
      let code;
      do {
        code = [...randomBytes(8)].map(byte => connect.alphabet[byte & 31]).join('').replace(/^(.{4})/, '$1-');
      } while (requests.has(code));
      const secret = randomBytes(32).toString('base64url');
      requests.set(code, { code, hash: sha256(secret), label: plain(input.label, 40) || 'VS Code', created: now(), state: 'waiting' });
      return send(res, 200, { ok: true, service: 'xdev-ops', code, secret, expiresIn: connect.ms / 1000 });
    }
    waitingRequest('');
    const hash = sha256(typeof input.secret === 'string' ? input.secret.slice(0, 100) : '');
    const request = [...requests.values()].find(item => item.hash === hash);
    if (!request) throw new HttpError(404, 'This request to connect ended. Start again in VS Code.');
    if (request.state === 'waiting') return send(res, 200, { state: 'waiting' });
    // The answer is given once: the token is not kept after the machine has it.
    requests.delete(request.code);
    return send(res, 200, request.state === 'allowed' ? { state: 'allowed', token: request.token, user: request.user, machine: request.label } : { state: 'refused' });
  }

  /** The signed-in person looks at a machine's request by the code VS Code shows, and allows or refuses it. */
  async function answerMachine(req, res, url, user, account) {
    // Looking at a request needs a workspace where the person may send; allowing it needs that role in the workspace chosen.
    if (req.method === 'GET' ? spacesOf(account).every(space => space.role === 'Viewer') : user.role === 'Viewer') {
      throw new HttpError(403, 'Vai trò Viewer chỉ xem, không kết nối máy. Nhờ Admin đổi vai trò.');
    }
    const byUser = `k:${user.username}`;
    if (blocked(byUser)) throw new HttpError(429, 'Nhập sai mã quá nhiều lần. Thử lại sau ít phút.');
    const input = req.method === 'POST' ? await readBody(req, bodyLimit.form) : { code: url.searchParams.get('code') };
    const request = waitingRequest(input.code);
    if (!request || request.state !== 'waiting') {
      failed(byUser, throttle.address);
      throw new HttpError(404, 'Không có yêu cầu kết nối nào với mã này, hoặc mã đã hết hạn. Chạy lại “Connect Operations Web” trong VS Code.');
    }
    if (req.method === 'GET') return send(res, 200, { code: request.code, label: request.label, created: request.created });
    if (input.allow !== true) {
      request.state = 'refused';
      return send(res, 200, { ok: true });
    }
    if ([...machines.values()].filter(machine => machine.owner === user.username).length >= connect.perOwner) {
      throw new HttpError(400, `Bạn đã có ${connect.perOwner} máy. Nhờ Admin thu hồi máy không còn dùng.`);
    }
    const { token, machine } = issueMachine(request.label, user, user.w);
    Object.assign(request, { state: 'allowed', token, user: user.name });
    log(`machine ${machine.label} (${machine.id}) connected by ${user.username} to workspace ${user.w}`);
    security('machine', { req, user: account, w: user.w, detail: { action: 'allowed', machine: machine.id, label: machine.label } });
    return send(res, 200, { ok: true, machine: { id: machine.id, label: machine.label }, workspace: user.space });
  }

  async function ingest(req, res) {
    const { machine, owner } = machineOf(req);
    if (req.method === 'GET') return send(res, 200, { ok: true, service: 'xdev-ops', user: owner.name, machine: machine.label, workspace: spaces.get(machine.w)?.name });
    if (req.method !== 'POST') throw new HttpError(405, 'Send the data with POST.');
    const payload = readPayload(await readBody(req, bodyLimit.ingest), now());
    ownProject(payload.project.id, machine);
    const kept = store.ingest({ id: machine.id, owner: machine.owner, w: machine.w }, payload);
    // What started to wait is told to the people who decide it, but not to whoever's yes on the web this picture answers.
    const actors = new Set(payload.decided.map(item => store.decisions.find(decision => decision.id === item.id && decision.machine === machine.id)?.by).filter(Boolean));
    try {
      const others = [...machines.values()].filter(other => other.id !== machine.id && other.owner === machine.owner && other.w === machine.w).map(other => other.id);
      push.picture({ machine: machine.id, others, w: machine.w, p: payload.project.id, m: machine.owner, project: payload.project.name, payload, actors },
        kind => audience(machine.w, payload.project.id, machine.owner, kind));
    } catch (error) {
      log(`push: ${error?.stack ?? error}`);
    }
    announce(payload.project.id, 'state');
    return send(res, 200, { ok: true, ...kept });
  }

  /** A machine sends the list of documents of the workspace's knowledge repository, as its clone has it. */
  async function machineKnowledge(req, res) {
    const { machine, owner } = machineOf(req);
    if (req.method !== 'POST') throw new HttpError(400, 'Send the list of documents with POST.');
    const input = await readBody(req, bodyLimit.library), project = input.project;
    if (input.v !== 1) throw new HttpError(400, 'This server reads a knowledge list of version 1. Update xDev AI or the server.');
    if (!project || typeof project !== 'object' || typeof project.id !== 'string' || !projectPattern.test(project.id)) throw new HttpError(400, 'The request names no project.');
    ownProject(project.id, machine);
    const result = library.setKnowledge(shelfOf(machine.w), { id: machine.id, label: machine.label }, owner.name, input.knowledge);
    if (!result) throw new HttpError(400, 'The list of documents is not usable: it names no commit.');
    if (result.changed) announce(undefined, 'library', machine.w);
    return send(res, 200, { ok: true, kept: result.kept, head: result.head });
  }

  /** The library as machines use it: read a project's shelf, read one document, or send changes. */
  async function machineLibrary(req, res, url) {
    const { machine, owner } = machineOf(req);
    if (req.method === 'POST' && url.pathname === '/api/machine/library') {
      const input = await readBody(req, bodyLimit.library), project = input.project;
      if (input.v !== 1) throw new HttpError(400, 'This server reads library changes of version 1. Update xDev AI or the server.');
      if (!project || typeof project !== 'object' || typeof project.id !== 'string' || !projectPattern.test(project.id)) throw new HttpError(400, 'The request names no project.');
      ownProject(project.id, machine);
      store.touchProject(project.id, plain(project.name, 80) || project.id, owner.username, machine.w);
      const { applied, skipped, kept, stayed, overtaken, earlier } = library.apply(project.id, owner.name, input);
      announce(project.id, 'library');
      // The answer holds the shelves: a read as the GET is.
      recordMachineRead(req, machine, 'library', project.id, { p: project.id, object: { project: project.id } });
      return send(res, 200, { ok: true, applied, skipped, kept, stayed, overtaken, earlier, ...shelves(project.id, machine.w) });
    }
    const project = url.searchParams.get('project') ?? '';
    if (req.method !== 'GET' || !projectPattern.test(project)) throw new HttpError(400, 'Name the project.');
    ownProject(project, machine);
    if (url.pathname === '/api/machine/library') {
      recordMachineRead(req, machine, 'library', project, { p: project, object: { project } });
      return send(res, 200, { ok: true, ...shelves(project, machine.w) });
    }
    const artifact = library.artifact(project, url.searchParams.get('name') ?? '') ?? library.artifact(shelfOf(machine.w), url.searchParams.get('name') ?? '');
    if (!artifact) throw new HttpError(404, 'The library has no document of that name.');
    recordMachineRead(req, machine, 'artifact', `${project}:${String(artifact.name).toLowerCase()}`, { p: project, object: { project, name: artifact.name, title: artifact.name } });
    return send(res, 200, { ok: true, artifact });
  }

  /** A machine fetches the decisions people made on what it offered, and is told when to ask again. */
  function machineDecisions(req, res, url) {
    const { machine } = machineOf(req);
    const project = url.searchParams.get('project') ?? '';
    if (req.method !== 'GET' || !projectPattern.test(project)) throw new HttpError(400, 'Name the project.');
    ownProject(project, machine);
    const source = url.searchParams.get('source') ?? undefined;
    const fresh = store.openDecisions(machine.id, project, source).some(decision => decision.state === 'waiting');
    const decisions = store.decisionsFor(machine.id, project, source);
    if (fresh) announce(project, 'state');
    return send(res, 200, { ok: true, decisions, next: store.sending() > asking.busyMachines ? asking.busySeconds : asking.seconds });
  }

  /**
   * A person says yes to something a machine offers. The offer is looked for among the newest offers of the machines
   * this person may see in the workspace open; then the right to press it, its seal, the machine still sending, one
   * decision per offer, a password typed in the last ten minutes for a merge, a push, or a deploy, and the person's
   * yes to go ahead with a run that is not checked. The machine that made the offer fetches the decision and checks it again.
   */
  async function decide(req, res, user, account) {
    const input = await readBody(req, bodyLimit.form);
    if (!isHex(input.offer, 16) || !isHex(input.seal, 64)) throw new HttpError(400, 'Yêu cầu không nêu việc cần duyệt.');
    const found = store.findOffer(user, input.offer);
    if (!found) throw new HttpError(404, 'Không có việc chờ duyệt này, hoặc bạn không được xem.');
    const kind = found.offer?.kind ?? found.gone.kind;
    // A yes to a list is a yes to every kind in it: the right is checked for each one, and the password rule applies if one is strong.
    const kinds = found.offer ? offerKinds(found.offer) : [kind];
    if (!(found.offer ? mayDecideOffer(user, found.entry.m, found.offer) : mayDecide(user, found.entry.m, kind))) {
      throw new HttpError(403, user.role === 'Viewer' ? 'Vai trò Viewer chỉ xem, không duyệt.'
        : kinds.some(item => strongKinds.includes(item)) && found.entry.m !== user.username ? 'Merge, push và deploy dùng tài khoản git của chủ máy: chỉ chủ máy duyệt được.' : 'Bạn chỉ duyệt được việc trên máy của mình.');
    }
    if (!found.offer || found.offer.seal !== input.seal) throw new HttpError(409, 'Việc này đã đổi trên máy sau khi bạn mở nó. Xem lại bản mới rồi duyệt.');
    if (now() - found.last > staleMs) throw new HttpError(409, 'Máy này không gửi dữ liệu đã hơn 15 phút, nên không nhận được quyết định.');
    if (store.decided(input.offer)) throw new HttpError(409, 'Việc này đã có người duyệt.');
    // A yes to a list names what it says yes to: 1 to 20 refs, each one of the list's items. A single offer ignores the field.
    let refs;
    if (kind === 'all') {
      const items = new Set(found.offer.shown.items.map(item => item.ref));
      if (!Array.isArray(input.refs) || !input.refs.length || input.refs.length > allLimits.items
        || !input.refs.every(ref => typeof ref === 'string' && refPattern.test(ref) && items.has(ref))) {
        throw new HttpError(400, 'Yêu cầu không nêu đúng các việc trong danh sách duyệt tất cả (1 đến 20 việc, mỗi việc nằm trong danh sách).');
      }
      refs = [...new Set(input.refs)];
    }
    if (kinds.some(item => strongKinds.includes(item))) {
      const session = sessions.get(cookie(req)), byUser = `u:${account.username}`;
      // A session opened at the provider is fresh when the provider's sign-in is; the person signs in there again.
      if (session.via === 'oidc') {
        if (now() - (session.authAt ?? 0) > freshPasswordMs) return send(res, 401, { error: 'Đăng nhập lại ở nhà cung cấp đăng nhập để duyệt việc này.', again: true, reauth: true });
      } else if (now() - (session.typed ?? session.created) > freshPasswordMs) {
        if (typeof input.password !== 'string' || !input.password) return send(res, 401, { error: 'Nhập lại mật khẩu để duyệt việc này.', again: true });
        if (blocked(byUser)) throw new HttpError(429, 'Sai quá nhiều lần. Thử lại sau ít phút.');
        if (!await passwordFits(account, input.password.slice(0, 200))) {
          failed(byUser, throttle.user);
          security('recheck', { req, user: account, method: 'password', ok: false, reason: 'wrong-password', w: user.w, detail: { kind } });
          return send(res, 401, { error: 'Mật khẩu không đúng.', again: true });
        }
        failures.delete(byUser);
        session.typed = now();
        security('recheck', { req, user: account, method: 'password', ok: true, w: user.w, detail: { kind } });
      }
    }
    if (found.offer.unchecked && input.unchecked !== true) {
      throw new HttpError(400, 'Run này chưa được kiểm tra, hoặc kiểm tra thất bại. Xác nhận vẫn tiếp tục thì mới gửi được.');
    }
    const decision = store.decide(randomBytes(8).toString('hex'), user, found, { from: address(req), unchecked: input.unchecked === true, refs });
    log(`decision ${decision.id}: ${user.username} said yes to ${kind} on machine ${found.entry.machine}`);
    announce(found.entry.p, 'state');
    return send(res, 200, { ok: true, decision: { id: decision.id, state: decision.state } });
  }

  /** The administration of one workspace. `me` is an Admin of it; the owners of the server also make and remove workspaces. */
  async function admin(req, res, path, me) {
    const [kind, id, action] = path.split('/').slice(3).map(part => decodeURIComponent(part));
    const w = me.w, member = user => Boolean(user?.spaces?.[w]);
    /** An account that other workspaces know too is theirs as well: only an owner of the server renames it, locks it, or sets its password. */
    const wholly = user => me.owner || (!user.owner && !Object.keys(user.spaces).some(key => key !== w && spaces.has(key)));
    const ownersOnly = () => { if (!me.owner) throw new HttpError(403, 'Chỉ chủ máy chủ làm được việc này.'); };
    if (!kind && req.method === 'GET') {
      const count = (list, space) => list.filter(item => item.w === space).length;
      return send(res, 200, {
        // Who waits for an Admin is shown to every Admin: a waiting person belongs to no workspace.
        ...(provider ? {
          oidc: true,
          waiting: [...users.values()].filter(waiting).map(user => ({
            username: user.username, name: user.name, email: user.oidc?.email, verified: user.oidc?.verified === true, created: user.created, lastLogin: user.lastLogin,
            locked: Boolean(user.oidc && lockOf(user.oidc.iss, user.oidc.sub))
          })).sort((a, b) => (b.lastLogin ?? 0) - (a.lastLogin ?? 0))
        } : {}),
        ...(me.owner && (provider || locks.length) ? { locks: locks.map(lock => ({ id: lockId(lock), iss: lock.iss, sub: lock.sub, name: lock.name, by: lock.by, at: lock.at })) } : {}),
        workspace: { id: w, name: me.space }, owner: me.owner,
        workspaces: me.owner ? [...spaces.values()].map(space => ({
          id: space.id, name: space.name, created: space.created, members: [...users.values()].filter(user => user.spaces?.[space.id]).length,
          machines: count([...machines.values()], space.id), projects: count([...store.projects.values()], space.id)
        })) : undefined,
        users: [...users.values()].filter(member).map(user => view(user, w)).sort((a, b) => a.username.localeCompare(b.username)),
        machines: [...machines.values()].filter(machine => machine.w === w).map(({ id: machineId, label, owner, created }) => ({ id: machineId, label, owner, created, ...store.machines.get(machineId) })),
        projects: [...store.projects.values()].filter(project => project.w === w).map(({ id: projectId, name }) => ({ id: projectId, name }))
      });
    }
    if (kind === 'users' && !id && req.method === 'POST') {
      const input = await readBody(req, bodyLimit.form);
      if (input.existing !== true) {
        const made = await createUser({ ...input, w, owner: me.owner && input.owner === true });
        security('account', { req, user: made, by: me, w, detail: { action: 'made', role: made.spaces[w]?.role, projects: made.spaces[w]?.projects, ...(made.owner ? { owner: true } : {}) } });
        return send(res, 200, { user: view(made, w) });
      }
      // A person who has an account in another workspace joins this one with a role of its own.
      const user = users.get(plain(input.username, 40).toLowerCase());
      if (!user) throw new HttpError(404, 'Máy chủ này không có tài khoản nào tên như vậy.');
      if (member(user)) throw new HttpError(409, 'Người này đã ở trong workspace.');
      const wasWaiting = waiting(user);
      user.spaces[w] = memberFields(input);
      saveUsers();
      security('account', { req, user, by: me, w, detail: { action: 'added', role: user.spaces[w].role, projects: user.spaces[w].projects, ...(wasWaiting ? { waited: true } : {}) } });
      return send(res, 200, { user: view(user, w) });
    }
    if (kind === 'locks' && id && req.method === 'DELETE') {
      // Mở khoá danh tính: the identity may sign in again. A waiting account of it is unlocked with it; an account in a
      // workspace stays locked until an Admin unlocks it.
      ownersOnly();
      const lock = locks.find(item => lockId(item) === id);
      if (!lock) throw new HttpError(404, 'Không có danh tính bị khoá này.');
      locks = locks.filter(item => item !== lock);
      const holder = byIdentity.get(identityKey(lock.iss, lock.sub));
      if (holder && waiting(holder)) holder.disabled = false;
      saveUsers();
      log(`identity of ${lock.name ?? '?'} unlocked by ${me.username}`);
      security('lock', { req, user: typeof lock.name === 'string' ? lock.name : undefined, by: me, detail: { action: 'off', lock: id } });
      return send(res, 200, { ok: true });
    }
    if (kind === 'users' && id && action === 'link' && req.method === 'POST') {
      // Là tài khoản…: an owner moves the identity of a waiting account onto an account that has none.
      ownersOnly();
      const input = await readBody(req, bodyLimit.form), target = users.get(id), from = users.get(plain(input.from, 40).toLowerCase());
      if (!target || !from || target === from) throw new HttpError(404, 'Không có tài khoản này.');
      if (!waiting(from) || !from.oidc) throw new HttpError(400, 'Chỉ liên kết được từ một tài khoản đang chờ Admin, chưa thuộc workspace nào.');
      if (from.disabled || lockOf(from.oidc.iss, from.oidc.sub)) throw new HttpError(400, 'Danh tính này đang bị khoá.');
      if (target.oidc) throw new HttpError(409, 'Tài khoản này đã liên kết với một danh tính.');
      if (target.owner || target.disabled) throw new HttpError(400, 'Không liên kết bằng tay vào tài khoản chủ máy chủ hoặc tài khoản đang bị khoá.');
      target.oidc = { ...from.oidc, linked: now(), how: 'admin' };
      delete target.salt;
      delete target.hash;
      removeAccount(from);
      endSessions(target.username);
      indexIdentities();
      saveUsers();
      log(`identity of waiting account ${from.username} linked to ${target.username} by ${me.username}`);
      security('link', { req, user: target, by: me, detail: { action: 'linked', how: 'admin', from: from.username } });
      return send(res, 200, { ok: true });
    }
    if (kind === 'users' && id && action === 'lock' && (req.method === 'POST' || req.method === 'DELETE')) {
      // Khoá danh tính: the identity goes on the server-wide lock list, the account is locked, its sessions end.
      ownersOnly();
      const user = users.get(id);
      if (!user?.oidc) throw new HttpError(404, 'Tài khoản này chưa liên kết với danh tính nào.');
      const held = lockOf(user.oidc.iss, user.oidc.sub);
      if (req.method === 'DELETE') {
        if (held) locks = locks.filter(item => item !== held);
        // A waiting account has no Admin to unlock it in a workspace: unlocking its identity unlocks it.
        if (waiting(user)) user.disabled = false;
      } else {
        if (user.username === me.username) throw new HttpError(400, 'Không khoá được chính mình.');
        if (user.owner && !owners(user.username)) throw new HttpError(400, 'Phải còn ít nhất một Admin.');
        if (!held) locks.push({ iss: user.oidc.iss, sub: user.oidc.sub, by: me.username, at: now(), name: user.username });
        user.disabled = true;
        endSessions(user.username);
        if (user.push?.subs) user.push.subs = [];
      }
      saveUsers();
      log(`identity of ${user.username} ${req.method === 'DELETE' ? 'unlocked' : 'locked'} by ${me.username}`);
      security('lock', { req, user, by: me, detail: { action: req.method === 'DELETE' ? 'off' : 'on' } });
      return send(res, 200, { ok: true });
    }
    if (kind === 'users' && id && !action && req.method === 'DELETE' && users.get(id) && waiting(users.get(id))) {
      // Any Admin removes a waiting account; it comes back at that person's next sign-in.
      removeAccount(users.get(id));
      saveUsers();
      security('waiting', { req, user: id, by: me, detail: { action: 'removed' } });
      return send(res, 200, { ok: true });
    }
    if (kind === 'users' && id && !action) {
      const user = users.get(id);
      if (!member(user)) throw new HttpError(404, 'Không có người dùng này.');
      if (req.method === 'DELETE') {
        if (user.username === me.username) throw new HttpError(400, 'Không xoá được chính mình.');
        // Written while the person is still in W, so that W's Admin sees it.
        const gone = !user.owner && !Object.keys(user.spaces).some(key => key !== w && spaces.has(key));
        security('account', { req, user, by: me, w, detail: { action: gone ? 'removed' : 'left', role: user.spaces[w]?.role } });
        delete user.spaces[w];
        // The person's machines in this workspace lose their tokens; what they sent stays.
        for (const machine of [...machines.values()].filter(item => item.owner === id && item.w === w)) dropMachine(machine, { req, by: me });
        // An account that no workspace knows any more is removed, and its name retired. An owner of the server stays.
        if (gone) {
          removeAccount(user);
          for (const machine of [...machines.values()].filter(item => item.owner === id)) dropMachine(machine, { req, by: me });
        }
        saveUsers();
        return send(res, 200, { ok: true });
      }
      if (req.method === 'PUT') {
        const input = await readBody(req, bodyLimit.form), next = memberFields(input, { role: roleIn(user, w), projects: user.spaces[w].projects });
        const name = input.name === undefined ? user.name : plain(input.name, 60), disabled = input.disabled === undefined ? user.disabled === true : input.disabled === true;
        const owner = input.owner === undefined ? user.owner === true : input.owner === true;
        if (!name) throw new HttpError(400, 'Nhập tên hiển thị.');
        if ((name !== user.name || disabled !== (user.disabled === true) || input.password !== undefined || input.email !== undefined) && !wholly(user)) {
          throw new HttpError(403, 'Tài khoản này còn thuộc workspace khác. Ở đây bạn đổi được vai trò và dự án; tên, mật khẩu và khoá tài khoản do chủ máy chủ đổi.');
        }
        if (owner !== (user.owner === true) && !me.owner) throw new HttpError(403, 'Chỉ chủ máy chủ trao hoặc bỏ quyền chủ máy chủ.');
        if (user.owner && (next.role !== 'Admin' || !owner || disabled) && !owners(user.username)) throw new HttpError(400, 'Phải còn ít nhất một Admin.');
        if (owner && next.role !== 'Admin') throw new HttpError(400, 'Chủ máy chủ là Admin ở mọi workspace. Bỏ quyền chủ máy chủ của người này trước.');
        if (disabled && user.username === me.username) throw new HttpError(400, 'Không khoá được chính mình.');
        if (input.unlink !== undefined && input.unlink !== false && !me.owner) throw new HttpError(403, 'Chỉ chủ máy chủ bỏ liên kết.');
        if (provider && input.password !== undefined && !owner) throw new HttpError(400, 'Khi đăng nhập bằng tài khoản công ty, chỉ chủ máy chủ có mật khẩu.');
        // The email links the account at the first sign-in with it: only for an account without an identity that is not an owner's.
        let email = user.email;
        if (input.email !== undefined) {
          const typed = emailFor(input.email, user);
          if (typed !== user.email && typed && (user.oidc || owner)) throw new HttpError(400, 'Chỉ đặt email cho tài khoản chưa liên kết và không phải của chủ máy chủ.');
          email = typed;
        }
        // Which fields change, with the old and new role and projects, for the security log.
        const before = { role: roleIn(user, w), projects: user.spaces[w].projects, name: user.name, disabled: user.disabled === true, owner: user.owner === true, email: user.email };
        const unlinked = input.unlink === true && Boolean(user.oidc);
        if (input.password !== undefined) {
          await setPassword(user, password(input.password));
          if (user.username !== me.username) endSessions(id);
          security('password', { req, user, by: me, detail: { how: user.username === me.username ? 'self' : 'admin' } });
        }
        if (unlinked) {
          delete user.oidc;
          indexIdentities();
          endSessions(id);
          security('link', { req, user, by: me, detail: { action: 'removed' } });
        }
        Object.assign(user, { name, disabled, owner });
        if (email) user.email = email;
        else delete user.email;
        // A linked account that stops being an owner's keeps no password.
        if (provider && !owner && user.oidc) {
          delete user.salt;
          delete user.hash;
        }
        user.spaces[w] = next;
        if (disabled) endSessions(id);
        // A locked person's phones stop getting pushes; they turn notifications on again after the lock.
        if (disabled && user.push?.subs) user.push.subs = [];
        saveUsers();
        const after = { role: next.role, projects: next.projects, name, disabled, owner, email };
        const detail = {};
        for (const field of Object.keys(before)) {
          if (JSON.stringify(before[field]) !== JSON.stringify(after[field])) detail[field] = field === 'email' ? [before.email ?? null, email ?? null] : [before[field] ?? null, after[field] ?? null];
        }
        if (Object.keys(detail).length) {
          const action = detail.disabled ? (disabled ? 'locked' : 'unlocked') : 'changed';
          security('account', { req, user, by: me, w, detail: { action, ...detail } });
        }
        return send(res, 200, { user: view(user, w) });
      }
    }
    if (kind === 'machines' && !id && req.method === 'POST') {
      const input = await readBody(req, bodyLimit.form), label = plain(input.label, 40), owner = users.get(plain(input.owner, 40));
      if (!label) throw new HttpError(400, 'Đặt tên cho máy.');
      if (!owner || !roleIn(owner, w)) throw new HttpError(400, 'Chọn chủ máy.');
      const { token, machine } = issueMachine(label, owner, w);
      security('machine', { req, user: owner, by: me, w, detail: { action: 'issued', machine: machine.id, label } });
      return send(res, 200, { token, machine: { id: machine.id, label, owner: owner.username } });
    }
    if (kind === 'machines' && id && req.method === 'DELETE') {
      const machine = machines.get(id);
      if (!machine || machine.w !== w) throw new HttpError(404, 'Không có máy này.');
      dropMachine(machine, { req, by: me });
      saveUsers();
      return send(res, 200, { ok: true });
    }
    if (kind === 'projects' && id && req.method === 'DELETE') {
      if (store.projects.get(id)?.w !== w) throw new HttpError(404, 'Không có dự án này.');
      store.forgetProject(id);
      push.forgetProject(id);
      library.forget(id);
      for (const user of users.values()) {
        const mine = user.spaces?.[w]?.projects;
        if (Array.isArray(mine)) user.spaces[w].projects = mine.filter(project => project !== id);
      }
      saveUsers();
      log(`project ${id} removed by ${me.username}`);
      security('project', { req, user: me, w, p: id, detail: { action: 'removed' } });
      announce(undefined, 'state', w);
      return send(res, 200, { ok: true });
    }
    if (kind === 'workspaces') {
      const input = req.method === 'DELETE' ? {} : await readBody(req, bodyLimit.form), name = plain(input.name, 40);
      const taken = [...spaces.values()].some(space => space.id !== id && space.name.toLowerCase() === name.toLowerCase());
      if (req.method !== 'DELETE' && (!name || taken)) throw new HttpError(400, name ? 'Đã có workspace tên này.' : 'Đặt tên cho workspace.');
      // An Admin renames the workspace it runs; making and removing workspaces is for the owners of the server.
      if (id && req.method === 'PUT' && spaces.has(id) && (me.owner || id === w)) {
        const old = spaces.get(id).name;
        spaces.get(id).name = name;
        saveUsers();
        security('workspace', { req, user: me, w: id, detail: { action: 'renamed', name: [old, name] } });
        return send(res, 200, { workspace: spaces.get(id) });
      }
      if (!me.owner) throw new HttpError(403, 'Chỉ chủ máy chủ tạo hoặc xoá workspace.');
      if (!id && req.method === 'POST') {
        const space = newSpace(name);
        saveUsers();
        security('workspace', { req, user: me, w: space.id, detail: { action: 'made', name } });
        return send(res, 200, { workspace: space });
      }
      if (id && req.method === 'DELETE' && spaces.has(id)) {
        if (spaces.size === 1) throw new HttpError(400, 'Phải còn ít nhất một workspace.');
        if ([...machines.values(), ...store.projects.values()].some(item => item.w === id)) throw new HttpError(400, 'Workspace này còn máy hoặc dự án. Chỉ xoá được workspace trống.');
        security('workspace', { req, user: me, w: id, detail: { action: 'removed', name: spaces.get(id).name } });
        // A waiting account was in no workspace: it keeps waiting. The others lose this workspace; one that is in no
        // other is removed. Each is written while it is still in the workspace, so `ws` names it.
        const members = [...users.values()].filter(user => user.spaces[id]);
        const gone = members.filter(user => !user.owner && !Object.keys(user.spaces).some(key => key !== id && spaces.has(key)));
        for (const user of members) {
          security('account', { req, user, by: me, w: id, detail: { action: gone.includes(user) ? 'removed' : 'left', role: user.spaces[id]?.role, workspace: 'removed' } });
        }
        spaces.delete(id);
        for (const user of members) delete user.spaces[id];
        for (const user of gone) removeAccount(user);
        saveUsers();
        return send(res, 200, { ok: true });
      }
    }
    throw new HttpError(404, 'Not found.');
  }

  /** What a workspace shares with all of its projects: an Admin or a Lead adds a document, shares an item of a project, or takes one back. */
  async function shareLibrary(req, res, me) {
    if (me.role !== 'Admin' && me.role !== 'Lead') throw new HttpError(403, 'Chỉ Admin và Lead đổi được thư viện dùng chung của workspace.');
    const input = await readBody(req, bodyLimit.library), shelf = shelfOf(me.w), changes = {};
    const text = value => typeof value === 'string' ? value : '';
    if (input.document && typeof input.document === 'object') {
      const { name, kind, description, content } = input.document;
      changes.artifacts = { upsert: [{ name: text(name).trim(), kind: text(kind) || 'markdown', description: text(description).trim(), content: text(content) }] };
    } else if (input.add && typeof input.add === 'object') {
      const { project, kind, key } = input.add, from = store.scope(me).project(project) ? library.index(project) : undefined;
      const skill = kind === 'skill' && from?.skills.find(item => item.name === key), note = kind === 'note' && from?.memory.find(item => item.id === key);
      const artifact = kind === 'artifact' && from ? library.artifact(project, text(key)) : undefined;
      if (skill) changes.skills = { upsert: [skill] };
      else if (note) changes.memory = { upsert: [note] };
      else if (artifact) changes.artifacts = { upsert: [artifact] };
      else throw new HttpError(404, 'Không có mục này trong thư viện của dự án, hoặc bạn không được xem.');
    } else if (input.remove && typeof input.remove === 'object') {
      const part = { skill: 'skills', note: 'memory', artifact: 'artifacts' }[input.remove.kind];
      if (!part) throw new HttpError(400, 'Không rõ loại mục cần bỏ.');
      changes[part] = { remove: [text(input.remove.key)] };
    } else throw new HttpError(400, 'Không rõ thay đổi nào.');
    const { applied, skipped } = library.apply(shelf, me.name, changes);
    if (skipped.length) throw new HttpError(400, 'Mục này không hợp lệ: tên quá dài, nội dung trống hoặc quá lớn, hoặc thư viện đã đầy.');
    if (applied) announce(undefined, 'library', me.w);
    return send(res, 200, { ok: true, applied });
  }

  /**
   * The value page: the changes of the projects a user may see, with their measured figures and the saving against the
   * project's baseline, as JSON or as CSV. Every role reads it, the money and the rate included: a figure whose inputs
   * are hidden cannot be checked. Only an Admin, or a Lead who may see the project, sets or clears the baseline.
   */
  async function value(req, res, url, user) {
    const scope = store.scope(user), unknown = () => new HttpError(404, 'Không có dự án này, hoặc bạn không được xem.');
    if (url.pathname === '/api/value/baseline') {
      if (user.role !== 'Admin' && user.role !== 'Lead') throw new HttpError(403, 'Chỉ Admin và Lead đặt được baseline.');
      const input = await readBody(req, bodyLimit.form), project = typeof input.project === 'string' ? input.project : '';
      if (!projectPattern.test(project) || !scope.project(project)) throw unknown();
      const read = input.clear === true ? { baseline: undefined } : readBaseline(input);
      if (read.error) throw new HttpError(400, read.error);
      store.setBaseline(project, read.baseline, user);
      log(`baseline of project ${project} ${read.baseline ? 'set' : 'cleared'} by ${user.username}`);
      announce(project, 'state');
      return send(res, 200, { ok: true, baseline: store.projects.get(project)?.baseline ?? null });
    }
    const project = url.searchParams.get('project') || 'all', member = url.searchParams.get('member') || 'all';
    if (project !== 'all' && !scope.project(project)) throw unknown();
    const days = Math.min(730, Math.max(1, Math.floor(Number(url.searchParams.get('days'))) || 7));
    const visible = [...store.projects.values()].filter(item => scope.project(item.id));
    const result = valueRows(
      [...store.runs.values()].filter(run => scope.project(run.p)), [...store.workflows.values()].filter(workflow => scope.project(workflow.p)),
      new Map(visible.filter(item => item.baseline).map(item => [item.id, item.baseline])), { days, project, member }, now()
    );
    if (url.pathname === '/api/value') return send(res, 200, { ...result, canSet: user.role === 'Admin' || user.role === 'Lead' });
    const filters = { days, project, member: plain(member, 40) };
    recordRead(req, user, 'export', JSON.stringify(filters), { p: project === 'all' ? undefined : project, object: filters });
    const names = new Map(directory(user.w).users.map(item => [item.username, item.name])), projects = new Map(visible.map(item => [item.id, item.name]));
    const data = Buffer.from(valueCsv(result.rows.map(row => ({ ...row, project: projects.get(row.p) ?? row.p, member: names.get(row.m) ?? row.m })), result.baseline));
    res.writeHead(200, {
      ...headers, 'Content-Type': 'text/csv; charset=utf-8', 'Content-Disposition': `attachment; filename="xdev-value-${new Date(now()).toISOString().slice(0, 10)}.csv"`,
      'Content-Length': data.length, 'Cache-Control': 'no-store'
    });
    res.end(data);
  }

  /** Break-glass (part 5): the server was started with it, or a fresh fetch of discovery or of the keys failed in the last 15 minutes. */
  function breakGlassOpen() {
    if (!provider) return false;
    const failedAt = provider.health().failedAt;
    return oidc.breakGlass === true || (failedAt > 0 && now() - failedAt < oidcLimits.breakGlassMs);
  }
  /**
   * As breakGlassOpen(), but when no failure is known it asks the provider again first (at most every 30 seconds). A
   * failure it has not told of yet is a `breakglass` entry and a push to every owner.
   */
  async function breakGlass(req) {
    if (!breakGlassOpen()) await provider.refresh();
    const open = breakGlassOpen(), failedAt = provider.health().failedAt;
    if (open && failedAt > 0 && failedAt !== breakGlassTold) {
      breakGlassTold = failedAt;
      security('breakglass', { req, detail: { action: 'opened', why: 'provider' } });
      push.security(ownerNames(), 'Nhà cung cấp đăng nhập không trả lời: chủ máy chủ đăng nhập được bằng mật khẩu trong 15 phút');
    }
    return open;
  }
  let breakGlassTold = 0;

  function redirect(res, status, location) {
    res.writeHead(status, { ...headers, Location: location, 'Cache-Control': 'no-store', 'Content-Length': 0 });
    res.end();
  }
  /** The re-checks under way, by request: their refusals are `recheck` entries of the session's account. */
  const rechecking = new WeakMap();
  /**
   * A refused sign-in: 303 to the page with one reason of a fixed list. The log and the record keep the exact reason,
   * never a claim of the token. A refusal of nobody signed in is merged per address and minute; a refused re-check is
   * a `recheck` entry of the session's account, which stays as it was.
   */
  function signinRefused(req, res, reason, exact) {
    log(`oidc sign-in refused: ${exact ?? reason}`);
    const why = String(exact ?? reason).slice(0, accessLimits.reasonChars), username = rechecking.get(req);
    // Refused re-checks of one account within a minute are one entry (while the provider is down each request is one).
    if (username) recordMerged(`c:${username}`, { kind: 'security', what: 'recheck', user: username, ws: wsOf(users.get(username)), method: 'oidc', ok: false, reason: why, from: address(req) });
    else recordMerged(`s:${address(req)}`, { kind: 'security', what: 'signin', method: 'oidc', ok: false, reason: why, from: address(req) });
    redirect(res, 303, `/?signin=${signinReasons.includes(reason) ? reason : 'token'}`);
  }
  const identityOf = (claims, how) => ({
    iss: claims.iss, sub: claims.sub, email: typeof claims.email === 'string' ? claims.email.slice(0, 254) : undefined,
    verified: claims.email_verified === true, linked: now(), how
  });

  /**
   * GET /auth/login: a login transaction with state, nonce and a PKCE verifier, kept 10 minutes by the hash of a `Lax`
   * cookie, then 302 to the provider. `again=1` is the re-check of the session open, `link=1` an owner linking their
   * identity from their password session. On another host it first goes to the same path on the public URL.
   */
  async function authLogin(req, res, url) {
    const host = (trustProxy && req.headers['x-forwarded-host']) || req.headers.host;
    if (host !== publicUrl.host) return redirect(res, 302, new URL(url.pathname + url.search, publicUrl).href);
    const again = url.searchParams.get('again') === '1', link = !again && url.searchParams.get('link') === '1';
    let sessionKey, username;
    if (again || link) {
      const account = sessionOf(req), key = cookie(req), session = key && sessions.get(key);
      if (!account || !session) return signinRefused(req, res, 'again', again ? 'recheck without a session' : 'link without a session');
      // From here a refusal of the re-check is a `recheck` entry of the session's account, as in the callback.
      if (again) rechecking.set(req, account.username);
      if (link && (session.via !== 'password' || !account.owner || account.oidc)) return signinRefused(req, res, 'again', 'link from a session that may not link');
      if (again && !account.oidc) return signinRefused(req, res, 'again', 'recheck of an account without an identity');
      sessionKey = key;
      username = account.username;
    }
    let found;
    try {
      found = await provider.discover();
    } catch {
      return signinRefused(req, res, 'provider', 'discovery');
    }
    for (const [key, item] of logins) if (now() - item.started > oidcLimits.loginMs) logins.delete(key);
    // A full table drops its oldest, so nobody can fill it and keep others from signing in.
    while (logins.size >= oidcLimits.logins) logins.delete(logins.keys().next().value);
    const value = randomBytes(32).toString('base64url'), { state, nonce, verifier, challenge } = pkce();
    logins.set(sha256(value), { state, nonce, verifier, started: now(), back: safeReturn(url.searchParams.get('return') ?? '/', publicUrl.href), session: sessionKey, username, again, link });
    addCookie(res, `${loginCookie}=${value}; Path=/; HttpOnly; SameSite=Lax; Max-Age=${oidcLimits.loginMs / 1000}${hostCookies ? '; Secure' : ''}`);
    const target = new URL(found.authorization_endpoint);
    const asked = {
      response_type: 'code', client_id: provider.clientId, redirect_uri: redirectUri, scope: scopes, state, nonce, code_challenge: challenge, code_challenge_method: 'S256',
      ...(again ? { prompt: 'login', max_age: '0' } : {})
    };
    for (const [name, item] of Object.entries(asked)) target.searchParams.set(name, item);
    return redirect(res, 302, target.href);
  }

  /**
   * GET /auth/callback: the transaction is used once, the code is exchanged, the ID token checked; then the account is
   * found by `iss` and `sub`, linked by a verified ASCII email, or made as a waiting account. Refusals are not counted
   * on the address: nothing here can be guessed, and that key also stops machines and owners' passwords.
   */
  async function authCallback(req, res, url) {
    const key = cookie(req, loginCookie), login = key && logins.get(key);
    if (key) logins.delete(key);
    addCookie(res, `${loginCookie}=; Path=/; HttpOnly; SameSite=Lax; Max-Age=0${hostCookies ? '; Secure' : ''}`);
    if (!login) return signinRefused(req, res, 'expired', 'no transaction');
    if (login.again) rechecking.set(req, login.username);
    if (now() - login.started > oidcLimits.loginMs) return signinRefused(req, res, 'expired', 'transaction older than 10 minutes');
    const query = name => url.searchParams.get(name);
    if (query('state') !== login.state) return signinRefused(req, res, 'expired', 'state');
    // The provider's error_description is never shown: anyone can write one into a link.
    if (query('error') !== null) return signinRefused(req, res, 'provider', `provider error ${String(query('error')).replace(/[^\x21-\x7e]/g, '?').slice(0, 40)}`);
    const code = query('code');
    if (!code || code.length > oidcLimits.codeChars) return signinRefused(req, res, 'token', 'code');
    let found;
    try {
      found = await provider.discover();
    } catch {
      return signinRefused(req, res, 'provider', 'discovery');
    }
    const iss = query('iss');
    if ((found.authorization_response_iss_parameter_supported && iss === null) || (iss !== null && iss !== provider.issuer)) return signinRefused(req, res, 'token', 'iss parameter');
    let checked;
    try {
      const { idToken } = await provider.exchange({ code, verifier: login.verifier, redirectUri });
      const keys = await provider.keys(kidOf(idToken));
      checked = verifyIdToken(idToken, { keys, issuer: provider.issuer, clientId: provider.clientId, nonce: login.nonce, now: now(), ...(login.again ? { authAfter: login.started } : {}) });
    } catch (error) {
      const reason = error instanceof OidcError ? error.reason : 'error';
      // Only the kind of error: a message could quote the token's text.
      if (!(error instanceof OidcError)) log(`oidc callback: ${error?.name ?? 'error'}`);
      return signinRefused(req, res, reason === 'provider' ? 'provider' : login.again && reason === 'authtime' ? 'again' : 'token', reason);
    }
    const { claims, authAt } = checked, id = identityKey(claims.iss, claims.sub);
    // The server gets its owner through the setup code first: before that a sign-in makes no account.
    if (![...users.values()].some(user => user.owner)) return signinRefused(req, res, 'setup', 'no owner yet');
    if (lockOf(claims.iss, claims.sub)) return signinRefused(req, res, 'locked', 'identity on the lock list');
    if (login.again) {
      // The re-check: the same identity as the session's account; that session gets the new authAt, nothing else changes.
      const account = users.get(login.username);
      if (!account || account.disabled || account.oidc?.iss !== claims.iss || account.oidc?.sub !== claims.sub) return signinRefused(req, res, 'again', 'recheck by another identity');
      const session = sessions.get(login.session);
      if (session && session.username === account.username && !ended(session)) {
        if (session.via === 'oidc') session.authAt = authAt;
        else session.typed = now();
      } else openSession(res, req, account, { via: 'oidc', authAt });
      security('recheck', { req, user: account, method: 'oidc', ok: true });
      return redirect(res, 303, login.back);
    }
    if (login.link) {
      // An owner links their own identity, only from their own password session.
      const account = users.get(login.username), session = sessions.get(login.session), holder = byIdentity.get(id);
      if (!account || !account.owner || account.oidc || account.disabled || !session || session.username !== account.username || ended(session)) return signinRefused(req, res, 'again', 'owner link from a session that may not link');
      if (holder && !waiting(holder)) return signinRefused(req, res, 'again', 'identity linked to another account');
      // The owner's own first sign-in at the provider may have made a waiting account: the identity moves from it.
      if (holder) removeAccount(holder);
      account.oidc = identityOf(claims, 'owner');
      indexIdentities();
      saveUsers();
      log(`owner ${account.username} linked their identity`);
      security('link', { req, user: account, detail: { action: 'linked', how: 'owner' } });
      return redirect(res, 303, login.back);
    }
    let user = byIdentity.get(id);
    const email = claims.email_verified === true ? asciiEmail(claims.email) : undefined;
    if (!user && email) {
      // The first link only: an account an Admin gave this email, with no identity yet, and not an owner's.
      user = [...users.values()].find(item => item.email === email && !item.oidc && !item.owner && !item.disabled);
      if (user) {
        user.oidc = identityOf(claims, 'email');
        delete user.salt;
        delete user.hash;
        indexIdentities();
        log(`account ${user.username} linked by its email`);
        security('link', { req, user, detail: { action: 'linked', how: 'email' } });
      }
    }
    if (!user) {
      if ([...users.values()].filter(waiting).length >= oidcLimits.waiting) return signinRefused(req, res, 'full', 'the waiting list is full');
      const names = storedNames(), username = usernameFrom(claims, name => nameTaken(name, names));
      const shown = [claims.name, claims.preferred_username, claims.email].map(item => plain(item, 60)).find(Boolean) || username;
      user = { username, name: shown, created: now(), spaces: {}, owner: false, oidc: identityOf(claims, 'new') };
      users.set(username, user);
      indexIdentities();
      log(`waiting account ${username} made by a first sign-in`);
      security('waiting', { req, user, detail: { action: 'made' } });
    }
    // What the provider says now is shown on the waiting list; it never changes which account this is.
    user.oidc.email = typeof claims.email === 'string' ? claims.email.slice(0, 254) : undefined;
    user.oidc.verified = claims.email_verified === true;
    if (user.disabled) {
      saveUsers();
      return signinRefused(req, res, 'locked', 'account locked');
    }
    user.lastLogin = now();
    saveUsers();
    openSession(res, req, user, { via: 'oidc', authAt });
    security('signin', { req, user, method: 'oidc', ok: true });
    return redirect(res, 303, login.back);
  }

  /** Waiting accounts with no sign-in for 90 days are removed. */
  function pruneWaiting() {
    let changed = false;
    for (const user of [...users.values()]) {
      if (waiting(user) && now() - (user.lastLogin ?? user.created ?? 0) > oidcLimits.waitingDays * 86_400_000) {
        removeAccount(user);
        security('waiting', { user: user.username, by: 'prune', detail: { action: 'removed', days: oidcLimits.waitingDays } });
        changed = true;
      }
    }
    if (changed) saveUsers();
  }

  async function api(req, res, url) {
    const path = url.pathname, route = `${req.method} ${path}`;
    if (path === '/api/ingest') return ingest(req, res);
    if (path === '/api/machine/library' || path === '/api/machine/artifact') return machineLibrary(req, res, url);
    if (path === '/api/machine/knowledge') return machineKnowledge(req, res);
    if (path === '/api/machine/decisions') return machineDecisions(req, res, url);
    if (path === '/api/connect' || path === '/api/connect/poll') return connectMachine(req, res, path);
    if (req.method !== 'GET') ownPage(req);
    if (route === 'GET /api/session') {
      const user = sessionOf(req);
      if (user) return send(res, 200, { ...identity(user, sessions.get(cookie(req))), setup: false });
      return send(res, 200, { user: null, setup: settled() === 0, ...(provider ? { oidc: true, idp: new URL(provider.issuer).host, breakGlass: breakGlassOpen() } : {}) });
    }
    if (route === 'POST /api/setup') {
      const from = `i:${address(req)}`;
      if (settled() || !setupCode) throw new HttpError(409, 'Máy chủ này đã có tài khoản quản trị.');
      if (blocked(from)) throw new HttpError(429, 'Sai quá nhiều lần. Thử lại sau ít phút.');
      const input = await readBody(req, bodyLimit.form), typed = Buffer.from(sha256(plain(input.code, 40).toLowerCase())), expected = Buffer.from(sha256(setupCode));
      if (!timingSafeEqual(typed, expected)) {
        failed(from, throttle.address);
        throw new HttpError(403, 'Mã thiết lập không đúng. Mã được in ra khi máy chủ khởi động.');
      }
      // The code is used up before the account is made, so two requests at once cannot both make an admin.
      const code = setupCode;
      setupCode = undefined;
      // As before retired names: the first admin may take the name an earlier admin had in the stored data.
      const user = await createUser({ username: input.username, name: input.name, password: input.password, role: 'Admin', reuse: true }).catch(error => {
        setupCode = code;
        throw error;
      });
      user.lastLogin = now();
      saveUsers();
      openSession(res, req, user);
      security('setup', { req, user });
      return send(res, 200, identity(user));
    }
    if (route === 'POST /api/login') {
      const input = await readBody(req, bodyLimit.form), username = plain(input.username, 40).toLowerCase(), byUser = `u:${username}`, from = `i:${address(req)}`;
      if (blocked(byUser) || blocked(from)) throw new HttpError(429, 'Sai quá nhiều lần. Thử lại sau ít phút.');
      const user = users.get(username);
      const fits = await passwordFits(user, typeof input.password === 'string' ? input.password.slice(0, 200) : '');
      // With the provider on, a password opens only an owner's account: one not linked yet, or a linked one while
      // break-glass is open. Every other case gets the same 401 as a wrong password, a correct one included.
      // The password is checked first: a wrong one never makes the server ask the provider, so the answer's time
      // does not tell a linked owner's name from another.
      const allowed = !provider || (user?.owner === true && (!user.oidc || (fits && await breakGlass(req))));
      if (!fits || user.disabled || !allowed) {
        failed(byUser, throttle.user);
        failed(from, throttle.address);
        // Failed sign-ins of one address within a minute are one entry; the reason is for owners only (no `ws`).
        const reason = !fits ? 'wrong-password' : user.disabled ? 'disabled' : 'password-not-allowed';
        recordMerged(`s:${address(req)}`, { kind: 'security', what: 'signin', method: 'password', ok: false, reason, typed: username, from: address(req) });
        throw new HttpError(401, 'Sai tên đăng nhập hoặc mật khẩu.');
      }
      failures.delete(byUser);
      user.lastLogin = now();
      saveUsers();
      const session = openSession(res, req, user);
      security('signin', { req, user, method: 'password', ok: true });
      if (provider) {
        // With the provider on, every owner password sign-in is told to every owner, who cannot turn it off.
        log(`owner ${user.username} signed in with the password from ${address(req)}`);
        push.security(ownerNames(), `Mật khẩu của ${user.name || user.username} vừa dùng để đăng nhập, từ ${address(req)}`);
      }
      return send(res, 200, identity(user, session));
    }
    if (route === 'POST /api/logout') {
      const key = cookie(req), session = key && sessions.get(key);
      if (session) security('signout', { req, user: session.username });
      if (key) sessions.delete(key);
      res.setHeader('Set-Cookie', `${sessionCookie}=; Path=/; HttpOnly; SameSite=Strict; Max-Age=0${hostCookies ? '; Secure' : ''}`);
      return send(res, 200, { ok: true });
    }
    const account = sessionOf(req);
    if (!account) throw new HttpError(401, 'Hãy đăng nhập.');
    if (route === 'POST /api/password' && (waiting(account) || (provider && !account.owner))) {
      throw new HttpError(403, waiting(account) ? 'Tài khoản này đang chờ Admin thêm vào một workspace.' : 'Khi đăng nhập bằng tài khoản công ty, chỉ chủ máy chủ có mật khẩu.');
    }
    if (route === 'POST /api/password') {
      const input = await readBody(req, bodyLimit.form), byUser = `u:${account.username}`, session = sessions.get(cookie(req));
      if (blocked(byUser)) throw new HttpError(429, 'Sai quá nhiều lần. Thử lại sau ít phút.');
      // An owner without a password (made an owner after a link) sets one after a fresh sign-in at the provider.
      const fresh = provider && !account.hash && session?.via === 'oidc' && now() - (session.authAt ?? 0) <= freshPasswordMs;
      if (!account.hash && provider && !fresh) return send(res, 401, { error: 'Đăng nhập lại ở nhà cung cấp đăng nhập để đặt mật khẩu.', again: true, reauth: true });
      if (!fresh && !await passwordFits(account, typeof input.current === 'string' ? input.current.slice(0, 200) : '')) {
        failed(byUser, throttle.user);
        throw new HttpError(403, 'Mật khẩu hiện tại không đúng.');
      }
      await setPassword(account, password(input.next));
      security('password', { req, user: account, detail: { how: 'self' } });
      // Every other place this user is signed in has to sign in again.
      const mine = cookie(req);
      for (const [key, session] of sessions) if (session.username === account.username && key !== mine) sessions.delete(key);
      saveUsers();
      return send(res, 200, { ok: true });
    }
    if (path.startsWith('/api/push/')) return pushRoute(req, res, route, account);
    // Everything below is seen from one workspace: the one the page names with `w`, else the person's first.
    const user = actorIn(account, url.searchParams.get('w') ?? undefined);
    if (route === 'GET /api/events') return events(req, res, user);
    if (route === 'GET /api/connect/request' || route === 'POST /api/connect/answer') return answerMachine(req, res, url, user, account);
    if (route === 'GET /api/state') {
      const state = store.state(user, directory(user.w));
      state.me.workspace = { id: user.w, name: user.space };
      state.storage.library = library.totals(id => id === shelfOf(user.w) || store.projects.get(id)?.w === user.w);
      return send(res, 200, state);
    }
    if (route === 'GET /api/log') {
      const runId = url.searchParams.get('run') ?? '';
      const log = store.log(user, runId, Math.max(0, Number(url.searchParams.get('after')) || 0));
      if (!log) throw new HttpError(404, 'Không có log của run này, hoặc bạn không được xem.');
      const run = store.runs.get(runId);
      recordRead(req, user, 'log', runId, { p: run?.p, object: { run: runId, title: plain(run?.title, 80) || undefined } });
      return send(res, 200, log);
    }
    if (route === 'GET /api/access') {
      // The record (part 8): Admin and Lead see the workspace's, a Member their own reads, a Viewer nothing.
      if (user.role === 'Viewer') throw new HttpError(403, 'Vai trò Viewer không xem bản ghi truy cập.');
      const scope = store.scope(user), q = name => url.searchParams.get(name) ?? undefined;
      const may = {
        owner: user.owner, role: user.role, w: user.w, user: user.username,
        projects: user.role === 'Lead' ? [...store.projects.values()].filter(item => scope.project(item.id)).map(item => item.id) : undefined
      };
      const kind = q('kind') === 'read' || q('kind') === 'security' ? q('kind') : undefined;
      const filter = {
        days: Number(q('days')) || 7, kind, user: user.role === 'Member' ? undefined : plain(q('user'), 40).toLowerCase() || undefined,
        project: plain(q('project'), 20) || undefined, what: plain(q('what'), 20) || undefined, before: /^\d+(\.\d+)?$/.test(q('before') ?? '') ? q('before') : undefined
      };
      const page = await access.list(filter, may);
      return send(res, 200, { entries: page.entries, more: page.more, ...(page.next ? { next: page.next } : {}), keepDays: accessLimits.keepDays, ...(user.owner ? { size: access.size() } : {}) });
    }
    if (route === 'GET /api/library') {
      const scope = store.scope(user), full = user.role !== 'Viewer';
      // A viewer sees what the library holds, not what the skills say.
      const shown = id => (shelf => ({ ...shelf, skills: shelf.skills.map(({ instructions, ...skill }) => ({ ...skill, size: instructions.length, ...(full ? { instructions } : {}) })),
        // What was removed and can still be read among the earlier versions.
        ...(full ? { removed: library.removedOf(id) } : {}) }))(library.index(id));
      // With the skills' instructions (not for a Viewer) the answer is content: one entry per session an hour.
      if (full) recordRead(req, user, 'library', user.w, { object: { workspace: user.w, name: plain(user.space, 80) || undefined } });
      return send(res, 200, {
        projects: [...store.projects.values()].filter(project => scope.project(project.id)).map(({ id, name }) => ({ id, name, ...shown(id) })),
        // What the workspace shares with all of its projects, and whether this person may change it.
        shared: { id: shelfOf(user.w), name: user.space, ...shown(shelfOf(user.w)) }, canShare: user.role === 'Admin' || user.role === 'Lead',
        // The team's knowledge repository: paths and titles only, for members and above.
        ...(full && library.knowledgeOf(shelfOf(user.w)) ? { knowledge: library.knowledgeOf(shelfOf(user.w)) } : {})
      });
    }
    if (route === 'POST /api/library/shared') return shareLibrary(req, res, user);
    if (route === 'POST /api/decide') return decide(req, res, user, account);
    if (route === 'GET /api/offer') {
      // One offer whole, the draft of a stage included: what the dialog shows when it opens. Checked as /api/decide checks.
      const offer = store.offerShown(user, url.searchParams.get('id') ?? '');
      if (!offer) throw new HttpError(404, 'Không có việc chờ duyệt này, hoặc bạn không được xem.');
      const stage = offer.shown?.stage;
      recordRead(req, user, 'draft', offer.id, { p: offer.p, object: { offer: offer.id, kind: offer.kind, stage: plain(stage?.name, 30) || undefined, title: plain(offer.title, 80) || undefined } });
      return send(res, 200, { offer });
    }
    if (route === 'GET /api/library/versions' || route === 'POST /api/library/versions/forget') {
      const input = req.method === 'POST' ? await readBody(req, bodyLimit.form) : { shelf: url.searchParams.get('shelf'), kind: url.searchParams.get('kind'), key: url.searchParams.get('key') };
      const { shelf, kind, key } = input, common = shelf === shelfOf(user.w);
      // The rights of a document: every role but a Viewer reads those of the projects it sees, and of what the workspace shares.
      const found = user.role !== 'Viewer' && typeof shelf === 'string' && (common || store.scope(user).project(shelf)) ? library.versions(shelf, kind, key) : undefined;
      if (!found) throw new HttpError(404, 'Không có mục này trong thư viện, hoặc bạn không được xem.');
      // The record outlives the item, and a note has no name but its text: its id stands for it.
      const name = kind === 'note' ? found.key : plain(found.name, 80);
      if (req.method === 'POST') {
        if (user.role !== 'Admin' && user.role !== 'Lead') throw new HttpError(403, 'Chỉ Admin hoặc Lead xoá được các bản cũ.');
        if (!library.forgetVersions(shelf, kind, key)) throw new HttpError(404, 'Mục này không có bản cũ nào.');
        security('versions', { req, user, w: user.w, p: common ? undefined : shelf, detail: { action: 'erased', kind, name } });
        announce(common ? undefined : shelf, 'library', user.w);
        return send(res, 200, { ok: true });
      }
      recordRead(req, user, kind === 'artifact' ? 'artifact' : 'library', `${shelf}:${kind}:${found.key}:versions`, {
        p: projectPattern.test(shelf) ? shelf : undefined, object: { shelf, kind, name, versions: true }
      });
      return send(res, 200, found);
    }
    if (route === 'POST /api/library/knowledge/forget') {
      if (user.role !== 'Admin' && user.role !== 'Lead') throw new HttpError(403, 'Chỉ Admin hoặc Lead bỏ được danh mục tri thức.');
      library.forgetKnowledge(shelfOf(user.w));
      announce(undefined, 'library', user.w);
      return send(res, 200, { ok: true });
    }
    if (route === 'GET /api/artifact') {
      const project = url.searchParams.get('project') ?? '';
      const artifact = user.role !== 'Viewer' && (project === shelfOf(user.w) || store.scope(user).project(project)) ? library.artifact(project, url.searchParams.get('name') ?? '') : undefined;
      if (!artifact) throw new HttpError(404, 'Không có tài liệu này, hoặc bạn không được xem.');
      recordRead(req, user, 'artifact', `${project}:${String(artifact.name).toLowerCase()}`, {
        p: projectPattern.test(project) ? project : undefined, object: { shelf: project, name: artifact.name, title: plain(artifact.description, 80) || undefined }
      });
      return send(res, 200, { artifact });
    }
    if (route === 'GET /api/value' || route === 'GET /api/value.csv' || route === 'PUT /api/value/baseline') return value(req, res, url, user);
    if (route === 'GET /api/document') {
      const key = url.searchParams.get('workflow') ?? '', name = url.searchParams.get('name') ?? '';
      const content = store.document(user, key, name);
      if (content === undefined) throw new HttpError(404, 'Không có tài liệu này, hoặc bạn không được xem.');
      const workflow = store.workflows.get(key);
      recordRead(req, user, 'document', `${key}\n${name}`, { p: workflow?.p, object: { workflow: key, name, title: plain(workflow?.title, 80) || undefined } });
      return send(res, 200, { text: content });
    }
    if (path === '/api/admin' || path.startsWith('/api/admin/')) {
      if (user.role !== 'Admin') throw new HttpError(403, 'Chỉ Admin làm được việc này.');
      return admin(req, res, path, user);
    }
    throw new HttpError(404, 'Not found.');
  }

  async function handle(req, res) {
    try {
      let url;
      try {
        url = new URL(req.url ?? '/', 'http://localhost');
      } catch {
        throw new HttpError(400, 'Bad request.');
      }
      // For a load balancer or a Kubernetes probe: says only that the server answers.
      if (url.pathname === '/healthz') return send(res, 200, { ok: true });
      // Sign-in with the company's provider; without OIDC these paths answer 404 as any other unknown one.
      if (provider && req.method === 'GET' && url.pathname === '/auth/login') return await authLogin(req, res, url);
      if (provider && req.method === 'GET' && url.pathname === '/auth/callback') return await authCallback(req, res, url);
      if (url.pathname.startsWith('/api/')) return await api(req, res, url);
      const file = Object.hasOwn(files, url.pathname) ? files[url.pathname] : undefined;
      if (!file || (req.method !== 'GET' && req.method !== 'HEAD')) throw new HttpError(404, 'Not found.');
      const data = readFileSync(join(publicDir, file[0]));
      res.writeHead(200, { ...headers, 'Content-Type': file[1], 'Content-Length': data.length, 'Cache-Control': 'no-cache' });
      res.end(req.method === 'HEAD' ? undefined : data);
    } catch (error) {
      const status = error instanceof HttpError ? error.status : error instanceof PayloadError ? 400 : error instanceof URIError ? 400 : 500;
      if (status === 500) log(`error: ${error?.stack ?? error}`);
      if (res.headersSent) return void res.destroy();
      if (status === 413) res.on('finish', () => req.destroy());
      send(res, status, { error: status === 500 ? 'Server error.' : error.message }, status === 413 ? { Connection: 'close' } : {});
    }
  }

  /** The record keeps 365 days: a month file whose last day is older is deleted. */
  function pruneAccess() {
    try {
      return access.prune();
    } catch (error) {
      log(`access: ${error?.message ?? error}`);
      return [];
    }
  }
  const pruning = setInterval(() => {
    store.prune();
    library.prune();
    pruneWaiting();
    pruneAccess();
  }, 6 * 3_600_000);
  // A start with --break-glass is a security entry, and every owner is told.
  if (oidc?.breakGlass === true) {
    security('breakglass', { detail: { action: 'opened', why: 'start' } });
    push.security(ownerNames(), 'Máy chủ khởi động với --break-glass: chủ máy chủ đăng nhập được bằng mật khẩu đến lần khởi động sau');
  }
  pruning.unref?.();
  // A line that says nothing, so a proxy does not close a quiet connection; a browser whose session ended is let go.
  const beating = setInterval(() => {
    for (const stream of streams) {
      const user = users.get(stream.username);
      if (user && !user.disabled && sessions.has(stream.session)) stream.res.write(': beat\n\n');
      else {
        streams.delete(stream);
        stream.res.end();
      }
    }
  }, streaming.beatMs);
  beating.unref?.();
  return {
    handle, store, library, push, access, createUser, resetPassword, pruneWaiting, pruneAccess,
    setupCode: () => setupCode,
    close() {
      clearInterval(pruning);
      clearInterval(beating);
      for (const stream of streams) stream.res.end();
      streams.clear();
      store.close();
      push.close();
    }
  };
}

function options(args, env = process.env) {
  const read = { port: Number(process.env.XDEV_OPS_PORT) || 8787, host: process.env.XDEV_OPS_HOST || '127.0.0.1', data: process.env.XDEV_OPS_DATA || 'ops-data', rest: [] };
  for (let index = 0; index < args.length; index++) {
    const arg = args[index];
    if (arg === '--trust-proxy') read.trustProxy = true;
    else if (['--port', '--host', '--data', '--cert', '--key'].includes(arg)) read[arg.slice(2)] = args[++index];
    else if (arg === '--push-subject') read.pushSubject = args[++index];
    else if (arg === '--break-glass') read.breakGlass = true;
    else if (Object.hasOwn(oidcFlags, arg)) read[oidcFlags[arg]] = args[++index];
    else if (arg.startsWith('--')) throw new Error(`Unknown option ${arg}.`);
    else read.rest.push(arg);
  }
  read.port = Number(read.port);
  if (!Number.isInteger(read.port) || read.port < 0 || read.port > 65535) throw new Error('--port takes a port number.');
  if (Boolean(read.cert) !== Boolean(read.key)) throw new Error('Give --cert and --key together.');
  // OIDC is on when an issuer is set; the client id, the secret and the public URL are then needed too.
  read.oidcIssuer ??= env.XDEV_OPS_OIDC_ISSUER || undefined;
  if (read.oidcIssuer) {
    read.oidcClientId ??= env.XDEV_OPS_OIDC_CLIENT_ID || undefined;
    read.oidcSecretFile ??= env.XDEV_OPS_OIDC_CLIENT_SECRET_FILE || undefined;
    read.publicUrl ??= env.XDEV_OPS_PUBLIC_URL || undefined;
    read.oidcScopes ??= env.XDEV_OPS_OIDC_SCOPES || undefined;
    read.breakGlass ??= env.XDEV_OPS_BREAK_GLASS === '1';
    if (!read.oidcClientId) throw new Error('--oidc-issuer needs --oidc-client-id (or XDEV_OPS_OIDC_CLIENT_ID).');
    if (!read.oidcSecretFile && !env.XDEV_OPS_OIDC_CLIENT_SECRET) throw new Error('--oidc-issuer needs --oidc-client-secret-file (or XDEV_OPS_OIDC_CLIENT_SECRET_FILE, or XDEV_OPS_OIDC_CLIENT_SECRET).');
    if (!read.publicUrl) throw new Error('--oidc-issuer needs --public-url (or XDEV_OPS_PUBLIC_URL).');
  }
  return read;
}
const oidcFlags = { '--oidc-issuer': 'oidcIssuer', '--oidc-client-id': 'oidcClientId', '--oidc-client-secret-file': 'oidcSecretFile', '--oidc-scopes': 'oidcScopes', '--public-url': 'publicUrl' };

/** The OIDC settings of createOps() from the options read; the secret is read once, from the file when both are set. */
function oidcOf(read) {
  if (!read.oidcIssuer) return undefined;
  let clientSecret;
  if (read.oidcSecretFile) {
    try {
      clientSecret = readFileSync(read.oidcSecretFile, 'utf8').trim();
    } catch (error) {
      throw new Error(`Cannot read the OIDC client secret file: ${error.code ?? 'unreadable'}.`);
    }
  } else clientSecret = String(process.env.XDEV_OPS_OIDC_CLIENT_SECRET ?? '').trim();
  if (!clientSecret) throw new Error('The OIDC client secret is empty.');
  return { issuer: read.oidcIssuer, clientId: read.oidcClientId, clientSecret, publicUrl: read.publicUrl, scopes: read.oidcScopes, breakGlass: read.breakGlass === true };
}

/** One command makes a backup and one restores it. Neither starts the server, nor makes a data folder where there is none to back up. */
async function moveData([command, file, ...more], dataDir) {
  if (!file || more.length) throw new Error(`Name one file: node server/ops-server.cjs ${command} <file> --data <data folder>.`);
  if (command === 'backup') {
    const { files, bytes, warnings } = await createBackup(dataDir, resolve(file));
    for (const warning of warnings) console.error(warning);
    console.log(`Backup of ${dataDir}: ${files} files, ${(bytes / 1024 ** 2).toFixed(1)} MB before compression, in ${resolve(file)}.\n`
      + 'It holds all of the team’s data, with the hashes of its passwords and machine tokens and the key that signs pushes. Keep it where only the owners of the server can read it.');
    return;
  }
  const { files, made } = await restoreBackup(resolve(file), dataDir);
  console.log(`Restored ${files} files of the backup made ${made} into ${dataDir}. Start the server with --data ${dataDir}.`);
}

async function main(args) {
  // Before the settings of the company sign-in are asked for, which neither command needs.
  if (args[0] === 'backup' || args[0] === 'restore') {
    const { rest, data } = options(args, {});
    return moveData(rest, resolve(data));
  }
  const read = options(args), dataDir = resolve(read.data), found = oidcOf(read);
  // reset-password is no start of the server: it opens no break-glass.
  const oidc = found && read.rest[0] === 'reset-password' ? { ...found, breakGlass: false } : found;
  const ops = createOps({ dataDir, log: console.error, trustProxy: read.trustProxy, pushSubject: read.pushSubject ?? (process.env.XDEV_OPS_PUSH_SUBJECT || undefined), oidc });
  if (oidc?.breakGlass && read.rest[0] !== 'reset-password') console.error('Started with --break-glass: owners whose account is linked may sign in with their password until the next restart.');
  if (read.rest[0] === 'reset-password') {
    const fresh = await ops.resetPassword(String(read.rest[1] ?? '').toLowerCase());
    ops.close();
    console.log(`New password for ${read.rest[1]}: ${fresh}\nChange it after signing in.`);
    return;
  }
  if (read.rest.length && read.rest[0] !== 'serve') throw new Error(`Unknown command ${read.rest[0]}.`);
  const tls = read.cert ? { cert: readFileSync(read.cert), key: readFileSync(read.key) } : undefined;
  const server = tls ? https.createServer(tls, ops.handle) : http.createServer(ops.handle);
  server.requestTimeout = 30_000;
  const stop = () => {
    ops.close();
    server.close(() => process.exit(0));
    setTimeout(() => process.exit(0), 2_000).unref();
  };
  process.on('SIGINT', stop);
  process.on('SIGTERM', stop);
  server.listen(read.port, read.host, () => {
    const { port } = server.address();
    const shown = read.host === '0.0.0.0' || read.host === '::' ? 'localhost' : read.host;
    console.log(`xDev AI operations web: ${tls ? 'https' : 'http'}://${shown}:${port}\nData folder: ${dataDir}`);
    if (!tls && read.host !== '127.0.0.1' && read.host !== 'localhost' && !read.trustProxy) {
      console.log('Passwords and tokens travel unencrypted over http. Use --cert and --key, or a proxy that adds HTTPS, outside a trusted network.');
    }
    if (ops.setupCode()) console.log(`No account yet. Open the address above and create the first admin with this setup code: ${ops.setupCode()}`);
  });
}

if (require.main === module) {
  main(process.argv.slice(2)).catch(error => {
    console.error(error.message);
    process.exit(1);
  });
}

module.exports = { createOps, options };
