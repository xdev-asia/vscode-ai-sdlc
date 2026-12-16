const assert = require('node:assert/strict');
const { constants, createHmac, generateKeyPairSync, sign } = require('node:crypto');
const http = require('node:http');
const { test } = require('node:test');
const oidc = require('../server/oidc.cjs');
const { usernamePattern } = require('../server/store.cjs');

/* The protocol module of the sign-in with the company's provider (docs/specs/2026-12-11-oidc-sign-in-design.md,
 * parts 2 to 4), on its own: a stand-in provider on 127.0.0.1, and tokens signed here. */

const clientId = 'xdev-ops';
const clientSecret = 'S3cret/with space+&=é';
const T = 1_800_000_000_000;
const sec = T / 1000;

// --- keys: two RSA keys (one published), a small RSA key, an EC P-256 key, an EC P-384 key.
const rsa = generateKeyPairSync('rsa', { modulusLength: 2048 });
const hidden = generateKeyPairSync('rsa', { modulusLength: 2048 });
const small = generateKeyPairSync('rsa', { modulusLength: 1024 });
const ec = generateKeyPairSync('ec', { namedCurve: 'P-256' });
const p384 = generateKeyPairSync('ec', { namedCurve: 'P-384' });
const jwkOf = (pair, extra) => ({ ...pair.publicKey.export({ format: 'jwk' }), ...extra });
/** What the provider publishes. `hidden` is never in it. */
const published = [
  jwkOf(rsa, { kid: 'rsa', use: 'sig' }),
  jwkOf(ec, { kid: 'ec', use: 'sig', alg: 'ES256' }),
  jwkOf(small, { kid: 'small' }),
  jwkOf(rsa, { kid: 'enc', use: 'enc' }),
  jwkOf(rsa, { kid: 'rs512', alg: 'RS512' }),
  jwkOf(p384, { kid: 'p384' })
];
const only = kid => published.filter(key => key.kid === kid);

const part = value => Buffer.from(JSON.stringify(value)).toString('base64url');
/** A JWT. `key` signs it; `alg` picks how; `header` and `claims` are taken whole. */
function jwt(header, claims, key, alg = header.alg) {
  const unsigned = `${part(header)}.${part(claims)}`;
  let signature;
  if (alg === 'RS256') signature = sign('sha256', Buffer.from(unsigned), key);
  else if (alg === 'PS256') signature = sign('sha256', Buffer.from(unsigned), { key, padding: constants.RSA_PKCS1_PSS_PADDING, saltLength: 32 });
  else if (alg === 'ES256') signature = sign('sha256', Buffer.from(unsigned), { key, dsaEncoding: 'ieee-p1363' });
  else if (alg === 'HS256') signature = createHmac('sha256', clientSecret).update(unsigned).digest();
  else signature = Buffer.alloc(0);
  return `${unsigned}.${signature.toString('base64url')}`;
}

const issuer = 'https://id.example.test/realms/x';
const claims = (over = {}) => ({ iss: issuer, aud: clientId, sub: 'user-1', iat: sec - 5, exp: sec + 300, nonce: 'n-1', ...over });
const rs = (over, header = {}, key = rsa.privateKey) => jwt({ alg: 'RS256', kid: 'rsa', ...header }, claims(over), key);
const settings = (over = {}) => ({ keys: published, issuer, clientId, nonce: 'n-1', now: T, ...over });
const check = (token, over) => oidc.verifyIdToken(token, settings(over));
function refused(token, reason, over) {
  assert.throws(() => check(token, over), error => {
    assert.ok(error instanceof oidc.OidcError, `an OidcError, not: ${error.stack}`);
    assert.equal(error.reason, reason, error.message);
    return true;
  });
}

// --- the stand-in provider
async function provider(t, initial = {}) {
  const state = { hits: { discovery: 0, jwks: 0, token: 0, elsewhere: 0 }, requests: [], keys: published, ...initial };
  let origin;
  const document = () => ({
    issuer: `${origin}/realms/x`, authorization_endpoint: `${origin}/realms/x/auth`, token_endpoint: `${origin}/token`, jwks_uri: `${origin}/jwks`,
    response_types_supported: ['code'], code_challenge_methods_supported: ['S256'],
    token_endpoint_auth_methods_supported: ['client_secret_basic', 'client_secret_post'], ...(typeof state.document === 'function' ? state.document(origin) : state.document)
  });
  const server = http.createServer((req, res) => {
    const chunks = [];
    req.on('data', chunk => chunks.push(chunk));
    req.on('end', () => {
      const body = Buffer.concat(chunks).toString('utf8');
      const json = (status, value, headers = {}) => res.writeHead(status, { 'content-type': 'application/json', ...headers }).end(typeof value === 'string' ? value : JSON.stringify(value));
      const behave = (mode, ok) => {
        if (mode === 'hang') return;
        if (mode === 'fail') return json(500, { error: 'boom', error_description: `secret ${clientSecret}` });
        if (mode === 'redirect') return res.writeHead(302, { location: `${origin}/elsewhere` }).end();
        if (mode === 'big') return json(200, `{"keys":[]}${' '.repeat(70_000)}`);
        if (mode === 'chunked') { res.writeHead(200, { 'content-type': 'application/json' }); for (let i = 0; i < 20; i++) res.write(' '.repeat(5000)); return res.end('{}'); }
        if (mode === 'html') return res.writeHead(200).end(`<html>${clientSecret}</html>`);
        return ok();
      };
      if (req.url === '/realms/x/.well-known/openid-configuration') {
        state.hits.discovery++;
        return behave(state.discoveryMode, () => json(200, document()));
      }
      if (req.url === '/jwks') {
        state.hits.jwks++;
        return behave(state.jwksMode, () => json(200, { keys: state.keys }));
      }
      if (req.url === '/token') {
        state.hits.token++;
        state.requests.push({ method: req.method, headers: req.headers, form: Object.fromEntries(new URLSearchParams(body)) });
        if (state.tokenMode) return behave(state.tokenMode, () => {});
        if (state.tokenStatus) return json(state.tokenStatus, state.tokenBody ?? { error: 'invalid_grant', error_description: `bad ${clientSecret}` });
        return json(200, state.tokenBody ?? { id_token: 'a.b.c', access_token: 'at-1', refresh_token: 'rt-1', token_type: 'Bearer' });
      }
      if (req.url === '/elsewhere') state.hits.elsewhere++;
      res.writeHead(404).end();
    });
  });
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
  t.after(() => new Promise(resolve => { server.closeAllConnections(); server.close(resolve); }));
  origin = `http://127.0.0.1:${server.address().port}`;
  const clock = { t: T };
  const lines = [];
  const client = (extra = {}) => new oidc.Provider({ issuer: `${origin}/realms/x`, clientId, clientSecret, now: () => clock.t, log: line => lines.push(line), ...extra });
  return { state, origin, clock, lines, client, issuer: `${origin}/realms/x` };
}
const reason = async (promise, expected) => {
  await assert.rejects(promise, error => {
    assert.ok(error instanceof oidc.OidcError, error.stack);
    assert.equal(error.reason, expected, error.message);
    return true;
  });
};
const noSecret = text => assert.ok(!String(text).includes(clientSecret) && !String(text).includes(encodeURIComponent(clientSecret)) && !String(text).includes(Buffer.from(clientSecret).toString('base64')), `leaked: ${text}`);

// --- discover()
test('discover: reads the document, keeps it 24 hours, refetches after that', async t => {
  const p = await provider(t), c = p.client();
  const found = await c.discover();
  assert.equal(found.issuer, p.issuer);
  assert.equal(found.token_endpoint, `${p.origin}/token`);
  assert.equal(found.jwks_uri, `${p.origin}/jwks`);
  assert.equal(found.authorization_endpoint, `${p.origin}/realms/x/auth`);
  await c.discover();
  p.clock.t += 24 * 3_600_000 - 1;
  await c.discover();
  assert.equal(p.state.hits.discovery, 1);
  p.clock.t += 2;
  await c.discover();
  assert.equal(p.state.hits.discovery, 2);
  assert.equal(c.health().failedAt, 0);
});

test('discover: the issuer must equal the configured one exactly', async t => {
  for (const wrong of [d => `${d}/`, d => `${d}x`, () => 'https://id.example.test/realms/x', d => d.toUpperCase()]) {
    const p = await provider(t, { document: origin => ({ issuer: wrong(`${origin}/realms/x`) }) });
    await reason(p.client().discover(), 'provider');
  }
});

test('discover: the token endpoint and the keys must be on the issuer\'s own origin', async t => {
  const other = origin => ({ localhost: origin.replace('127.0.0.1', 'localhost'), port: origin.replace(/:\d+$/, ':1'), scheme: origin.replace('http:', 'https:') });
  for (const key of ['token_endpoint', 'jwks_uri']) {
    for (const variant of ['localhost', 'port', 'scheme']) {
      const p = await provider(t, { document: origin => ({ [key]: `${other(origin)[variant]}/x` }) });
      await reason(p.client().discover(), 'provider');
    }
  }
  const missing = await provider(t, { document: () => ({ token_endpoint: undefined }) });
  await reason(missing.client().discover(), 'provider');
  const junk = await provider(t, { document: () => ({ jwks_uri: 42 }) });
  await reason(junk.client().discover(), 'provider');
});

test('discover: the authorization endpoint is https, or http on a loopback host', async t => {
  await reason((await provider(t, { document: () => ({ authorization_endpoint: 'http://id.example.test/auth' }) })).client().discover(), 'provider');
  await reason((await provider(t, { document: () => ({ authorization_endpoint: 'javascript:alert(1)' }) })).client().discover(), 'provider');
  await reason((await provider(t, { document: () => ({ authorization_endpoint: undefined }) })).client().discover(), 'provider');
  const good = await provider(t, { document: () => ({ authorization_endpoint: 'https://id.example.test/auth' }) });
  assert.equal((await good.client().discover()).authorization_endpoint, 'https://id.example.test/auth');
});

test('discover: response types must hold code; PKCE methods must hold S256 when given', async t => {
  await reason((await provider(t, { document: () => ({ response_types_supported: ['id_token'] }) })).client().discover(), 'provider');
  await reason((await provider(t, { document: () => ({ response_types_supported: undefined }) })).client().discover(), 'provider');
  await reason((await provider(t, { document: () => ({ code_challenge_methods_supported: ['plain'] }) })).client().discover(), 'provider');
  await (await provider(t, { document: () => ({ code_challenge_methods_supported: ['plain', 'S256'] }) })).client().discover();
  await (await provider(t, { document: () => ({ code_challenge_methods_supported: undefined }) })).client().discover();
});

test('discover: after a failure it asks again at most every 30 seconds, and health holds the time of the failure', async t => {
  const p = await provider(t, { discoveryMode: 'fail' }), c = p.client();
  assert.deepEqual(c.health(), { failedAt: 0 });
  await reason(c.discover(), 'provider');
  assert.equal(p.state.hits.discovery, 1);
  assert.equal(c.health().failedAt, T);
  p.state.discoveryMode = undefined;
  p.clock.t += 29_000;
  await reason(c.discover(), 'provider');
  assert.equal(p.state.hits.discovery, 1, 'no new fetch within 30 s');
  assert.equal(c.health().failedAt, T, 'a refusal from memory is not a fresh fetch');
  p.clock.t += 1_000;
  assert.equal((await c.discover()).issuer, p.issuer);
  assert.equal(p.state.hits.discovery, 2);
  assert.equal(c.health().failedAt, T, 'the time of the last failure stays');
});

test('discover: an answer that fails the checks counts as a failure for health', async t => {
  const p = await provider(t, { document: () => ({ response_types_supported: [] }) }), c = p.client();
  await reason(c.discover(), 'provider');
  assert.equal(c.health().failedAt, T);
});

test('discover: a redirect is not followed, and the answer is limited to 64 KB, and a silent provider times out', async t => {
  const redirect = await provider(t, { discoveryMode: 'redirect' });
  await reason(redirect.client().discover(), 'provider');
  assert.equal(redirect.state.hits.elsewhere, 0);
  await reason((await provider(t, { discoveryMode: 'big' })).client().discover(), 'provider');
  await reason((await provider(t, { discoveryMode: 'chunked' })).client().discover(), 'provider');
  await reason((await provider(t, { discoveryMode: 'html' })).client().discover(), 'provider');
  const silent = await provider(t, { discoveryMode: 'hang' });
  const started = Date.now();
  await reason(silent.client({ timeoutMs: 150 }).discover(), 'provider');
  assert.ok(Date.now() - started < 3000);
});

test('discover: a provider that is down is a failure with the host and no secret in it', async t => {
  const p = await provider(t);
  const dead = http.createServer();
  await new Promise(resolve => dead.listen(0, '127.0.0.1', resolve));
  const port = dead.address().port;
  await new Promise(resolve => dead.close(resolve));
  const down = new oidc.Provider({ issuer: `http://127.0.0.1:${port}/realms/x`, clientId, clientSecret, now: () => T, log: line => p.lines.push(line) });
  await assert.rejects(down.discover(), error => { noSecret(error.message); assert.match(error.message, /127\.0\.0\.1/); return true; });
  assert.ok(p.lines.length > 0 && p.lines.every(line => !line.includes(clientSecret)));
});

// --- keys()
test('keys: kept one hour; an unknown kid fetches again at most once a minute', async t => {
  const p = await provider(t), c = p.client();
  const first = await c.keys();
  assert.deepEqual(first.map(key => key.kid), published.map(key => key.kid));
  await c.keys('rsa');
  assert.equal(p.state.hits.jwks, 1);
  assert.equal((await c.keys('rotated')).length, published.length);
  assert.equal(p.state.hits.jwks, 1, 'within a minute of the last fetch');
  p.clock.t += 60_000;
  p.state.keys = [...published, jwkOf(hidden, { kid: 'rotated' })];
  const rotated = await c.keys('rotated');
  assert.equal(p.state.hits.jwks, 2);
  assert.ok(rotated.some(key => key.kid === 'rotated'));
  await c.keys('rotated');
  await c.keys('nope');
  assert.equal(p.state.hits.jwks, 2, 'a second unknown kid within the minute');
  p.clock.t += 61_000;
  await c.keys('nope');
  assert.equal(p.state.hits.jwks, 3);
  p.clock.t += 3_600_000;
  await c.keys();
  assert.equal(p.state.hits.jwks, 4);
});

test('keys: a failed fresh fetch is health, and a failed refetch keeps the keys that are held', async t => {
  const p = await provider(t, { jwksMode: 'fail' }), c = p.client();
  await reason(c.keys(), 'provider');
  assert.equal(c.health().failedAt, T);
  p.clock.t += 10_000;
  await reason(c.keys(), 'provider');
  assert.equal(p.state.hits.jwks, 1, 'at most every 30 seconds after a failure');
  p.clock.t += 20_000;
  p.state.jwksMode = undefined;
  assert.equal((await c.keys()).length, published.length);
  p.clock.t += 61_000;
  p.state.jwksMode = 'fail';
  assert.equal((await c.keys('unknown')).length, published.length, 'the held keys are returned');
  assert.equal(c.health().failedAt, p.clock.t);
});

test('keys: a redirect, an answer over 64 KB and something that is not a key set are refused', async t => {
  const redirect = await provider(t, { jwksMode: 'redirect' });
  await reason(redirect.client().keys(), 'provider');
  assert.equal(redirect.state.hits.elsewhere, 0);
  await reason((await provider(t, { jwksMode: 'big' })).client().keys(), 'provider');
  await reason((await provider(t, { jwksMode: 'chunked' })).client().keys(), 'provider');
  await reason((await provider(t, { jwksMode: 'html' })).client().keys(), 'provider');
  await reason((await provider(t, { keys: 'nope' })).client().keys(), 'provider');
});

test('keys: when discovery fails the keys fail with it', async t => {
  const p = await provider(t, { discoveryMode: 'fail' });
  await reason(p.client().keys(), 'provider');
  assert.equal(p.state.hits.jwks, 0);
});

// --- exchange()
const callback = 'https://ops.example.test/auth/callback';
const formEncode = value => new URLSearchParams({ v: value }).toString().slice(2);

test('exchange: a form body, client_secret_basic, and only the ID token is read', async t => {
  const p = await provider(t), c = p.client();
  const answer = await c.exchange({ code: 'c0de', verifier: 'v'.repeat(43), redirectUri: callback });
  assert.deepEqual(answer, { idToken: 'a.b.c' });
  const [request] = p.state.requests;
  assert.equal(request.method, 'POST');
  assert.match(request.headers['content-type'], /^application\/x-www-form-urlencoded/);
  assert.equal(request.headers.authorization, `Basic ${Buffer.from(`${formEncode(clientId)}:${formEncode(clientSecret)}`).toString('base64')}`);
  assert.deepEqual(request.form, { grant_type: 'authorization_code', code: 'c0de', redirect_uri: callback, code_verifier: 'v'.repeat(43) });
});

test('exchange: client_secret_post when discovery lists only that', async t => {
  const p = await provider(t, { document: () => ({ token_endpoint_auth_methods_supported: ['client_secret_post'] }) });
  await p.client().exchange({ code: 'c0de', verifier: 'v'.repeat(43), redirectUri: callback });
  const [request] = p.state.requests;
  assert.equal(request.headers.authorization, undefined);
  assert.deepEqual(request.form, { grant_type: 'authorization_code', code: 'c0de', redirect_uri: callback, code_verifier: 'v'.repeat(43), client_id: clientId, client_secret: clientSecret });
  for (const methods of [undefined, ['client_secret_basic'], ['client_secret_post', 'client_secret_basic']]) {
    const other = await provider(t, { document: () => ({ token_endpoint_auth_methods_supported: methods }) });
    await other.client().exchange({ code: 'c', verifier: 'v', redirectUri: callback });
    assert.match(other.state.requests[0].headers.authorization, /^Basic /);
    assert.equal(other.state.requests[0].form.client_secret, undefined);
  }
});

test('exchange: a 400 gives an error with the OAuth code cut to 40 characters, and no body, and no secret', async t => {
  const long = 'invalid_grant_'.repeat(10);
  const p = await provider(t, { tokenStatus: 400, tokenBody: { error: long, error_description: `the secret is ${clientSecret}`, hint: 'BODYTEXT' } }), c = p.client();
  await assert.rejects(c.exchange({ code: 'c0de', verifier: 'v', redirectUri: callback }), error => {
    assert.ok(error instanceof oidc.OidcError);
    assert.equal(error.reason, 'token');
    assert.equal(error.status, 400);
    assert.equal(error.code, long.slice(0, 40));
    assert.ok(error.message.includes(long.slice(0, 40)) && !error.message.includes(long.slice(0, 41)));
    assert.ok(!error.message.includes('BODYTEXT') && !error.message.includes('the secret is'));
    noSecret(error.message);
    noSecret(error.stack);
    return true;
  });
  assert.ok(p.lines.length > 0);
  for (const line of p.lines) { noSecret(line); assert.ok(!line.includes('BODYTEXT') && !line.includes('c0de')); }
  assert.equal(c.health().failedAt, 0, 'the token endpoint does not count for health: anyone can make it answer 400');
});

test('exchange: a body that is not JSON, or a code that is not text, gives no code', async t => {
  for (const body of ['<html>nope</html>', JSON.stringify({ error: { deep: 1 } }), JSON.stringify({ error: 'bad\nline\u0000' })]) {
    const p = await provider(t, { tokenStatus: 400, tokenBody: body });
    await assert.rejects(p.client().exchange({ code: 'c', verifier: 'v', redirectUri: callback }), error => {
      assert.equal(error.status, 400);
      assert.ok(!/[\n\u0000<]/.test(error.message), error.message);
      return true;
    });
  }
});

test('exchange: redirects are not followed, answers over 64 KB are refused, a silent endpoint times out', async t => {
  const redirect = await provider(t, { tokenMode: 'redirect' });
  await assert.rejects(redirect.client().exchange({ code: 'c', verifier: 'v', redirectUri: callback }), error => error instanceof oidc.OidcError);
  assert.equal(redirect.state.hits.elsewhere, 0);
  await assert.rejects((await provider(t, { tokenMode: 'big' })).client().exchange({ code: 'c', verifier: 'v', redirectUri: callback }), error => error instanceof oidc.OidcError);
  await assert.rejects((await provider(t, { tokenMode: 'chunked' })).client().exchange({ code: 'c', verifier: 'v', redirectUri: callback }), error => error instanceof oidc.OidcError);
  const silent = await provider(t, { tokenMode: 'hang' });
  const started = Date.now();
  await assert.rejects(silent.client({ timeoutMs: 150 }).exchange({ code: 'c', verifier: 'v', redirectUri: callback }), error => { noSecret(error.message); return error instanceof oidc.OidcError; });
  assert.ok(Date.now() - started < 3000);
});

test('exchange: a 200 answer without an ID token is refused', async t => {
  for (const tokenBody of [{ access_token: 'at' }, { id_token: '' }, { id_token: 42 }, '[]']) {
    const p = await provider(t, { tokenBody });
    await reason(p.client().exchange({ code: 'c', verifier: 'v', redirectUri: callback }), 'token');
  }
});

test('exchange: a token endpoint on another origin is refused before any secret is sent', async t => {
  const elsewhere = await provider(t);
  const p = await provider(t, { document: () => ({ token_endpoint: `${elsewhere.origin}/token` }) });
  await reason(p.client().exchange({ code: 'c', verifier: 'v', redirectUri: callback }), 'provider');
  assert.equal(elsewhere.state.requests.length, 0);
  assert.equal(p.state.requests.length, 0);
});

test('exchange: when discovery fails the exchange fails and sends nothing', async t => {
  const p = await provider(t, { discoveryMode: 'fail' });
  await assert.rejects(p.client().exchange({ code: 'c', verifier: 'v', redirectUri: callback }), error => { noSecret(error.message); return true; });
  assert.equal(p.state.requests.length, 0);
});

test('the secret is not in what the provider object shows', async t => {
  const p = await provider(t), c = p.client();
  noSecret(JSON.stringify(c));
  noSecret(require('node:util').inspect(c, { depth: 5, showHidden: true }));
  noSecret(Object.keys(c).map(key => String(c[key])).join());
});

test('an issuer must be https, or http on a loopback host', () => {
  const make = value => new oidc.Provider({ issuer: value, clientId, clientSecret });
  for (const bad of ['http://id.example.test/realms/x', 'ftp://id.example.test', 'id.example.test', '', undefined, 'https://user:pw@id.example.test']) assert.throws(() => make(bad), /issuer/i, String(bad));
  for (const good of ['https://id.example.test/realms/x', 'http://localhost:8080/r', 'http://127.0.0.1:8080/r', 'http://[::1]:8080/r']) assert.doesNotThrow(() => make(good), good);
  assert.throws(() => new oidc.Provider({ issuer: 'https://id.example.test', clientId: '', clientSecret }), /client/i);
  assert.throws(() => new oidc.Provider({ issuer: 'https://id.example.test', clientId, clientSecret: '' }), /secret/i);
  assert.throws(() => oidc.secureUrl('http://ops.example.test', '--public-url'), /--public-url/);
  assert.throws(() => oidc.secureUrl('https://ops.example.test/app', '--public-url', { root: true }), /--public-url/);
  assert.equal(oidc.secureUrl('https://ops.example.test/', '--public-url', { root: true }).origin, 'https://ops.example.test');
});

// --- verifyIdToken()
test('verifyIdToken: accepts RS256, PS256 and ES256, and gives the claims', () => {
  const rsaToken = rs();
  const got = check(rsaToken);
  assert.equal(got.claims.sub, 'user-1');
  assert.equal(got.claims.iss, issuer);
  assert.equal(check(jwt({ alg: 'PS256', kid: 'rsa' }, claims(), rsa.privateKey)).claims.sub, 'user-1');
  assert.equal(check(jwt({ alg: 'ES256', kid: 'ec' }, claims(), ec.privateKey)).claims.sub, 'user-1');
  assert.equal(check(rsaToken, { keys: { keys: published } }).claims.sub, 'user-1', 'a key set as the provider serves it');
});

test('verifyIdToken: a PS256 signature needs a 32-byte salt, and ES256 needs the IEEE P1363 form', () => {
  const unsigned = `${part({ alg: 'PS256', kid: 'rsa' })}.${part(claims())}`;
  const salt = saltLength => `${unsigned}.${sign('sha256', Buffer.from(unsigned), { key: rsa.privateKey, padding: constants.RSA_PKCS1_PSS_PADDING, saltLength }).toString('base64url')}`;
  assert.equal(check(salt(32)).claims.sub, 'user-1');
  refused(salt(16), 'signature');
  const header = part({ alg: 'ES256', kid: 'ec' }), body = part(claims());
  const der = sign('sha256', Buffer.from(`${header}.${body}`), ec.privateKey);
  refused(`${header}.${body}.${der.toString('base64url')}`, 'signature');
  refused(`${header}.${body}.${Buffer.alloc(63).toString('base64url')}`, 'signature');
});

test('verifyIdToken: a PKCS#1 signature is not a PS256 one, and the other way round', () => {
  refused(jwt({ alg: 'PS256', kid: 'rsa' }, claims(), rsa.privateKey, 'RS256'), 'signature');
  refused(jwt({ alg: 'RS256', kid: 'rsa' }, claims(), rsa.privateKey, 'PS256'), 'signature');
});

test('verifyIdToken: none, HS256 and any other algorithm are refused', () => {
  refused(jwt({ alg: 'none', kid: 'rsa' }, claims(), undefined), 'algorithm');
  refused(jwt({ alg: 'None', kid: 'rsa' }, claims(), undefined), 'algorithm');
  refused(jwt({ alg: 'HS256', kid: 'rsa' }, claims(), undefined), 'algorithm');
  refused(jwt({ alg: 'HS256' }, claims(), undefined), 'algorithm');
  refused(jwt({ alg: 'RS384', kid: 'rsa' }, claims(), rsa.privateKey, 'RS256'), 'algorithm');
  refused(jwt({ kid: 'rsa' }, claims(), rsa.privateKey, 'RS256'), 'algorithm');
  refused(jwt({ alg: ['RS256'], kid: 'rsa' }, claims(), rsa.privateKey, 'RS256'), 'algorithm');
  const secret = published.map(key => ({ ...key, kty: 'oct', k: Buffer.from(clientSecret).toString('base64url') }));
  refused(jwt({ alg: 'HS256', kid: 'rsa' }, claims(), undefined), 'algorithm', { keys: secret });
});

test('verifyIdToken: a header with crit is refused', () => {
  refused(rs({}, { crit: ['exp'] }), 'header');
  refused(rs({}, { crit: [] }), 'header');
});

test('verifyIdToken: jku, jwk, x5u and x5c are ignored: the keys come only from the provider', () => {
  const token = jwt({ alg: 'RS256', kid: 'rsa', jwk: { ...hidden.publicKey.export({ format: 'jwk' }), kid: 'rsa' }, jku: 'https://evil.test/jwks', x5u: 'https://evil.test/c', x5c: ['AAAA'] }, claims(), hidden.privateKey);
  refused(token, 'signature');
  const honest = jwt({ alg: 'RS256', kid: 'rsa', jku: 'https://evil.test/jwks', x5u: 'https://evil.test/c', x5c: ['AAAA'], jwk: hidden.publicKey.export({ format: 'jwk' }) }, claims(), rsa.privateKey);
  assert.equal(check(honest).claims.sub, 'user-1');
  refused(jwt({ alg: 'RS256', jwk: hidden.publicKey.export({ format: 'jwk' }) }, claims(), hidden.privateKey), 'key', { keys: [...only('rsa'), jwkOf(hidden, { kid: 'other' })] });
});

test('verifyIdToken: a key that was not published does not sign', () => {
  refused(rs({}, {}, hidden.privateKey), 'signature');
  refused(rs({}, { kid: 'hidden' }), 'key');
  refused(rs({}, { kid: 'nothing' }), 'key');
  refused(rs({}, { kid: 7 }), 'key');
});

test('verifyIdToken: without a kid the only key of the right type is used', () => {
  const noKid = (alg, key) => jwt({ alg }, claims(), key);
  assert.equal(check(noKid('RS256', rsa.privateKey), { keys: only('rsa') }).claims.sub, 'user-1');
  assert.equal(check(noKid('ES256', ec.privateKey), { keys: [...only('rsa'), ...only('ec')] }).claims.sub, 'user-1');
  refused(noKid('RS256', rsa.privateKey), 'key', { keys: [...only('rsa'), jwkOf(hidden, { kid: 'second' })] });
  refused(noKid('ES256', ec.privateKey), 'key', { keys: only('rsa') });
  refused(noKid('RS256', rsa.privateKey), 'key', { keys: [] });
});

test('verifyIdToken: the key\'s kty, curve, alg and use must fit the header', () => {
  refused(jwt({ alg: 'ES256', kid: 'rsa' }, claims(), ec.privateKey), 'key');
  refused(jwt({ alg: 'RS256', kid: 'ec' }, claims(), rsa.privateKey), 'key');
  refused(jwt({ alg: 'PS256', kid: 'ec' }, claims(), rsa.privateKey), 'key');
  refused(jwt({ alg: 'ES256', kid: 'p384' }, claims(), p384.privateKey), 'key');
  refused(rs({}, { kid: 'rs512' }), 'key');
  refused(rs({}, { kid: 'enc' }), 'key');
  const sameAlg = jwkOf(rsa, { kid: 'a', alg: 'RS256', use: 'sig' });
  assert.equal(check(rs({}, { kid: 'a' }), { keys: [sameAlg] }).claims.sub, 'user-1');
  refused(jwt({ alg: 'PS256', kid: 'a' }, claims(), rsa.privateKey), 'key', { keys: [sameAlg] });
  refused(rs({}, { kid: 'a' }), 'key', { keys: [{ ...sameAlg, kty: 'EC' }] });
});

test('verifyIdToken: an RSA key under 2048 bits is not used', () => {
  refused(jwt({ alg: 'RS256', kid: 'small' }, claims(), small.privateKey), 'key');
  refused(jwt({ alg: 'PS256', kid: 'small' }, claims(), small.privateKey), 'key');
});

test('verifyIdToken: the audience', () => {
  refused(rs({ aud: 'another-client' }), 'audience');
  refused(rs({ aud: ['another-client'] }), 'audience');
  refused(rs({ aud: undefined }), 'audience');
  refused(rs({ aud: [clientId, 'another-client'] }), 'audience');
  refused(rs({ aud: [clientId, 'another-client'], azp: 'another-client' }), 'audience');
  refused(rs({ aud: clientId, azp: 'another-client' }), 'audience');
  refused(rs({ aud: 7 }), 'audience');
  assert.equal(check(rs({ aud: [clientId, 'another-client'], azp: clientId })).claims.sub, 'user-1');
  assert.equal(check(rs({ aud: [clientId] })).claims.sub, 'user-1');
  assert.equal(check(rs({ aud: clientId, azp: clientId })).claims.sub, 'user-1');
});

test('verifyIdToken: the issuer', () => {
  refused(rs({ iss: 'https://id.example.test/realms/y' }), 'issuer');
  refused(rs({ iss: `${issuer}/` }), 'issuer');
  refused(rs({ iss: undefined }), 'issuer');
  refused(rs({ iss: [issuer] }), 'issuer');
});

test('verifyIdToken: times, with a skew of 60 seconds', () => {
  refused(rs({ exp: sec - 120 }), 'expired');
  refused(rs({ exp: undefined }), 'expired');
  refused(rs({ exp: 'soon' }), 'expired');
  refused(rs({ exp: sec - 60 }), 'expired');
  assert.equal(check(rs({ exp: sec - 30 })).claims.sub, 'user-1');
  refused(rs({ iat: sec + 120 }), 'issued');
  refused(rs({ iat: undefined }), 'issued');
  refused(rs({ iat: sec - 601 }), 'issued');
  assert.equal(check(rs({ iat: sec + 30 })).claims.sub, 'user-1');
  assert.equal(check(rs({ iat: sec - 590 })).claims.sub, 'user-1');
  assert.equal(check(rs({ iat: sec - 650, exp: sec + 300 }), { skewMs: 60_000, now: T - 100_000 }).claims.sub, 'user-1', 'age is read against the given clock');
  assert.equal(check(rs({ exp: sec - 90 }), { skewMs: 120_000 }).claims.sub, 'user-1');
});

test('verifyIdToken: the nonce', () => {
  refused(rs({ nonce: 'n-2' }), 'nonce');
  refused(rs({ nonce: undefined }), 'nonce');
  refused(rs({ nonce: ['n-1'] }), 'nonce');
  refused(rs(), 'nonce', { nonce: undefined });
  refused(rs({ nonce: undefined }), 'nonce', { nonce: undefined });
  refused(rs({ nonce: '' }), 'nonce', { nonce: '' });
});

test('verifyIdToken: sub is a string of 1 to 255 characters', () => {
  refused(rs({ sub: undefined }), 'subject');
  refused(rs({ sub: '' }), 'subject');
  refused(rs({ sub: 'a'.repeat(256) }), 'subject');
  refused(rs({ sub: 42 }), 'subject');
  refused(rs({ sub: ['a'] }), 'subject');
  assert.equal(check(rs({ sub: 'a'.repeat(255) })).claims.sub.length, 255);
});

test('verifyIdToken: a re-check needs auth_time, not earlier than authAfter less 60 seconds', () => {
  const authAfter = T - 100_000;
  refused(rs(), 'authtime', { authAfter });
  refused(rs({ auth_time: sec - 200 }), 'authtime', { authAfter });
  refused(rs({ auth_time: 'now' }), 'authtime', { authAfter });
  refused(rs({ auth_time: sec - 161 }), 'authtime', { authAfter });
  assert.equal(check(rs({ auth_time: sec - 159 }), { authAfter }).authAt, (sec - 159) * 1000);
  assert.equal(check(rs({ auth_time: sec - 3 }), { authAfter }).claims.sub, 'user-1');
  assert.equal(check(rs({ auth_time: sec - 5000 })).authAt, (sec - 5000) * 1000, 'not a re-check: any auth_time');
});

test('verifyIdToken: authAt is the earlier of auth_time and iat, and 0 without auth_time', () => {
  assert.equal(check(rs()).authAt, 0);
  assert.equal(check(rs({ auth_time: sec - 100 })).authAt, (sec - 100) * 1000);
  assert.equal(check(rs({ auth_time: sec + 30, iat: sec - 5 })).authAt, (sec - 5) * 1000, 'a provider clock ahead cannot make a sign-in look fresher than its token');
  assert.equal(check(rs({ auth_time: sec - 5, iat: sec - 5 })).authAt, (sec - 5) * 1000);
});

test('verifyIdToken: a token that is not a token', () => {
  for (const bad of [undefined, null, 42, '', 'a.b', 'a.b.c.d', 'a..c', '...',`${part({ alg: 'RS256' })}.%%%.AAAA`, 'x'.repeat(20_000), {}]) refused(bad, 'token');
  const header = part({ alg: 'RS256', kid: 'rsa' });
  refused(`${header}.${Buffer.from('[1]').toString('base64url')}.AAAA`, 'token');
  refused(`${header}.${Buffer.from('nope').toString('base64url')}.AAAA`, 'token');
  refused(`${Buffer.from('nope').toString('base64url')}.${part(claims())}.AAAA`, 'token');
  refused(`${Buffer.from('"RS256"').toString('base64url')}.${part(claims())}.AAAA`, 'token');
});

test('verifyIdToken: a signature of another token, or a changed body, fails', () => {
  const [header, , signature] = rs().split('.');
  refused(`${header}.${part(claims({ sub: 'admin' }))}.${signature}`, 'signature');
  refused(`${header}.${part(claims())}.${signature.slice(0, -4)}AAAA`, 'signature');
});

test('kidOf: the kid of the header, for keys(kid), and nothing for a bad token', () => {
  assert.equal(oidc.kidOf(rs()), 'rsa');
  assert.equal(oidc.kidOf(jwt({ alg: 'RS256' }, claims(), rsa.privateKey)), undefined);
  assert.equal(oidc.kidOf('junk'), undefined);
  assert.equal(oidc.kidOf(rs({}, { kid: 5 })), undefined);
  assert.equal(oidc.kidOf(undefined), undefined);
});

test('a token goes from the provider to verifyIdToken, with the kid asked for once more', async t => {
  const p = await provider(t), c = p.client();
  const fresh = jwkOf(hidden, { kid: 'fresh', use: 'sig' });
  const token = jwt({ alg: 'RS256', kid: 'fresh' }, claims({ iss: p.issuer }), hidden.privateKey);
  await c.keys();
  p.clock.t += 61_000;
  p.state.keys = [...published, fresh];
  const set = await c.keys(oidc.kidOf(token));
  assert.equal(oidc.verifyIdToken(token, { keys: set, issuer: p.issuer, clientId, nonce: 'n-1', now: T }).claims.sub, 'user-1');
});

// --- pkce()
test('pkce: state, nonce and verifier are 32 random bytes in base64url, the challenge is the SHA-256 of the verifier', () => {
  const one = oidc.pkce(), two = oidc.pkce();
  for (const field of ['state', 'nonce', 'verifier']) {
    assert.match(one[field], /^[A-Za-z0-9_-]{43}$/);
    assert.equal(Buffer.from(one[field], 'base64url').length, 32);
    assert.notEqual(one[field], two[field]);
  }
  assert.equal(new Set([one.state, one.nonce, one.verifier]).size, 3);
  assert.equal(one.challenge, require('node:crypto').createHash('sha256').update(one.verifier).digest('base64url'));
  assert.match(one.challenge, /^[A-Za-z0-9_-]{43}$/);
  assert.deepEqual(Object.keys(one).sort(), ['challenge', 'nonce', 'state', 'verifier']);
});

// --- safeReturn()
test('safeReturn: only a path on the public URL comes back', () => {
  const publicUrl = 'https://ops.dev.xdev.asia';
  const bad = [
    '//evil.test', '/\t/evil.test', '/\n/evil.test', '/\r/evil.test', '/ /evil.test', '/\x7f', '/\\evil.test', '/a\\b', '/\x00', '/\x01', '/\x1f',
    '/%09/evil.test', '/%0a/evil.test', '/%0A/evil.test', '/%0d/evil.test', '/%20/evil.test', '/%7f', '/%7F', '/%5cevil.test', '/%00', '/.//evil.test', '/a/..//evil.test', '/%2e//evil.test',
    'https://evil.test', 'https://ops.dev.xdev.asia/x', 'http://ops.dev.xdev.asia/', 'evil.test', 'x', '', '/' + 'a'.repeat(300), '/' + 'a'.repeat(399),
    undefined, null, 42, ['/'], {}, '/?x=\ny'
  ];
  for (const value of bad) assert.equal(oidc.safeReturn(value, publicUrl), '/', JSON.stringify(value));
  const id = 'a1b2c3d4e5f60718';
  assert.equal(oidc.safeReturn('/?connect=ABCD-EFGH', publicUrl), '/?connect=ABCD-EFGH');
  assert.equal(oidc.safeReturn(`/?open=offer/${id}&w=9f2c1a0b`, publicUrl), `/?open=offer/${id}&w=9f2c1a0b`);
  assert.equal(oidc.safeReturn('/', publicUrl), '/');
  assert.equal(oidc.safeReturn('/' + 'a'.repeat(299), publicUrl), '/' + 'a'.repeat(299));
  assert.equal(oidc.safeReturn('/runs/1?x=1#frag', publicUrl), '/runs/1?x=1');
  assert.equal(oidc.safeReturn('/?open=flow/aaaa%2Flinh%2Fwf-1&w=1', publicUrl), '/?open=flow/aaaa%2Flinh%2Fwf-1&w=1');
  assert.equal(oidc.safeReturn('/x', 'http://127.0.0.1:8787'), '/x');
  assert.equal(oidc.safeReturn('/x', 'not a url'), '/');
});

test('verifyIdToken: an authAfter key whose value is not a finite number is a refusal, never a skipped re-check', () => {
  const good = rs({ auth_time: sec - 3 });
  for (const authAfter of [undefined, null, NaN, Infinity, '1800000000000', '', {}, true]) {
    refused(good, 'authtime', { authAfter });
  }
  assert.equal(check(good, {}).claims.sub, 'user-1', 'without the key nothing is asked');
  assert.equal(oidc.verifyIdToken(good, { keys: published, issuer, clientId, nonce: 'n-1', now: T }).claims.sub, 'user-1');
});

test('refresh: a forced fetch of discovery and keys, at most every 30 seconds, and a failure is health', async t => {
  const p = await provider(t), c = p.client();
  await c.discover();
  await c.keys();
  assert.deepEqual([p.state.hits.discovery, p.state.hits.jwks], [1, 1]);
  assert.deepEqual(await c.refresh(), { failedAt: 0 });
  assert.deepEqual([p.state.hits.discovery, p.state.hits.jwks], [2, 2], 'forced, though both caches are valid');
  p.clock.t += 29_999;
  assert.deepEqual(await c.refresh(), { failedAt: 0 });
  assert.deepEqual([p.state.hits.discovery, p.state.hits.jwks], [2, 2], 'nothing within 30 s');
  p.clock.t += 1;
  await c.refresh();
  assert.deepEqual([p.state.hits.discovery, p.state.hits.jwks], [3, 3]);

  p.state.jwksMode = 'fail';
  p.clock.t += 30_000;
  const health = await c.refresh();
  assert.equal(p.state.hits.jwks, 4);
  assert.equal(health.failedAt, p.clock.t);
  assert.match(health.error, /keys/);
  assert.deepEqual(c.health(), health);
  assert.equal((await c.keys()).length, published.length, 'the keys held stay');
  p.clock.t += 5_000;
  assert.deepEqual(await c.refresh(), health, 'inside the window it answers from health()');
  assert.equal(p.state.hits.jwks, 4);

  const dead = await provider(t, { discoveryMode: 'fail' }), d = dead.client();
  const failed = await d.refresh();
  assert.equal(failed.failedAt, T);
  assert.match(failed.error, /discovery/);
  assert.equal(dead.state.hits.jwks, 0);
});

test('exchange: code, verifier and redirectUri must be non-empty strings, and nothing is sent otherwise', async t => {
  const p = await provider(t), c = p.client();
  const ok = { code: 'c0de', verifier: 'v'.repeat(43), redirectUri: callback };
  for (const field of ['code', 'verifier', 'redirectUri']) {
    for (const value of [undefined, null, '', 5, {}]) {
      await assert.rejects(c.exchange({ ...ok, [field]: value }), error => error instanceof oidc.OidcError);
    }
  }
  await assert.rejects(c.exchange(), error => error instanceof oidc.OidcError);
  assert.equal(p.state.hits.discovery, 0);
  assert.equal(p.state.hits.token, 0);
});

test('usernameFrom: when every name is taken it gives up after a few tries', () => {
  let asked = 0;
  assert.throws(() => oidc.usernameFrom({ preferred_username: 'linh' }, () => { asked++; return true; }), /name/i);
  assert.ok(asked < 1000, `${asked} tries`);
  assert.throws(() => oidc.usernameFrom({}, () => true));
});

// --- usernameFrom(), asciiEmail()
test('usernameFrom: the rules of part 4', () => {
  const name = (claimsOf, taken = new Set()) => {
    const made = oidc.usernameFrom(claimsOf, taken);
    assert.match(made, usernamePattern, made);
    return made;
  };
  assert.equal(name({ preferred_username: 'Đức.Nguyễn' }), 'duc.nguyen');
  assert.equal(name({ preferred_username: 'linh@corp.vn' }), 'linh');
  assert.equal(name({ email: 'Linh.Tran@Corp.vn' }), 'linh.tran');
  assert.equal(name({ name: 'Nguyễn Văn Á' }), 'nguyen-van-a');
  assert.equal(name({ name: 'Đặng  Thị—Hà!' }), 'dang-thi-ha-');
  assert.equal(name({ preferred_username: 'Ａｄｍｉｎ' }), 'admin');
  assert.equal(name({ preferred_username: '__.-Linh' }), 'linh');
  assert.equal(name({ preferred_username: 'x'.repeat(50) }), 'x'.repeat(32));
  assert.equal(name({ preferred_username: 'linh', email: 'other@corp.vn', name: 'Someone' }), 'linh');
  assert.equal(name({ email: 'other@corp.vn', name: 'Someone' }), 'other');
  assert.equal(name({ preferred_username: 7, email: ['x@y'], name: 'Hà Nội' }), 'ha-noi');
});

test('usernameFrom: a name that is taken gets -2 and on', () => {
  const name = (claimsOf, taken) => oidc.usernameFrom(claimsOf, taken);
  assert.equal(name({ preferred_username: 'linh' }, new Set(['linh'])), 'linh-2');
  assert.equal(name({ preferred_username: 'linh' }, new Set(['linh', 'linh-2'])), 'linh-3');
  assert.equal(name({ preferred_username: 'linh' }, ['linh']), 'linh-2');
  assert.equal(name({ preferred_username: 'linh' }, taken => taken === 'linh'), 'linh-2');
  assert.equal(name({ preferred_username: 'linh' }, new Set(['linh', 'linh-2', 'linh-3', 'linh-98'])), 'linh-4');
  const long = 'a'.repeat(32), made = name({ preferred_username: long }, new Set([long]));
  assert.equal(made, `${'a'.repeat(30)}-2`);
  assert.match(made, usernamePattern);
  const all = new Set(['linh']);
  for (let n = 2; n <= 99; n++) all.add(`linh-${n}`);
  assert.match(name({ preferred_username: 'linh' }, all), /^u-[0-9a-f]{8}$/);
  assert.notEqual(name({ preferred_username: 'linh' }, all), name({ preferred_username: 'linh' }, all));
  assert.match(name({ preferred_username: 'linh' }, taken => !taken.startsWith('u-')), /^u-[0-9a-f]{8}$/);
});

test('usernameFrom: one character falls back to the next source, then to u- and 8 hex digits', () => {
  assert.equal(oidc.usernameFrom({ preferred_username: 'a', email: 'linh.tran@corp.vn' }, new Set()), 'linh.tran');
  assert.equal(oidc.usernameFrom({ preferred_username: 'a', email: 'b@corp.vn', name: 'Hà Nội' }, new Set()), 'ha-noi');
  for (const claimsOf of [{ name: 'a' }, { preferred_username: '-', email: '@x', name: '!' }, {}, undefined, null, { email: 7 }]) {
    const made = oidc.usernameFrom(claimsOf, new Set());
    assert.match(made, /^u-[0-9a-f]{8}$/, JSON.stringify(claimsOf));
    assert.match(made, usernamePattern);
  }
});

test('asciiEmail: ASCII only, lower case, at most 254 characters', () => {
  assert.equal(oidc.asciiEmail('Linh@Corp.VN'), 'linh@corp.vn');
  assert.equal(oidc.asciiEmail('linh+tag@corp.vn'), 'linh+tag@corp.vn');
  assert.equal(oidc.asciiEmail('admin@Korp.vn'), 'admin@korp.vn');
  assert.equal(oidc.asciiEmail('admin@Korp.vn'), undefined, 'the Kelvin sign lower-cases to k');
  assert.equal(oidc.asciiEmail('Kdmin@korp.vn'), undefined);
  assert.equal(oidc.asciiEmail('lính@corp.vn'), undefined);
  assert.equal(oidc.asciiEmail('a b@corp.vn'), undefined);
  assert.equal(oidc.asciiEmail('linh@corp.vn\n'), undefined);
  assert.equal(oidc.asciiEmail('linh'), undefined);
  assert.equal(oidc.asciiEmail('@corp.vn'), undefined);
  assert.equal(oidc.asciiEmail('linh@'), undefined);
  assert.equal(oidc.asciiEmail(''), undefined);
  assert.equal(oidc.asciiEmail(undefined), undefined);
  assert.equal(oidc.asciiEmail(['a@b.c']), undefined);
  const edge = `${'a'.repeat(254 - '@b.vn'.length)}@b.vn`;
  assert.equal(edge.length, 254);
  assert.equal(oidc.asciiEmail(edge), edge);
  assert.equal(oidc.asciiEmail(`a${edge}`), undefined);
});
