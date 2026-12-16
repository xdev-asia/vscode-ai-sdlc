// Sign-in with the company's provider, wired into the operations web (docs/specs/2026-12-11-oidc-sign-in-design.md, parts 1, 3, 4 and 7).
const assert = require('node:assert/strict');
const { createHash, createHmac, generateKeyPairSync, sign } = require('node:crypto');
const { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } = require('node:fs');
const http = require('node:http');
const { tmpdir } = require('node:os');
const { join } = require('node:path');
const { test } = require('node:test');
const { createOps, options } = require('../server/ops-server.cjs');

const clientId = 'xdev-ops', clientSecret = 'the-client-secret-1';
const password = 'correct horse 1';
/** The provider's RSA and EC keys, which it publishes, and one key it never publishes. */
const rsa = generateKeyPairSync('rsa', { modulusLength: 2048 });
const ec = generateKeyPairSync('ec', { namedCurve: 'P-256' });
const hidden = generateKeyPairSync('rsa', { modulusLength: 2048 });
const part = value => Buffer.from(JSON.stringify(value)).toString('base64url');
/** An ID token: RS256 by k1 unless `header` and `key` say otherwise ('rsa', 'ec', 'hidden', 'hmac', 'none'). */
function idToken(claims, { header = { alg: 'RS256', kid: 'k1' }, key = 'rsa' } = {}) {
  const unsigned = `${part(header)}.${part(claims)}`, data = Buffer.from(unsigned);
  const signature = key === 'none' ? Buffer.alloc(0)
    : key === 'hmac' ? createHmac('sha256', clientSecret).update(data).digest()
      : key === 'ec' ? sign('sha256', data, { key: ec.privateKey, dsaEncoding: 'ieee-p1363' })
        : sign('sha256', data, (key === 'hidden' ? hidden : rsa).privateKey);
  return `${unsigned}.${signature.toString('base64url')}`;
}
const published = () => [
  { ...rsa.publicKey.export({ format: 'jwk' }), kid: 'k1', alg: 'RS256', use: 'sig' },
  { ...ec.publicKey.export({ format: 'jwk' }), kid: 'k2', alg: 'ES256', use: 'sig' }
];

/**
 * A stand-in provider: discovery, keys, and a token endpoint that checks the client and PKCE and signs the claims the
 * test set. Failures on demand: `down` (discovery and keys answer 503), `discovery` (fields over the document),
 * `tokenStatus`, `header` and `key` of the next token.
 */
async function fakeProvider(t, clock) {
  const state = { claims: {}, challenge: undefined, tokens: 0, jwks: 0, discoveries: 0 };
  let origin;
  const server = http.createServer((req, res) => {
    const chunks = [];
    req.on('data', chunk => chunks.push(chunk));
    req.on('end', () => {
      const json = (status, value) => res.writeHead(status, { 'content-type': 'application/json' }).end(JSON.stringify(value));
      if (state.down && req.url !== '/token') return json(503, {});
      if (req.url === '/realms/x/.well-known/openid-configuration') {
        state.discoveries++;
        return json(200, {
          issuer: `${origin}/realms/x`, authorization_endpoint: `${origin}/realms/x/auth`, token_endpoint: `${origin}/token`, jwks_uri: `${origin}/jwks`,
          response_types_supported: ['code'], code_challenge_methods_supported: ['S256'], ...state.discovery
        });
      }
      if (req.url === '/jwks') {
        state.jwks++;
        return json(200, { keys: published() });
      }
      if (req.url === '/token') {
        state.tokens++;
        const form = new URLSearchParams(Buffer.concat(chunks).toString('utf8'));
        const basic = `Basic ${Buffer.from(`${clientId}:${clientSecret}`).toString('base64')}`;
        if (req.headers.authorization !== basic) return json(401, { error: 'invalid_client' });
        if (createHash('sha256').update(form.get('code_verifier') ?? '').digest('base64url') !== state.challenge) return json(400, { error: 'invalid_grant' });
        if (state.tokenStatus) return json(state.tokenStatus, { error: 'invalid_grant' });
        const sec = Math.floor(clock.now / 1000);
        const claims = { iss: `${origin}/realms/x`, aud: clientId, iat: sec, exp: sec + 300, nonce: state.nonce, auth_time: sec, ...state.claims };
        for (const [name, value] of Object.entries(claims)) if (value === undefined) delete claims[name];
        return json(200, { id_token: idToken(claims, { ...(state.header ? { header: state.header } : {}), key: state.key }) });
      }
      res.writeHead(404).end();
    });
  });
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
  t.after(() => new Promise(resolve => { server.closeAllConnections(); server.close(resolve); }));
  origin = `http://127.0.0.1:${server.address().port}`;
  return { state, issuer: `${origin}/realms/x`, origin };
}

/** One call over node:http, so the test can name the Host; redirects are not followed. */
function call(port, path, { method = 'GET', headers = {}, body } = {}) {
  return new Promise((resolve, reject) => {
    const data = body === undefined ? undefined : JSON.stringify(body);
    // agent: false: a new connection each call, so a keep-alive socket the server has just closed is never reused under load.
    const req = http.request({ host: '127.0.0.1', port, path, method, agent: false, headers: { 'X-Requested-With': 'xdev-ops', ...(data ? { 'Content-Type': 'application/json' } : {}), ...headers } }, res => {
      const chunks = [];
      res.on('data', chunk => chunks.push(chunk));
      res.on('end', () => {
        const text = Buffer.concat(chunks).toString('utf8');
        let json = null;
        try { json = JSON.parse(text); } catch { /* not JSON */ }
        resolve({ status: res.statusCode, headers: res.headers, data: json, cookies: [].concat(res.headers['set-cookie'] ?? []) });
      });
    });
    req.on('error', reject);
    req.end(data);
  });
}

/** The operations web with OIDC on (or off without `publicUrl`), its own data folder, and a clock that the provider shares. */
async function serve(t, { publicUrl, host, oidc = true, breakGlass = false, accessCaps } = {}) {
  const clock = { now: Date.now() };
  const provider = await fakeProvider(t, clock);
  const dataDir = mkdtempSync(join(tmpdir(), 'xdev-ops-oidc-'));
  let handle;
  const server = http.createServer((req, res) => handle(req, res));
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
  const port = server.address().port, url = publicUrl ?? `http://127.0.0.1:${port}`;
  const lines = [];
  const start = () => createOps({
    dataDir, scryptN: 1024, log: line => lines.push(String(line)), now: () => clock.now, accessCaps,
    ...(oidc ? { oidc: { issuer: provider.issuer, clientId, clientSecret, publicUrl: url, breakGlass } } : {})
  });
  let ops = start();
  handle = ops.handle;
  /**
   * Stops the server and starts it again on the same data folder; `change(users)` may edit users.json in between, and
   * deletes the file when it answers `null`.
   */
  const restart = change => {
    ops.close();
    if (change) {
      const file = join(dataDir, 'users.json'), saved = existsSync(file) ? JSON.parse(readFileSync(file, 'utf8')) : {};
      if (change(saved) === null) rmSync(file);
      else writeFileSync(file, JSON.stringify(saved));
    }
    ops = start();
    handle = ops.handle;
    site.ops = ops;
    return ops;
  };
  t.after(async () => {
    // The secret: over every test of this file no log line holds the client secret, a code or an ID token.
    assert.ok(lines.every(line => !line.includes(clientSecret) && !line.includes('code=') && !line.includes('eyJ')), lines.join('\n'));
    ops.close();
    server.closeAllConnections();
    await new Promise(resolve => server.close(resolve));
    rmSync(dataDir, { recursive: true, force: true });
  });
  const hostHeader = host ?? `127.0.0.1:${port}`;
  /** A browser: keeps every cookie by name. */
  const browser = () => {
    const jar = new Map();
    const go = async (path, body, method) => {
      const cookie = [...jar].map(([name, value]) => `${name}=${value}`).join('; ');
      const answer = await call(port, path, { method: method ?? (body ? 'POST' : 'GET'), body, headers: { Host: hostHeader, ...(cookie ? { Cookie: cookie } : {}) } });
      for (const line of answer.cookies) {
        const [pair] = line.split(';'), [name, value] = pair.split('=');
        if (value) jar.set(name, value);
        else jar.delete(name);
      }
      return answer;
    };
    go.jar = jar;
    return go;
  };
  /** Signs in at the provider as `claims` say: /auth/login, then the callback as the provider's redirect would make it. */
  const signIn = async (page, claims, path = '/auth/login?return=%2F', { query = '' } = {}) => {
    const start = await page(path);
    assert.equal(start.status, 302, JSON.stringify(start.data));
    const location = new URL(start.headers.location);
    provider.state.challenge = location.searchParams.get('code_challenge');
    provider.state.nonce = location.searchParams.get('nonce');
    provider.state.claims = claims;
    const back = await page(`/auth/callback?code=c-1&state=${encodeURIComponent(location.searchParams.get('state'))}${query}`);
    return { start, location, back };
  };
  const owner = browser();
  const setup = async () => assert.equal((await owner('/api/setup', { code: site.ops.setupCode(), username: 'admin', name: 'Quản trị', password })).status, 200);
  /** The security entries an owner sees, of one `what`. */
  const entries = async (query = 'kind=security') => (await owner(`/api/access?${query}`)).data.entries;
  const site = { ops, port, clock, provider, browser, signIn, owner, setup, lines, restart, entries, dataDir, call: (path, init) => call(port, path, { ...init, headers: { Host: hostHeader, ...init?.headers } }) };
  return site;
}

/** The reasons of the failed sign-ins without a session the record holds, merged or not. */
const refusedReasons = list => new Set(list.filter(entry => entry.what === 'signin' && entry.ok === false).flatMap(entry => [entry.reason, ...(entry.reasons ?? [])]).filter(Boolean));
const sec = clock => Math.floor(clock.now / 1000);

/** Runs `body` with every XDEV_OPS_OIDC_* variable (and the public URL and break-glass) removed from the environment (T4). */
function withoutOidcEnv(body, set = {}) {
  const names = Object.keys(process.env).filter(name => name.startsWith('XDEV_OPS_OIDC_') || name === 'XDEV_OPS_PUBLIC_URL' || name === 'XDEV_OPS_BREAK_GLASS');
  const kept = Object.fromEntries(names.map(name => [name, process.env[name]]));
  for (const name of names) delete process.env[name];
  Object.assign(process.env, set);
  try { return body(); } finally {
    for (const name of Object.keys(set)) delete process.env[name];
    Object.assign(process.env, kept);
  }
}

test('options: an issuer without a client id stops with a message that names --oidc-client-id; the environment is cleared for the test', () => withoutOidcEnv(() => {
  assert.throws(() => options(['--oidc-issuer', 'https://id.example.test/realms/x']), /--oidc-client-id/);
  assert.throws(() => options(['--oidc-issuer', 'https://id.example.test/realms/x', '--oidc-client-id', 'x']), /--oidc-client-secret-file/);
  assert.equal(options([]).oidcIssuer, undefined);
  // The variables do what the flags do.
  const read = withoutOidcEnv(() => options([]), {
    XDEV_OPS_OIDC_ISSUER: 'https://id.example.test/realms/x', XDEV_OPS_OIDC_CLIENT_ID: 'xdev-ops', XDEV_OPS_OIDC_CLIENT_SECRET_FILE: '/secrets/oidc/client-secret',
    XDEV_OPS_PUBLIC_URL: 'https://ops.example.test', XDEV_OPS_BREAK_GLASS: '1'
  });
  assert.deepEqual([read.oidcIssuer, read.oidcClientId, read.oidcSecretFile, read.publicUrl, read.breakGlass], ['https://id.example.test/realms/x', 'xdev-ops', '/secrets/oidc/client-secret', 'https://ops.example.test', true]);
}));

test('off: /auth/login answers 404 and /api/session says nothing of OIDC', async t => {
  const site = await serve(t, { oidc: false });
  const page = site.browser();
  assert.equal((await page('/auth/login')).status, 404);
  const session = await page('/api/session');
  assert.deepEqual(session.data, { user: null, setup: true });
  await site.setup();
  assert.deepEqual(site.owner.jar.has('xdev_ops'), true, 'the cookie is xdev_ops as today');
});

test('the happy path: a first sign-in waits, an Admin adds the person, and the page opens', async t => {
  const site = await serve(t);
  const page = site.browser();
  // Before the owner exists a sign-in makes no account, and setup still works.
  assert.equal((await site.signIn(page, { sub: 'linh-1', email: 'linh@corp.vn', email_verified: true, name: 'Linh Trần' })).back.headers.location, '/?signin=setup');
  assert.equal((await page('/api/session')).data.oidc, true);
  await site.setup();

  const { location, start, back } = await site.signIn(page, { sub: 'linh-1', email: 'linh@corp.vn', email_verified: true, name: 'Linh Trần' }, `/auth/login?return=${encodeURIComponent('/?connect=ABCD-EFGH')}`);
  for (const [name, value] of [['response_type', 'code'], ['client_id', clientId], ['redirect_uri', `http://127.0.0.1:${site.port}/auth/callback`], ['scope', 'openid email profile'], ['code_challenge_method', 'S256']]) {
    assert.equal(location.searchParams.get(name), value, name);
  }
  assert.ok(location.searchParams.get('state') && location.searchParams.get('nonce'));
  assert.match(start.cookies[0], /^xdev_ops_login=[^;]+; Path=\/; HttpOnly; SameSite=Lax; Max-Age=600$/);
  assert.equal(back.status, 303);
  assert.equal(back.headers.location, '/?connect=ABCD-EFGH');
  assert.ok(back.cookies.some(line => /^xdev_ops=[^;]+; Path=\/; HttpOnly; SameSite=Strict; Max-Age=86400$/.test(line)), back.cookies.join(' | '));
  assert.ok(back.cookies.some(line => /^xdev_ops_login=; .*Max-Age=0/.test(line)), 'the transaction cookie is cleared');

  const session = await page('/api/session');
  assert.equal(session.data.user.via, 'oidc');
  assert.equal(session.data.waiting, true);
  assert.equal(session.data.user.username, 'linh');
  assert.equal((await page('/api/state')).status, 403);
  assert.equal((await page('/api/push/key')).status, 403);
  assert.equal((await page('/api/connect/request?code=ABCD-EFGH')).status, 403);
  assert.equal((await page('/api/password', { current: 'x', next: 'yyyyyyyyyyyy' })).status, 403);

  const admin = await site.owner('/api/admin');
  assert.deepEqual(admin.data.waiting.map(item => [item.username, item.email, item.verified]), [['linh', 'linh@corp.vn', true]]);
  assert.equal((await site.owner('/api/admin/users', { existing: true, username: 'linh', role: 'Member' })).status, 200);
  assert.equal((await page('/api/state')).status, 200);
  assert.equal((await page('/api/session')).data.waiting, undefined);
  // The secret is in no log line.
  assert.ok(site.lines.every(line => !line.includes(clientSecret)));
});

test('refusals: a transaction is used once, a wrong state and no transaction refuse, and none counts on the address', async t => {
  const site = await serve(t);
  await site.setup();
  const page = site.browser();
  const start = await page('/auth/login');
  const state = new URL(start.headers.location).searchParams.get('state');
  assert.equal((await page('/auth/callback?code=c&state=wrong')).headers.location, '/?signin=expired');
  assert.equal((await page(`/auth/callback?code=c&state=${state}`)).headers.location, '/?signin=expired', 'used once: the wrong state used it up');
  assert.equal((await site.browser()(`/auth/callback?code=c&state=${state}`)).headers.location, '/?signin=expired', 'another browser has no transaction');
  for (let i = 0; i < 40; i++) await site.browser()('/auth/callback?code=c&state=x');
  assert.equal((await site.browser()('/api/login', { username: 'admin', password })).status, 200, 'the owner still signs in from that address');
  // The provider's error, and an old transaction.
  const late = await page('/auth/login');
  site.clock.now += 11 * 60_000;
  assert.equal((await page(`/auth/callback?error=access_denied&state=${new URL(late.headers.location).searchParams.get('state')}`)).headers.location, '/?signin=expired');
});

test('accounts: an Admin adds a person by email without a password, and the first verified sign-in links it', async t => {
  const site = await serve(t);
  await site.setup();
  assert.equal((await site.owner('/api/admin/users', { username: 'khoa', name: 'Khoa', role: 'Member', password })).status, 400, 'no password for a Member');
  assert.equal((await site.owner('/api/admin/users', { name: 'Khoa', role: 'Member', email: 'Khoa@Corp.vn' })).data.user.username, 'khoa');
  assert.equal((await site.owner('/api/admin/users', { name: 'Other', role: 'Member', email: 'khoa@corp.vn' })).status, 409);
  assert.equal((await site.owner('/api/admin/users', { name: 'Kelvin', role: 'Member', email: 'admin@Korp.vn' })).status, 400);

  // "true" as a string links nothing.
  const other = site.browser();
  await site.signIn(other, { sub: 'k-2', email: 'khoa@corp.vn', email_verified: 'true', preferred_username: 'khoa' });
  assert.equal((await other('/api/session')).data.user.username, 'khoa-2');
  assert.equal((await other('/api/session')).data.waiting, true);

  const page = site.browser();
  await site.signIn(page, { sub: 'k-1', email: 'KHOA@corp.vn', email_verified: true });
  const me = await page('/api/session');
  assert.equal(me.data.user.username, 'khoa');
  assert.equal(me.data.waiting, undefined);
  // The provider changes the email: the next sign-in finds the account by sub.
  const again = site.browser();
  await site.signIn(again, { sub: 'k-1', email: 'new@corp.vn', email_verified: true });
  assert.equal((await again('/api/session')).data.user.username, 'khoa');
  const users = await site.owner('/api/admin');
  assert.equal(users.data.users.find(user => user.username === 'khoa').linked.how, 'email');
});

test('accounts: link by hand and locks are for owners; a locked identity is refused after its account is gone', async t => {
  const site = await serve(t);
  await site.setup();
  assert.equal((await site.owner('/api/admin/users', { username: 'an', name: 'An', role: 'Member' })).status, 200);
  const page = site.browser();
  await site.signIn(page, { sub: 'an-1', preferred_username: 'an.nguyen' });
  assert.equal((await page('/api/session')).data.user.username, 'an.nguyen');
  assert.equal((await site.owner('/api/admin/users/an/link', { from: 'an.nguyen' })).status, 200);
  assert.equal((await page('/api/session')).data.user, null, 'the waiting account and its sessions are gone');
  await site.signIn(page, { sub: 'an-1', preferred_username: 'an.nguyen' });
  assert.equal((await page('/api/session')).data.user.username, 'an');

  assert.equal((await site.owner('/api/admin/users/an/lock', {})).status, 200);
  assert.equal((await page('/api/session')).data.user, null);
  assert.equal((await site.owner('/api/admin/users/an', undefined, 'DELETE')).status, 200);
  const back = await site.signIn(site.browser(), { sub: 'an-1' });
  assert.equal(back.back.headers.location, '/?signin=locked');
  const { data } = await site.owner('/api/admin');
  assert.equal(data.locks.length, 1);
  // The deleted name is retired: a new account gets it only with reuse.
  assert.equal((await site.owner('/api/admin/users', { username: 'an', name: 'An', role: 'Member' })).status, 409);
  assert.equal((await site.owner('/api/admin/users', { username: 'an', name: 'An', role: 'Member', reuse: true })).status, 200);
  assert.equal((await site.owner(`/api/admin/locks/${data.locks[0].id}`, undefined, 'DELETE')).status, 200);
});

test('passwords: with OIDC on only an owner signs in with a password; a Member\'s right one gets the same 401', async t => {
  const site = await serve(t);
  await site.setup();
  const page = site.browser();
  const owner = await page('/api/login', { username: 'admin', password });
  assert.equal(owner.status, 200);
  assert.equal(owner.data.user.via, 'password');
  const wrong = await page('/api/login', { username: 'nobody', password });
  assert.equal(wrong.status, 401);
  // The owner links their identity from the password session; their password is then refused while the provider answers.
  const link = await site.signIn(site.owner, { sub: 'owner-1' }, '/auth/login?link=1&return=%2F');
  assert.equal(link.back.headers.location, '/');
  const refused = await site.browser()('/api/login', { username: 'admin', password });
  assert.equal(refused.status, 401);
  assert.deepEqual(refused.data, wrong.data);
  // The identity now opens the owner's account; an OIDC session cannot link, and neither can a browser without a session.
  const oidcPage = site.browser();
  await site.signIn(oidcPage, { sub: 'owner-1' });
  assert.equal((await oidcPage('/api/session')).data.user.username, 'admin');
  assert.equal((await oidcPage('/auth/login?link=1')).headers.location, '/?signin=again');
  assert.equal((await site.browser()('/auth/login?link=1')).headers.location, '/?signin=again');
  // A Member made by an Admin has no password at all: POST /api/password is 403 for an OIDC session of a Member.
  assert.equal((await site.owner('/api/admin/users', { username: 'mai', name: 'Mai', role: 'Member', email: 'mai@corp.vn' })).status, 200);
  const mai = site.browser();
  await site.signIn(mai, { sub: 'mai-1', email: 'mai@corp.vn', email_verified: true });
  assert.equal((await mai('/api/password', { current: password, next: 'another password 1' })).status, 403);
});

test('cookies: over an https public URL they carry __Host- with Secure, and a plain xdev_ops is ignored', async t => {
  const site = await serve(t, { publicUrl: 'https://ops.example.test', host: 'ops.example.test' });
  await site.setup();
  const session = [...site.owner.jar.keys()];
  assert.deepEqual(session, ['__Host-xdev_ops']);
  const start = await site.owner('/auth/login');
  assert.match(start.cookies[0], /^__Host-xdev_ops_login=[^;]+; Path=\/; HttpOnly; SameSite=Lax; Max-Age=600; Secure$/);
  assert.ok(!/Domain/i.test(start.cookies[0]));
  const token = site.owner.jar.get('__Host-xdev_ops');
  const planted = await call(site.port, '/api/session', { headers: { Host: 'ops.example.test', Cookie: `xdev_ops=${token}` } });
  assert.equal(planted.data.user, null);
  // On another host /auth/login first goes to the public URL.
  const elsewhere = await call(site.port, '/auth/login?return=%2F', { headers: { Host: 'other.example.test' } });
  assert.equal(elsewhere.status, 302);
  assert.equal(elsewhere.headers.location, 'https://ops.example.test/auth/login?return=%2F');
});

test('the return path: only a path on the public URL comes back', async t => {
  const site = await serve(t);
  await site.setup();
  const cases = [
    ...['//evil.test', '/%09/evil.test', '/%0a/evil.test', '/%0d/evil.test', '/%20/evil.test', '/%7f', '/\\evil.test', '/a\\b', 'https://evil.test', `/${'a'.repeat(399)}`].map(sent => [sent, '/']),
    ['/?connect=ABCD-EFGH', '/?connect=ABCD-EFGH'], ['/?open=offer/abc&w=1234', '/?open=offer/abc&w=1234']
  ];
  for (const [index, [sent, expected]] of cases.entries()) {
    const page = site.browser();
    const { back } = await site.signIn(page, { sub: `r-${index}` }, `/auth/login?return=${encodeURIComponent(sent)}`);
    assert.equal(back.headers.location, expected, sent);
  }
});

test('passwords (part 5): a Member\'s right and wrong password answer alike and both count; a linked owner\'s works only in break-glass, and every owner is told', async t => {
  const site = await serve(t);
  await site.setup();
  // An owner's account that stops being an owner's keeps its hash while it is not linked.
  assert.equal((await site.owner('/api/admin/users', { username: 'mai', name: 'Mai', role: 'Admin', owner: true, password })).status, 200);
  assert.equal((await site.owner('/api/admin/users/mai', { owner: false, role: 'Member' }, 'PUT')).status, 200);
  assert.equal((await site.owner('/api/admin/users/mai', { password: 'another password 1' }, 'PUT')).status, 400, 'no password for a Member');
  const page = site.browser();
  const right = await page('/api/login', { username: 'mai', password });
  const wrong = await page('/api/login', { username: 'mai', password: 'not the password' });
  assert.equal(right.status, 401);
  assert.deepEqual([right.status, right.data], [wrong.status, wrong.data]);
  for (let i = 0; i < 3; i++) await page('/api/login', { username: 'mai', password });
  assert.equal((await page('/api/login', { username: 'mai', password })).status, 429, 'the right password counted as a wrong one');
  await assert.rejects(site.ops.resetPassword('mai'), /not an owner/);
  // Linking deletes a Member's hash.
  assert.equal((await site.owner('/api/admin/users/mai', { email: 'mai@corp.vn' }, 'PUT')).status, 200);
  const mai = site.browser();
  await site.signIn(mai, { sub: 'mai-1', email: 'mai@corp.vn', email_verified: true });
  const listed = (await site.owner('/api/admin')).data.users.find(user => user.username === 'mai');
  assert.deepEqual([listed.password, listed.linked.how], [false, 'email']);

  // The owner links; the password is then refused while discovery and the keys answer, and works once they fail.
  await site.signIn(site.owner, { sub: 'owner-1' }, '/auth/login?link=1&return=%2F');
  const other = site.browser();
  assert.equal((await other('/api/login', { username: 'admin', password })).status, 401);
  assert.equal((await other('/api/session')).data.breakGlass, false);
  site.provider.state.down = true;
  site.clock.now += 31_000;
  assert.equal((await other('/api/login', { username: 'admin', password })).status, 200, 'break-glass: a fresh fetch failed');
  assert.equal((await site.browser()('/api/session')).data.breakGlass, true);
  const told = (await site.owner('/api/push/pending')).data.events;
  assert.ok(told.some(event => event.kind === 'security' && /Mật khẩu của Quản trị/.test(event.body)), JSON.stringify(told));
  assert.ok(told.some(event => event.kind === 'security' && /không trả lời/.test(event.body)));
  assert.deepEqual((await mai('/api/push/pending')).data.events, [], 'a Member is not told');

  const record = (await site.owner('/api/access?kind=security')).data.entries;
  const refused = record.filter(entry => entry.what === 'signin' && entry.ok === false);
  assert.equal(refused.length, 1, 'failed sign-ins of one address within a minute are one entry');
  assert.equal(refused[0].count, 6);
  assert.equal(refused[0].typed, 'mai');
  assert.deepEqual([...refused[0].reasons].sort(), ['password-not-allowed', 'wrong-password']);
  assert.ok(record.some(entry => entry.what === 'signin' && entry.ok && entry.method === 'password' && entry.user === 'admin'));
  assert.ok(record.some(entry => entry.what === 'signin' && entry.ok && entry.method === 'oidc' && entry.user === 'mai' && entry.ws?.length === 1));
  assert.ok(record.some(entry => entry.what === 'breakglass'));
  assert.ok(record.some(entry => entry.what === 'link' && entry.user === 'mai' && entry.detail.how === 'email'));
  assert.ok(record.some(entry => entry.what === 'link' && entry.user === 'admin' && entry.detail.how === 'owner'));
  // No log line holds the client secret, a code or an ID token.
  assert.ok(site.lines.every(line => !line.includes(clientSecret) && !line.includes('c-1') && !line.includes('eyJ')), site.lines.join('\n'));
});

test('passwords (part 5): a start with breakGlass lets a linked owner in and tells the owners', async t => {
  const site = await serve(t, { breakGlass: true });
  await site.setup();
  await site.signIn(site.owner, { sub: 'owner-1' }, '/auth/login?link=1&return=%2F');
  assert.equal((await site.browser()('/api/login', { username: 'admin', password })).status, 200);
  assert.ok((await site.owner('/api/access?kind=security&what=breakglass')).data.entries.some(entry => entry.detail.why === 'start'));
  assert.ok(site.ops.push.events.some(event => event.kind === 'security' && /Mật khẩu của/.test(event.title)));
});

test('re-check (part 6): /auth/login?again=1 needs a session, asks for a fresh sign-in, and refuses another person or an old auth_time', async t => {
  const site = await serve(t);
  await site.setup();
  assert.equal((await site.browser()('/auth/login?again=1')).headers.location, '/?signin=again');
  assert.equal((await site.owner('/api/admin/users', { username: 'lan', name: 'Lan', role: 'Member', email: 'lan@corp.vn' })).status, 200);
  const page = site.browser();
  await site.signIn(page, { sub: 'lan-1', email: 'lan@corp.vn', email_verified: true });
  site.clock.now += 11 * 60_000;
  const sec = () => Math.floor(site.clock.now / 1000);
  const other = await site.signIn(page, { sub: 'someone-else', auth_time: sec() }, '/auth/login?again=1&return=%2F');
  assert.equal(other.location.searchParams.get('prompt'), 'login');
  assert.equal(other.location.searchParams.get('max_age'), '0');
  assert.equal(other.back.headers.location, '/?signin=again');
  const old = await site.signIn(page, { sub: 'lan-1', auth_time: sec() - 3600 }, '/auth/login?again=1&return=%2F');
  assert.equal(old.back.headers.location, '/?signin=again');
  assert.equal((await page('/api/session')).data.user.username, 'lan', 'the session stays as it was');
  const fresh = await site.signIn(page, { sub: 'lan-1' }, '/auth/login?again=1&return=%2F');
  assert.equal(fresh.back.headers.location, '/');
  assert.ok(!fresh.back.cookies.some(line => /^xdev_ops=[^;]/.test(line)), 'the same session gets the new authAt');
  const rechecks = (await site.owner('/api/access?kind=security&what=recheck')).data.entries;
  // The two refusals within a minute are one entry (S4), with both reasons.
  assert.deepEqual(rechecks.map(entry => `${entry.user}:${entry.ok}`).sort(), ['lan:false', 'lan:true']);
  const refused = rechecks.find(entry => entry.ok === false);
  assert.equal(refused.count, 2);
  assert.equal(refused.reasons.length, 2);
});

test('the record (part 8), OIDC off: reads merge per hour, the roles see their part, the cap drops and tells, paging and the prune', async t => {
  const site = await serve(t, { oidc: false, accessCaps: { nosession: 600 } });
  await site.setup();
  for (let i = 0; i < 3; i++) assert.equal((await site.owner('/api/library')).status, 200);
  const w = (await site.owner('/api/session')).data.workspaces[0].id;
  let entries = (await site.owner('/api/access?kind=read')).data.entries;
  assert.equal(entries.length, 1);
  assert.deepEqual([entries[0].what, entries[0].user, entries[0].via, entries[0].w, entries[0].count], ['library', 'admin', 'web', w, 3]);
  assert.ok(entries[0].from && entries[0].t);
  assert.equal((await site.owner('/api/value.csv?days=30')).status, 200);
  assert.ok((await site.owner('/api/access?kind=read&what=export')).data.entries[0].object.days === 30);

  // A Member sees their own reads; a Viewer gets 403.
  for (const [username, role] of [['binh', 'Member'], ['vy', 'Viewer']]) {
    assert.equal((await site.owner('/api/admin/users', { username, name: username, role, password })).status, 200);
  }
  const binh = site.browser(), vy = site.browser();
  assert.equal((await binh('/api/login', { username: 'binh', password })).status, 200);
  assert.equal((await vy('/api/login', { username: 'vy', password })).status, 200);
  await binh('/api/library');
  entries = (await binh('/api/access')).data.entries;
  assert.deepEqual(entries.map(entry => `${entry.kind}:${entry.user}`), ['read:binh']);
  assert.equal((await vy('/api/access')).status, 403);
  assert.equal((await site.owner('/api/access?kind=read')).data.entries.length, 3);

  // Failed sign-ins of one address within a minute are one entry, none is written while the name is blocked, and
  // above the daily cap they stop; an Admin's change of an account is still written, and `dropped` follows.
  for (let i = 0; i < 6; i++) await site.browser()('/api/login', { username: 'ghost', password: 'wrong password 1' });
  site.clock.now += 61_000;
  await site.browser()('/api/login', { username: 'ghost2', password: 'wrong password 1' });
  assert.equal((await site.owner('/api/admin/users/binh', { role: 'Lead' }, 'PUT')).status, 200);
  site.clock.now += 86_400_000;
  assert.equal((await site.owner('/api/login', { username: 'admin', password })).status, 200);
  const security = (await site.owner('/api/access?kind=security')).data.entries;
  assert.deepEqual(security.filter(entry => entry.what === 'signin' && !entry.ok).map(entry => [entry.typed, entry.count]), [['ghost', 5]]);
  assert.deepEqual(security.find(entry => entry.what === 'account' && entry.user === 'binh' && entry.detail.action === 'changed').detail.role, ['Member', 'Lead']);
  assert.equal(security.find(entry => entry.what === 'dropped').detail.count, 1);

  // Paging: up to 500 entries, then `next` as the `before` of the next page.
  for (let i = 0; i < 505; i++) site.ops.access.add({ kind: 'read', what: 'document', user: 'admin', w, object: { name: `d-${i}` } });
  const first = (await site.owner('/api/access?kind=read&what=document')).data;
  assert.equal(first.entries.length, 500);
  assert.equal(first.more, true);
  const second = (await site.owner(`/api/access?kind=read&what=document&before=${first.next}`)).data;
  assert.deepEqual([second.entries.length, second.more], [5, false]);

  // The prune deletes a month older than 365 days.
  site.clock.now += 400 * 86_400_000;
  assert.ok(site.ops.pruneAccess().length >= 1);
  assert.deepEqual(site.ops.access.files(), []);
});

// --- What a machine sends, as in test/ops-server.test.cjs.
const projectA = 'a'.repeat(16);
function picture(now, extra = {}) {
  return {
    v: 1, extension: '0.38.0', project: { id: projectA, name: 'shop-api' }, planTasks: 0,
    runs: [{
      id: 'run-1', title: 'Add /healthz', status: 'active', state: 'working', step: 0, startedAt: new Date(now - 600_000).toISOString(), branch: 'xdev/squad/run-1',
      steps: [{ role: 'Implement', model: 'opus', effort: 'high', status: 'running', attempts: 1, costUsd: 1, tokens: 100, ms: 1000 }]
    }],
    workflow: { id: 'wf-1', title: 'Readiness', stages: ['Requirements', 'Design'], stage: 1, draft: false, planWaiting: false, runs: ['run-1'], startedAt: new Date(now - 900_000).toISOString() },
    accounts: [], audit: [],
    ...extra
  };
}
const live = now => [{ run: 'run-1', step: 0, role: 'Implement', since: now - 300_000, counts: { reads: 1, edits: 0, commands: 0, problems: 0 }, items: [{ n: 1, kind: 'read', text: 'src/a.ts', time: now - 1000 }] }];
const offerOf = (digit, kind, extra = {}) => ({
  id: digit.repeat(16), kind, title: 'Add /healthz', seal: digit.repeat(64),
  ...(kind === 'stage' ? { workflow: 'wf-1', shown: { stage: { name: 'Design', index: 1, draft: '# Design draft' } } }
    : kind === 'step' ? { run: 'run-1', shown: { step: { role: 'Review', title: 'Review it', index: 1, count: 2 } } }
      : { run: 'run-1', shown: { trees: [{ repo: '.', branch: 'xdev/squad/run-1', files: 2 }] } }),
  ...extra
});
/** A machine of `owner` issued by the owner of the site, and a function that calls the server with its token. */
async function machineOf(site, owner, query = '') {
  const { data } = await site.owner(`/api/admin/machines${query}`, { label: `${owner}-pc`, owner });
  assert.ok(data.token, JSON.stringify(data));
  return (path, body) => site.call(path, { method: body ? 'POST' : 'GET', body, headers: { Authorization: `Bearer ${data.token}` } });
}
const newest = list => list.reduce((best, entry) => (!best || entry.t >= best.t ? entry : best), undefined);

test('each refusal: no session, one signin entry with the exact reason, and 303 to /?signin=<reason>', { timeout: 120_000 }, async t => {
  const site = await serve(t);
  await site.setup();
  const { provider, clock } = site, state = provider.state;
  const failed = async () => (await site.entries()).filter(entry => entry.what === 'signin' && entry.ok === false);
  /** Each case in its own minute, so it is its own merged entry. */
  const refused = async (name, run, signin, reasons) => {
    clock.now += 61_000;
    const before = (await failed()).length;
    const back = await run();
    assert.equal(back.headers.location, `/?signin=${signin}`, name);
    assert.ok(!back.cookies.some(line => /^xdev_ops=[^;]/.test(line)), `${name}: no session cookie`);
    const list = await failed(), entry = newest(list);
    assert.equal(list.length, before + 1, `${name}: one entry`);
    assert.equal(entry.user, undefined, name);
    // The record keeps 32 characters of a reason.
    assert.ok([].concat(reasons).some(reason => [entry.reason, ...(entry.reasons ?? [])].includes(reason.slice(0, 32))), `${name}: ${JSON.stringify(entry)}`);
  };
  const token = (name, signin, reason, { claims = {}, header, key, query = '', tokenStatus } = {}) => refused(name, async () => {
    Object.assign(state, { header, key, tokenStatus });
    const page = site.browser();
    try {
      const { back } = await site.signIn(page, { sub: `r-${name}`, ...(typeof claims === 'function' ? claims() : claims) }, undefined, { query });
      assert.equal((await page('/api/session')).data.user, null, `${name}: no session`);
      return back;
    } finally {
      Object.assign(state, { header: undefined, key: undefined, tokenStatus: undefined });
    }
  }, signin, reason);
  const unpublished = { ...hidden.publicKey.export({ format: 'jwk' }), kid: 'k1' };

  await refused('no transaction (another browser)', () => site.browser()('/auth/callback?code=c&state=x'), 'expired', 'no transaction');
  const page = site.browser(), first = new URL((await page('/auth/login')).headers.location).searchParams.get('state');
  await refused('a wrong state', () => page('/auth/callback?code=c&state=wrong'), 'expired', 'state');
  await refused('a transaction used twice', () => page(`/auth/callback?code=c&state=${first}`), 'expired', 'no transaction');
  const late = new URL((await page('/auth/login')).headers.location).searchParams.get('state');
  clock.now += 10 * 60_000;
  await refused('a transaction older than 10 minutes', () => page(`/auth/callback?code=c&state=${late}`), 'expired', 'transaction older than 10 minutes');
  await token('a wrong iss parameter', 'token', 'iss parameter', { query: `&iss=${encodeURIComponent('https://evil.test/realms/x')}` });
  await token('the provider\'s error', 'provider', 'provider error access_denied', { query: '&error=access_denied' });
  await token('a token endpoint that answers 400', 'token', 'token', { tokenStatus: 400 });
  await token('a wrong nonce', 'token', 'nonce', { claims: { nonce: 'another nonce' } });
  await token('a signature by the unpublished key', 'token', 'signature', { key: 'hidden' });
  await token('alg none', 'token', ['algorithm', 'token'], { header: { alg: 'none' }, key: 'none' });
  await token('HS256', 'token', 'algorithm', { header: { alg: 'HS256', kid: 'k1' }, key: 'hmac' });
  await token('a header with crit', 'token', 'header', { header: { alg: 'RS256', kid: 'k1', crit: ['exp'] } });
  await token('jku names the unpublished key', 'token', ['signature', 'key'], { header: { alg: 'RS256', jku: `${provider.origin}/hidden.json` }, key: 'hidden' });
  await token('jwk is the unpublished key', 'token', ['signature', 'key'], { header: { alg: 'RS256', jwk: unpublished }, key: 'hidden' });
  await token('a kty that does not fit', 'token', 'key', { header: { alg: 'ES256', kid: 'k1' }, key: 'ec' });
  await token('an alg that does not fit', 'token', 'key', { header: { alg: 'PS256', kid: 'k1' } });
  const asked = state.jwks;
  await token('an unknown kid', 'token', 'key', { header: { alg: 'RS256', kid: 'k9' } });
  assert.equal(state.jwks, asked + 1, 'an unknown kid asks for the keys once more');
  await token('an aud of another client', 'token', 'audience', { claims: { aud: 'another-client' } });
  await token('a list aud without azp', 'token', 'audience', { claims: { aud: [clientId, 'another-client'] } });
  await token('another iss', 'token', 'issuer', { claims: { iss: 'https://other.test/realms/x' } });
  await token('an exp two minutes past', 'token', 'expired', { claims: () => ({ iat: sec(clock) - 200, auth_time: sec(clock) - 200, exp: sec(clock) - 120 }) });
  await token('an iat two minutes ahead', 'token', 'issued', { claims: () => ({ iat: sec(clock) + 120, exp: sec(clock) + 400 }) });

  // The EC key the provider publishes signs in.
  state.header = { alg: 'ES256', kid: 'k2' };
  state.key = 'ec';
  const ecPage = site.browser();
  assert.equal((await site.signIn(ecPage, { sub: 'ec-1', preferred_username: 'eve' })).back.headers.location, '/');
  Object.assign(state, { header: undefined, key: undefined });
  assert.equal((await ecPage('/api/session')).data.user.username, 'eve');

  // A locked identity.
  assert.equal((await site.owner('/api/admin/users/eve/lock', {})).status, 200);
  await refused('a locked identity', async () => (await site.signIn(site.browser(), { sub: 'ec-1' })).back, 'locked', 'identity on the lock list');

  // A full waiting list: 500 waiting accounts from an older start.
  site.restart(saved => {
    for (let i = saved.users.filter(user => !user.owner && !Object.keys(user.spaces).length).length; i < 500; i++) {
      saved.users.push({ username: `w-${i}`, name: `W ${i}`, created: clock.now, lastLogin: clock.now, spaces: {}, owner: false, oidc: { iss: provider.issuer, sub: `w-${i}` } });
    }
  });
  assert.equal((await site.owner('/api/login', { username: 'admin', password })).status, 200);
  await refused('a full waiting list', async () => (await site.signIn(site.browser(), { sub: 'one-more' })).back, 'full', 'the waiting list is full');
  assert.ok(site.lines.every(line => !line.includes(clientSecret) && !line.includes('eyJ')), 'the secret and the tokens are in no log line');
});

test('each refusal: a discovery that names another issuer, or another origin for the token endpoint or the keys, refuses; a missing iss when discovery advertises it refuses', async t => {
  for (const [field, value] of [['issuer', 'http://127.0.0.1:1/realms/x'], ['token_endpoint', 'http://127.0.0.1:1/token'], ['jwks_uri', 'http://127.0.0.1:1/jwks']]) {
    const site = await serve(t);
    await site.setup();
    site.provider.state.discovery = { [field]: value };
    const start = await site.browser()('/auth/login');
    assert.equal(start.headers.location, '/?signin=provider', field);
    assert.ok(refusedReasons(await site.entries()).has('discovery'), field);
  }
  const site = await serve(t);
  await site.setup();
  site.provider.state.discovery = { authorization_response_iss_parameter_supported: true };
  const page = site.browser();
  assert.equal((await site.signIn(page, { sub: 'i-1' })).back.headers.location, '/?signin=token');
  assert.ok(refusedReasons(await site.entries()).has('iss parameter'));
  assert.equal((await site.signIn(page, { sub: 'i-1' }, undefined, { query: `&iss=${encodeURIComponent(site.provider.issuer)}` })).back.headers.location, '/');
});

test('callback and the address: 40 refusals leave the machine and the owner\'s password working; 1,100 transactions drop the oldest', { timeout: 120_000 }, async t => {
  const site = await serve(t);
  await site.setup();
  const machine = await machineOf(site, 'admin');
  for (let i = 0; i < 40; i++) assert.equal((await site.browser()('/auth/callback?code=c&state=x')).status, 303);
  assert.equal((await machine('/api/ingest')).status, 200, 'the machine of that address still sends');
  assert.equal((await site.browser()('/api/login', { username: 'admin', password })).status, 200);

  const early = site.browser(), started = new URL((await early('/auth/login')).headers.location);
  const flood = site.browser();
  for (let i = 0; i < 1100; i++) await flood('/auth/login');
  Object.assign(site.provider.state, { challenge: started.searchParams.get('code_challenge'), nonce: started.searchParams.get('nonce'), claims: { sub: 'early-1' } });
  assert.equal((await early(`/auth/callback?code=c-1&state=${started.searchParams.get('state')}`)).headers.location, '/?signin=expired', 'the oldest was dropped');
  const later = site.browser();
  assert.equal((await site.signIn(later, { sub: 'late-1', preferred_username: 'late' })).back.headers.location, '/');
  assert.equal((await later('/api/session')).data.user.username, 'late');
});

test('setup: a waiting account left from an older start does not stop setup, and a sign-in before it makes no account', async t => {
  const site = await serve(t);
  const page = site.browser();
  assert.equal((await site.signIn(page, { sub: 's-1' })).back.headers.location, '/?signin=setup');
  assert.ok(refusedReasons(await (async () => { await site.setup(); return site.entries(); })()).has('no owner yet'));
  // Again, on a server whose data holds a waiting account and no owner.
  const other = await serve(t);
  other.restart(saved => {
    saved.users = [{ username: 'old', name: 'Old', created: other.clock.now, spaces: {}, owner: false, oidc: { iss: other.provider.issuer, sub: 'old-1' } }];
  });
  assert.equal((await other.browser()('/api/session')).data.setup, true);
  await other.setup();
  assert.equal((await other.owner('/api/admin')).data.waiting.map(user => user.username).join(), 'old');
});

test('setup with OIDC off: names in the stored data without users.json are retired, and setup still takes the old admin name (A2)', async t => {
  const site = await serve(t, { oidc: false });
  await site.setup();
  assert.equal((await site.owner('/api/admin/users', { username: 'linh', name: 'Linh', role: 'Member', password })).status, 200);
  const machine = await machineOf(site, 'admin'), linhs = await machineOf(site, 'linh');
  assert.equal((await machine('/api/ingest', picture(site.clock.now))).status, 200);
  assert.equal((await linhs('/api/ingest', picture(site.clock.now, { project: { id: 'b'.repeat(16), name: 'linh-api' } }))).status, 200);
  site.restart(() => null);
  assert.equal((await site.browser()('/api/session')).data.setup, true);
  site.owner.jar.clear();
  await site.setup();
  assert.equal((await site.owner('/api/session')).data.user.username, 'admin');
  // T2: another name from the old data is given only on purpose.
  const again = { username: 'linh', name: 'Linh', role: 'Member', password };
  const refused = await site.owner('/api/admin/users', again);
  assert.equal(refused.status, 409, JSON.stringify(refused.data));
  assert.match(refused.data.error, /đã xoá/);
  assert.equal((await site.owner('/api/admin/users', { ...again, reuse: true })).status, 200);
});

test('re-check: 11 minutes after the sign-in a merge gets 401 reauth and a step does not; a fresh callback lets the merge through; authAt is the earlier of auth_time and iat; 30 s of skew pass', async t => {
  const site = await serve(t);
  await site.setup();
  const { clock } = site;
  // Skew: an exp 30 seconds past and an iat 30 seconds ahead are accepted.
  assert.equal((await site.signIn(site.browser(), { sub: 'skew-1', iat: sec(clock) - 100, auth_time: sec(clock) - 100, exp: sec(clock) - 30 })).back.headers.location, '/');
  assert.equal((await site.signIn(site.browser(), { sub: 'skew-2', iat: sec(clock) + 30, exp: sec(clock) + 300 })).back.headers.location, '/');

  assert.equal((await site.owner('/api/admin/users', { username: 'lan', name: 'Lan', role: 'Member', email: 'lan@corp.vn' })).status, 200);
  const page = site.browser();
  // auth_time is ahead and iat 9 minutes old: authAt is the iat.
  await site.signIn(page, { sub: 'lan-1', email: 'lan@corp.vn', email_verified: true, iat: sec(clock) - 540, auth_time: sec(clock) + 30 });
  assert.equal((await page('/api/session')).data.user.username, 'lan');
  const machine = await machineOf(site, 'lan');
  clock.now += 2 * 60_000;
  const offers = [offerOf('2', 'step'), offerOf('4', 'merge', { check: { state: 'passed', reasons: [] } })];
  assert.equal((await machine('/api/ingest', picture(clock.now, { offers }))).status, 200);
  const decide = offer => page('/api/decide', { offer: offer.id, seal: offer.seal });
  const merge = await decide(offers[1]);
  assert.equal(merge.status, 401, JSON.stringify(merge.data));
  assert.equal(merge.data.reauth, true);
  assert.equal((await decide(offers[0])).status, 200, 'a step needs no fresh sign-in');
  const fresh = await site.signIn(page, { sub: 'lan-1' }, '/auth/login?again=1&return=%2F%3Fopen%3Doffer%2F4444');
  assert.equal(fresh.back.headers.location, '/?open=offer/4444');
  assert.equal((await decide(offers[1])).status, 200, 'the same session, now fresh');
  assert.ok((await site.entries('kind=security&what=recheck')).some(entry => entry.user === 'lan' && entry.ok === true && entry.method === 'oidc'));
});

test('re-check: a refusal before the callback is a recheck entry of the session\'s account, not a signin without user (A5)', async t => {
  const site = await serve(t);
  await site.setup();
  assert.equal((await site.owner('/auth/login?again=1')).headers.location, '/?signin=again');
  assert.deepEqual((await site.entries('kind=security&what=recheck')).map(entry => [entry.user, entry.ok, entry.reason]), [['admin', false, 'recheck of an account without an identity'.slice(0, 32)]]);

  assert.equal((await site.owner('/api/admin/users', { username: 'lan', name: 'Lan', role: 'Member', email: 'lan@corp.vn' })).status, 200);
  const page = site.browser();
  await site.signIn(page, { sub: 'lan-1', email: 'lan@corp.vn', email_verified: true });
  // A session opened just before the discovery document grows old; then discovery fails.
  site.clock.now += 86_400_000 - 5 * 60_000;
  await site.signIn(page, { sub: 'lan-1' });
  site.clock.now += 6 * 60_000;
  site.provider.state.down = true;
  assert.equal((await page('/auth/login?again=1&return=%2F')).headers.location, '/?signin=provider');
  assert.equal((await site.owner('/api/login', { username: 'admin', password })).status, 200);
  const all = await site.entries();
  assert.ok(all.some(entry => entry.what === 'recheck' && entry.user === 'lan' && entry.ok === false && entry.reason === 'discovery'), JSON.stringify(all));
  assert.ok(!refusedReasons(all).has('discovery'), 'not a signin entry without user');
  assert.ok(!refusedReasons(all).has('recheck of an account without an identity'.slice(0, 32)));
});

test('locks: refused after the account went with its last workspace, after the 90-day prune, and after existing:true and an unlock; unlocking a waiting account\'s identity unlocks it (A3); only owners lock (A4 written)', async t => {
  const site = await serve(t);
  await site.setup();
  const { clock } = site;
  // The account goes with its last workspace; each account removed with it is written, with that workspace in ws.
  const two = (await site.owner('/api/admin/workspaces', { name: 'Two' })).data.workspace.id;
  assert.equal((await site.owner(`/api/admin/users?w=${two}`, { username: 'tu', name: 'Tú', role: 'Member', email: 'tu@corp.vn' })).status, 200);
  await site.signIn(site.browser(), { sub: 'tu-1', email: 'tu@corp.vn', email_verified: true });
  assert.equal((await site.owner('/api/admin/users/tu/lock', {})).status, 200);
  assert.equal((await site.owner(`/api/admin/workspaces/${two}`, undefined, 'DELETE')).status, 200);
  const removed = (await site.entries('kind=security&what=account')).filter(entry => entry.user === 'tu' && entry.detail.action === 'removed');
  assert.equal(removed.length, 1);
  assert.deepEqual([removed[0].ws, removed[0].w, removed[0].by], [[two], two, 'admin']);
  assert.equal((await site.signIn(site.browser(), { sub: 'tu-1' })).back.headers.location, '/?signin=locked');

  // Only an owner locks, unlocks, and links by hand.
  assert.equal((await site.owner('/api/admin/users', { username: 'ad', name: 'Ad', role: 'Admin', email: 'ad@corp.vn' })).status, 200);
  const ad = site.browser();
  await site.signIn(ad, { sub: 'ad-1', email: 'ad@corp.vn', email_verified: true });
  await site.signIn(site.browser(), { sub: 'wa-1', preferred_username: 'wa' });
  assert.equal((await ad('/api/admin/users/wa/lock', {})).status, 403);
  assert.equal((await ad('/api/admin/users/ad/link', { from: 'wa' })).status, 403);
  const lockId = (await site.owner('/api/admin')).data.locks[0].id;
  assert.equal((await ad(`/api/admin/locks/${lockId}`, undefined, 'DELETE')).status, 403);

  // A3: a waiting account whose identity is unlocked signs in again, by either button.
  assert.equal((await site.owner('/api/admin/users/wa/lock', {})).status, 200);
  assert.equal((await site.signIn(site.browser(), { sub: 'wa-1' })).back.headers.location, '/?signin=locked');
  assert.equal((await site.owner('/api/admin/users/wa/lock', undefined, 'DELETE')).status, 200);
  const wa = site.browser();
  assert.equal((await site.signIn(wa, { sub: 'wa-1' })).back.headers.location, '/');
  assert.equal((await wa('/api/session')).data.waiting, true);
  assert.equal((await site.owner('/api/admin/users/wa/lock', {})).status, 200);
  const waLock = (await site.owner('/api/admin')).data.locks.find(lock => lock.name === 'wa');
  assert.equal((await site.owner(`/api/admin/locks/${waLock.id}`, undefined, 'DELETE')).status, 200);
  assert.equal((await site.signIn(site.browser(), { sub: 'wa-1' })).back.headers.location, '/');

  // existing:true and an unlock of the account leave the identity locked; the identity's unlock opens it.
  await site.signIn(site.browser(), { sub: 'ex-1', preferred_username: 'ex' });
  assert.equal((await site.owner('/api/admin/users/ex/lock', {})).status, 200);
  assert.equal((await site.owner('/api/admin/users', { existing: true, username: 'ex', role: 'Member' })).status, 200);
  assert.equal((await site.owner('/api/admin/users/ex', { disabled: false }, 'PUT')).status, 200);
  assert.equal((await site.signIn(site.browser(), { sub: 'ex-1' })).back.headers.location, '/?signin=locked');

  // After the 90-day prune of a waiting account.
  await site.signIn(site.browser(), { sub: 'pr-1', preferred_username: 'pr' });
  assert.equal((await site.owner('/api/admin/users/pr/lock', {})).status, 200);
  clock.now += 91 * 86_400_000;
  site.ops.pruneWaiting();
  assert.equal((await site.owner('/api/login', { username: 'admin', password })).status, 200);
  const after = (await site.owner('/api/admin')).data;
  assert.ok(!after.waiting.some(user => user.username === 'pr'), 'the prune removed the waiting account');
  assert.ok(after.locks.some(lock => lock.name === 'pr'), 'its identity stays locked');
  assert.equal((await site.signIn(site.browser(), { sub: 'pr-1' })).back.headers.location, '/?signin=locked');
});

test('linking: unverified and Kelvin emails link nothing, an owner\'s email is not linked, a waiting person\'s email is refused, Là tài khoản… is refused from a settled, owner\'s or locked account, and Bỏ liên kết ends sessions', async t => {
  const site = await serve(t);
  await site.setup();
  assert.equal((await site.owner('/api/admin/users', { username: 'boss', name: 'Boss', role: 'Admin', owner: true, password, email: 'boss@corp.vn' })).status, 200);
  assert.equal((await site.owner('/api/admin/users', { username: 'hoa', name: 'Hoa', role: 'Member', email: 'hoa@corp.vn' })).status, 200);
  assert.equal((await site.owner('/api/admin/users', { username: 'kim', name: 'Kim', role: 'Member', email: 'kim@corp.vn' })).status, 200);
  const as = async claims => {
    const page = site.browser();
    await site.signIn(page, claims);
    return { page, me: (await page('/api/session')).data };
  };
  const boss = await as({ sub: 'b-1', email: 'boss@corp.vn', email_verified: true });
  assert.deepEqual([boss.me.user.username !== 'boss', boss.me.waiting], [true, true], 'an owner\'s account is not linked by email');
  const unverified = await as({ sub: 'h-1', email: 'hoa@corp.vn', email_verified: false, preferred_username: 'hoa.t' });
  assert.deepEqual([unverified.me.user.username, unverified.me.waiting], ['hoa.t', true]);
  const kelvin = await as({ sub: 'k-1', email: 'Kim@corp.vn', email_verified: true, preferred_username: 'kim.k' });
  assert.deepEqual([kelvin.me.user.username, kelvin.me.waiting], ['kim.k', true]);
  // The verified email of a waiting person is refused at Thêm người dùng.
  await as({ sub: 'n-1', email: 'nam@corp.vn', email_verified: true });
  assert.equal((await site.owner('/api/admin/users', { name: 'Nam', role: 'Member', email: 'nam@corp.vn' })).status, 409);

  // Là tài khoản…: not from an account in a workspace, an owner's, or a locked one; not onto an owner's.
  assert.equal((await site.owner('/api/admin/users/hoa/link', { from: 'kim' })).status, 400);
  assert.equal((await site.owner('/api/admin/users/hoa/link', { from: 'admin' })).status, 400);
  assert.equal((await site.owner('/api/admin/users/boss/link', { from: 'hoa.t' })).status, 400);
  assert.equal((await site.owner('/api/admin/users/kim.k/lock', {})).status, 200);
  assert.equal((await site.owner('/api/admin/users/kim/link', { from: 'kim.k' })).status, 400);
  assert.equal((await site.owner('/api/admin/users/hoa/link', { from: 'hoa.t' })).status, 200);
  assert.equal((await unverified.page('/api/session')).data.user, null);
  const hoa = await as({ sub: 'h-1' });
  assert.deepEqual([hoa.me.user.username, hoa.me.waiting], ['hoa', undefined]);
  // Bỏ liên kết ends the account's sessions; the account keeps its name.
  assert.equal((await site.owner('/api/admin/users/hoa', { unlink: true }, 'PUT')).status, 200);
  assert.equal((await hoa.page('/api/session')).data.user, null);
  assert.equal((await site.owner('/api/admin')).data.users.find(user => user.username === 'hoa').linked, undefined);
});

test('usernames: made from the provider\'s names, a taken or retired name gets -2, one character falls back to the email', async t => {
  const site = await serve(t);
  await site.setup();
  const nameOf = async claims => {
    const page = site.browser();
    await site.signIn(page, claims);
    return (await page('/api/session')).data.user.username;
  };
  assert.equal(await nameOf({ sub: 'u-1', preferred_username: 'Đức.Nguyễn' }), 'duc.nguyen');
  assert.equal(await nameOf({ sub: 'u-2', preferred_username: 'linh@corp.vn' }), 'linh');
  assert.equal(await nameOf({ sub: 'u-3', preferred_username: 'linh' }), 'linh-2');
  assert.equal(await nameOf({ sub: 'u-4', preferred_username: 'x', email: 'xuan.le@corp.vn' }), 'xuan.le');
  assert.equal((await site.owner('/api/admin/users', { username: 'old', name: 'Old', role: 'Member' })).status, 200);
  assert.equal((await site.owner('/api/admin/users/old', undefined, 'DELETE')).status, 200);
  assert.equal(await nameOf({ sub: 'u-5', preferred_username: 'old' }), 'old-2', 'a retired name is skipped');
});

test('the record: each read kind with user, what, w, p, object, from and t; three reads in an hour are one entry; a machine\'s syncs merge; the draft is read from /api/offer; entries survive a restart', async t => {
  const site = await serve(t, { oidc: false });
  await site.setup();
  const { clock } = site;
  const machine = await machineOf(site, 'admin');
  assert.equal((await machine('/api/ingest', picture(clock.now, { live: live(clock.now), documents: [{ workflow: 'wf-1', name: 'Requirements', text: 'REQ-1' }], offers: [offerOf('3', 'stage')] }))).status, 200);
  assert.equal((await machine('/api/machine/library', { v: 1, project: { id: projectA, name: 'shop-api' }, artifacts: { upsert: [{ name: 'Design', kind: 'markdown', description: 'The design', content: '# Design' }] } })).status, 200);
  assert.equal((await machine(`/api/machine/library?project=${projectA}`)).status, 200);
  assert.equal((await machine(`/api/machine/artifact?project=${projectA}&name=Design`)).status, 200);
  const state = (await site.owner('/api/state')).data;
  const w = (await site.owner('/api/session')).data.workspaces[0].id;
  assert.equal(state.offers.find(offer => offer.kind === 'stage').shown.stage.draft, undefined, 'the draft is not in /api/state');
  const run = state.runs[0].key, workflow = state.workflows[0].key;
  for (let i = 0; i < 3; i++) {
    assert.equal((await site.owner(`/api/document?workflow=${encodeURIComponent(workflow)}&name=Requirements`)).status, 200);
    assert.equal((await site.owner(`/api/log?run=${encodeURIComponent(run)}`)).status, 200);
  }
  assert.equal((await site.owner(`/api/artifact?project=${projectA}&name=Design`)).status, 200);
  assert.equal((await site.owner('/api/library')).status, 200);
  assert.equal((await site.owner('/api/value.csv')).status, 200);
  assert.equal((await site.owner(`/api/offer?id=${'3'.repeat(16)}`)).data.offer.shown.stage.draft, '# Design draft');

  const reads = (await site.owner('/api/access?kind=read')).data.entries;
  const web = what => reads.find(entry => entry.what === what && entry.via === 'web');
  for (const what of ['document', 'log', 'artifact', 'library', 'export', 'draft']) {
    const entry = web(what);
    assert.ok(entry, what);
    assert.deepEqual([entry.user, entry.w, typeof entry.t, Boolean(entry.from), typeof entry.object], ['admin', w, 'number', true, 'object'], what);
    if (what !== 'library' && what !== 'export') assert.equal(entry.p, projectA, what);
  }
  assert.equal(web('document').count, 3);
  assert.equal(web('log').count, 3);
  assert.equal(web('draft').object.offer, '3'.repeat(16));
  const synced = reads.filter(entry => entry.via === 'machine' && entry.what === 'library');
  assert.deepEqual(synced.map(entry => [entry.user, entry.p, entry.count]), [['admin', projectA, 2]]);
  assert.ok(reads.some(entry => entry.via === 'machine' && entry.what === 'artifact' && entry.object.name === 'Design'));
  // With OIDC off, password sign-ins are recorded too.
  assert.ok((await site.entries()).some(entry => entry.what === 'setup' && entry.user === 'admin'));

  site.restart();
  assert.equal((await site.owner('/api/login', { username: 'admin', password })).status, 200);
  assert.equal((await site.owner('/api/access?kind=read')).data.entries.length, reads.length + 0, 'the entries survive a restart');
  assert.ok((await site.entries()).some(entry => entry.what === 'signin' && entry.ok && entry.method === 'password'));
});

test('who sees the record: an Admin their workspace, a Lead its security entries, an Admin of another workspace none of it, owners all', async t => {
  const site = await serve(t, { oidc: false });
  await site.setup();
  const w = (await site.owner('/api/session')).data.workspaces[0].id;
  const two = (await site.owner('/api/admin/workspaces', { name: 'Two' })).data.workspace.id;
  const person = async (username, role, query = '') => {
    assert.equal((await site.owner(`/api/admin/users${query}`, { username, name: username, role, password })).status, 200);
    const page = site.browser();
    assert.equal((await page('/api/login', { username, password })).status, 200);
    return page;
  };
  const ad1 = await person('ad1', 'Admin'), lead = await person('ld', 'Lead'), ad2 = await person('ad2', 'Admin', `?w=${two}`);
  await site.owner('/api/library');
  await site.owner(`/api/library?w=${two}`);
  const ad1Reads = (await ad1('/api/access?kind=read')).data.entries;
  assert.ok(ad1Reads.length >= 1 && ad1Reads.every(entry => entry.w === w), JSON.stringify(ad1Reads));
  const ad2All = (await ad2('/api/access')).data.entries;
  assert.ok(ad2All.every(entry => entry.w === two || entry.ws?.includes(two)), JSON.stringify(ad2All));
  assert.ok(!ad2All.some(entry => entry.user === 'ad1' || entry.user === 'ld'), 'none of W\'s');
  const leadSecurity = (await lead('/api/access?kind=security')).data.entries;
  assert.ok(leadSecurity.some(entry => entry.user === 'ld' && entry.what === 'account'));
  assert.ok(leadSecurity.every(entry => entry.ws?.includes(w) || entry.w === w), JSON.stringify(leadSecurity));
  const all = await site.entries();
  assert.ok(all.some(entry => entry.what === 'workspace' && entry.w === two) && all.some(entry => entry.what === 'setup'), 'an owner sees every workspace and entries without one');
  assert.ok(!(await ad1('/api/access?kind=security')).data.entries.some(entry => entry.what === 'setup'), 'an owner\'s entry without ws is for owners');
});

test('linking (S1, S3): the provider\'s email keeps its case and still collides at Thêm người dùng; a locked account is not linked by email', async t => {
  const site = await serve(t);
  await site.setup();
  assert.equal((await site.owner('/api/admin/users', { username: 'lh', name: 'Lh', role: 'Member', email: 'lh@co.vn' })).status, 200);
  const lh = site.browser();
  await site.signIn(lh, { sub: 'lh-1', email: 'Lh@Co.vn', email_verified: true });
  assert.equal((await lh('/api/session')).data.user.username, 'lh', 'linked by the lower-cased email');
  assert.equal((await site.owner('/api/admin')).data.users.find(user => user.username === 'lh').linked.email, 'Lh@Co.vn', 'kept as the provider wrote it');
  // The same email in another case is the same email.
  assert.equal((await site.owner('/api/admin/users', { username: 'dup', name: 'Dup', role: 'Member', email: 'lh@co.vn' })).status, 409);
  assert.equal((await site.owner('/api/admin/users', { username: 'dup', name: 'Dup', role: 'Member', email: 'LH@CO.VN' })).status, 409);

  // S3: an account that is locked waits for no one: the email links nothing and the person waits.
  assert.equal((await site.owner('/api/admin/users', { username: 'ds', name: 'Ds', role: 'Member', email: 'ds@co.vn' })).status, 200);
  assert.equal((await site.owner('/api/admin/users/ds', { disabled: true }, 'PUT')).status, 200);
  const ds = site.browser();
  await site.signIn(ds, { sub: 'ds-1', email: 'ds@co.vn', email_verified: true, preferred_username: 'ds.new' });
  const me = (await ds('/api/session')).data;
  assert.deepEqual([me.user.username, me.waiting], ['ds.new', true]);
  assert.equal((await site.owner('/api/admin')).data.users.find(user => user.username === 'ds').linked, undefined, 'the locked account got no identity');
});

test('passwords (S2): a wrong password never makes the server ask the provider, a right one of a linked owner does', async t => {
  const site = await serve(t);
  await site.setup();
  await site.signIn(site.owner, { sub: 'owner-1' }, '/auth/login?link=1&return=%2F');
  const other = site.browser(), { state } = site.provider;
  site.clock.now += 60_000;
  const [discoveries, keys] = [state.discoveries, state.jwks];
  assert.equal((await other('/api/login', { username: 'admin', password: 'not the password' })).status, 401);
  assert.deepEqual([state.discoveries, state.jwks], [discoveries, keys], 'a wrong password asked nothing');
  assert.equal((await other('/api/login', { username: 'admin', password })).status, 401);
  assert.ok(state.discoveries > discoveries, 'the right one made the server ask the provider again');
});

test('re-check (S4): refused re-checks of one account within a minute are one entry with a count', async t => {
  const site = await serve(t);
  await site.setup();
  assert.equal((await site.owner('/api/admin/users', { username: 'lan', name: 'Lan', role: 'Member', email: 'lan@corp.vn' })).status, 200);
  const page = site.browser();
  await site.signIn(page, { sub: 'lan-1', email: 'lan@corp.vn', email_verified: true });
  site.clock.now += 86_400_000 - 5 * 60_000;
  await site.signIn(page, { sub: 'lan-1' });
  site.clock.now += 6 * 60_000;
  site.provider.state.down = true;
  for (let i = 0; i < 5; i++) assert.equal((await page('/auth/login?again=1&return=%2F')).headers.location, '/?signin=provider');
  assert.equal((await site.owner('/api/login', { username: 'admin', password })).status, 200);
  const rechecks = (await site.entries('kind=security&what=recheck')).filter(entry => entry.user === 'lan' && entry.ok === false);
  assert.equal(rechecks.length, 1, JSON.stringify(rechecks));
  assert.equal(rechecks[0].count, 5);
  assert.ok(rechecks[0].ws?.length === 1, 'still tied to its workspace');
});

test('the record (S5): the size of the record is for owners, not for an Admin of a workspace', async t => {
  const site = await serve(t, { oidc: false });
  await site.setup();
  assert.equal((await site.owner('/api/admin/users', { username: 'ad', name: 'Ad', role: 'Admin', password })).status, 200);
  const ad = site.browser();
  assert.equal((await ad('/api/login', { username: 'ad', password })).status, 200);
  assert.equal(typeof (await site.owner('/api/access')).data.size, 'number');
  const seen = await ad('/api/access');
  assert.equal(seen.status, 200);
  assert.equal(seen.data.size, undefined);
});

test('usernames (T3): a name only in the stored data is skipped at a first sign-in, and the new account sees none of the old projects', async t => {
  const site = await serve(t);
  await site.setup();
  assert.equal((await site.owner('/api/admin/users', { username: 'old', name: 'Old', role: 'Member' })).status, 200);
  const machine = await machineOf(site, 'old');
  assert.equal((await machine('/api/ingest', picture(site.clock.now))).status, 200);
  assert.ok((await site.owner('/api/state')).data.runs.length >= 1);
  // The account is gone from users.json; its name and its machine are only in the stored data.
  site.restart(saved => { saved.users = saved.users.filter(user => user.username !== 'old'); saved.retired = []; });
  assert.equal((await site.owner('/api/login', { username: 'admin', password })).status, 200, 'sessions do not survive a restart');
  const page = site.browser();
  await site.signIn(page, { sub: 'new-1', preferred_username: 'old' });
  const me = (await page('/api/session')).data;
  assert.deepEqual([me.user.username, me.waiting], ['old-2', true]);
  assert.equal((await page('/api/state')).status, 403);
  assert.equal((await site.owner('/api/admin/users', { existing: true, username: 'old-2', role: 'Member' })).status, 200);
  const state = await page('/api/state');
  assert.equal(state.status, 200);
  assert.equal(state.data.runs.length, 0, 'none of the old account\'s runs');
});

test('accounts (T3): a waiting person is still in no workspace after a restart, and an account linked by email keeps its machines and runs', async t => {
  const site = await serve(t);
  await site.setup();
  await site.signIn(site.browser(), { sub: 'wa-1', preferred_username: 'wa', name: 'Wa' });
  site.restart();
  const saved = JSON.parse(readFileSync(join(site.dataDir, 'users.json'), 'utf8')).users.find(user => user.username === 'wa');
  assert.deepEqual(saved.spaces, {});
  const wa = site.browser();
  await site.signIn(wa, { sub: 'wa-1' });
  const me = (await wa('/api/session')).data;
  assert.deepEqual([me.waiting, me.workspaces], [true, []]);
  assert.equal((await wa('/api/state')).status, 403);
  assert.equal((await wa('/api/push/key')).status, 403);
  assert.equal((await site.owner('/api/login', { username: 'admin', password })).status, 200, 'sessions do not survive a restart');

  // An account with machines and runs, linked by its email, keeps them.
  assert.equal((await site.owner('/api/admin/users', { username: 'tam', name: 'Tâm', role: 'Member', email: 'tam@corp.vn' })).status, 200);
  const machine = await machineOf(site, 'tam');
  assert.equal((await machine('/api/ingest', picture(site.clock.now))).status, 200);
  const tam = site.browser();
  await site.signIn(tam, { sub: 'tam-1', email: 'tam@corp.vn', email_verified: true });
  assert.equal((await tam('/api/session')).data.user.username, 'tam');
  assert.equal((await tam('/api/state')).data.runs.length, 1, 'its run');
  assert.equal((await machine('/api/ingest', picture(site.clock.now))).status, 200, 'its machine still sends');
  const machines = (await site.owner('/api/admin')).data.machines;
  assert.ok(machines.some(item => item.owner === 'tam'), JSON.stringify(machines));
});

test('who sees the record (T3): an Admin who adds an existing account does not see its earlier sign-ins; a Lead sees only the reads of their projects', async t => {
  const site = await serve(t);
  await site.setup();
  const w = (await site.owner('/api/session')).data.workspaces[0].id;
  const two = (await site.owner('/api/admin/workspaces', { name: 'Two' })).data.workspace.id;
  const person = async (username, role, query = '', projects) => {
    assert.equal((await site.owner(`/api/admin/users${query}`, { username, name: username, role, email: `${username}@corp.vn`, ...(projects ? { projects } : {}) })).status, 200);
    const page = site.browser();
    await site.signIn(page, { sub: `${username}-1`, email: `${username}@corp.vn`, email_verified: true });
    assert.equal((await page('/api/session')).data.user.username, username);
    return page;
  };
  const ad2 = await person('ad2', 'Admin', `?w=${two}`);
  await person('ex', 'Member');
  assert.ok((await site.entries()).some(entry => entry.what === 'signin' && entry.user === 'ex' && entry.ws.includes(w)), 'ex signed in while in W');
  assert.equal((await ad2(`/api/admin/users?w=${two}`, { existing: true, username: 'ex', role: 'Member' })).status, 200);
  const seen = (await ad2(`/api/access?kind=security&w=${two}`)).data.entries;
  assert.ok(seen.some(entry => entry.what === 'account' && entry.user === 'ex'), 'the adding is theirs to see');
  assert.ok(!seen.some(entry => entry.what === 'signin' && entry.user === 'ex'), JSON.stringify(seen));

  // A Lead of project A sees the reads of A, and none of B.
  const projectB = 'b'.repeat(16);
  const machine = await machineOf(site, 'admin');
  for (const [project, name] of [[projectA, 'shop-api'], [projectB, 'blog-api']]) {
    assert.equal((await machine('/api/ingest', picture(site.clock.now, { project: { id: project, name }, live: live(site.clock.now) }))).status, 200);
  }
  const lead = await person('ld', 'Lead', '', [projectA]);
  const runs = (await site.owner('/api/state')).data.runs;
  for (const project of [projectA, projectB]) {
    const run = runs.find(item => item.p === project);
    assert.ok(run, project);
    assert.equal((await site.owner(`/api/log?run=${encodeURIComponent(run.key)}`)).status, 200);
  }
  const mine = (await lead('/api/access?kind=read')).data.entries;
  assert.ok(mine.some(entry => entry.what === 'log' && entry.p === projectA), 'the Lead sees the read of A');
  assert.ok(mine.every(entry => entry.p === projectA), JSON.stringify(mine));
  const all = (await site.owner('/api/access?kind=read')).data.entries;
  assert.deepEqual([...new Set(all.filter(entry => entry.what === 'log').map(entry => entry.p))].sort(), [projectA, projectB], 'an owner sees both');
});
