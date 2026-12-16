'use strict';
/**
 * Sign-in with the company's OpenID Connect provider, as protocol only (docs/specs/2026-12-11-oidc-sign-in-design.md,
 * parts 2 to 4): discovery, the provider's keys, the code exchange, the checks of an ID token, PKCE, the return path,
 * and the user name made for a new account. It holds no session and no account; the server wires it in.
 *
 * Only `node:` modules. TLS certificate checks are never turned off: a provider whose certificate comes from a
 * private authority is trusted through Node's NODE_EXTRA_CA_CERTS.
 */
const { constants, createHash, createPublicKey, randomBytes, verify } = require('node:crypto');
const http = require('node:http');
const https = require('node:https');
const { usernamePattern } = require('./store.cjs');

const limits = {
  /** Ten seconds at most per call, an answer of 64 KB at most. */
  waitMs: 10_000, answerBytes: 64 * 1024,
  discoveryMs: 24 * 3_600_000, keysMs: 3_600_000, retryMs: 30_000, unknownKidMs: 60_000,
  tokenChars: 16 * 1024, subject: 255, rsaBits: 2048, maxAgeMs: 10 * 60_000, skewMs: 60_000, returnChars: 300, email: 254, name: 32
};

/** A refusal. `reason` is short and for machines (`signature`, `nonce`, `audience`, ...); the message holds no secret, no code, no token. */
class OidcError extends Error {
  constructor(reason, message, extra = {}) {
    super(message);
    this.name = 'OidcError';
    this.reason = reason;
    Object.assign(this, extra);
  }
}

const loopbackHosts = ['localhost', '127.0.0.1', '[::1]'];
/** `value` as a URL when it is https, or http on a loopback host, without a user name or a password; else throws naming `label`. */
function secureUrl(value, label, { root = false } = {}) {
  let url;
  try {
    url = new URL(value);
  } catch {
    throw new Error(`${label} must be an https address.`);
  }
  const secure = url.protocol === 'https:' || (url.protocol === 'http:' && loopbackHosts.includes(url.hostname));
  if (!secure) throw new Error(`${label} must be an https address (http only for localhost, 127.0.0.1 or ::1).`);
  if (url.username || url.password) throw new Error(`${label} must not hold a user name or a password.`);
  if (root && (url.pathname !== '/' || url.search || url.hash)) throw new Error(`${label} must be the address of a site, without a path.`);
  return url;
}

/** One call: `https`, or `http` for a loopback host only; no redirect is followed. Resolves with the status and the body. */
function call(target, { method = 'GET', headers = {}, body, timeoutMs = limits.waitMs } = {}) {
  return new Promise((resolve, reject) => {
    let url;
    try {
      url = secureUrl(target, 'the address');
    } catch {
      return reject(new OidcError('provider', 'the address is not https'));
    }
    let done = false, timer;
    const finish = (error, value) => {
      if (done) return;
      done = true;
      clearTimeout(timer);
      if (error) {
        request.destroy();
        reject(new OidcError('provider', `${url.host}: ${error}`));
      } else resolve(value);
    };
    const client = url.protocol === 'https:' ? https : http;
    const request = client.request(url, { method, headers: { Accept: 'application/json', ...headers, ...(body === undefined ? {} : { 'Content-Length': Buffer.byteLength(body) }) }, agent: false }, response => {
      if (Number(response.headers['content-length']) > limits.answerBytes) return finish('answer too long');
      const chunks = [];
      let size = 0;
      response.on('data', chunk => {
        size += chunk.length;
        if (size > limits.answerBytes) return finish('answer too long');
        chunks.push(chunk);
      });
      response.on('end', () => finish(undefined, { status: response.statusCode ?? 0, body: Buffer.concat(chunks) }));
      response.on('error', () => finish('answer broken off'));
      response.on('aborted', () => finish('answer broken off'));
    });
    timer = setTimeout(() => finish(`no answer in ${Math.round(timeoutMs / 1000 * 10) / 10} seconds`), timeoutMs);
    timer.unref?.();
    request.on('error', error => finish(error.code ?? 'connection failed'));
    request.end(body);
  });
}

/** The JSON object an endpoint answered with status 200, else an OidcError of reason `provider`. */
async function getJson(url, what, timeoutMs) {
  const answer = await call(url, { timeoutMs });
  const host = new URL(url).host;
  if (answer.status !== 200) throw new OidcError('provider', `${what} ${host} answered ${answer.status}`, { status: answer.status });
  return objectOf(answer.body, `${what} ${host} answered something that is not a JSON object`);
}

function objectOf(buffer, message) {
  let value;
  try {
    value = JSON.parse(buffer.toString('utf8'));
  } catch {
    value = undefined;
  }
  if (!value || typeof value !== 'object' || Array.isArray(value)) throw new OidcError('provider', message);
  return value;
}

const formEncode = value => new URLSearchParams({ v: value }).toString().slice(2);

class Provider {
  #secret;

  /**
   * `issuer` exactly as the provider writes it in its tokens. `now` is injected for tests, `log(line)` takes lines
   * that hold hosts, statuses and OAuth error codes, never a body, a code, a token or the secret.
   */
  constructor({ issuer, clientId, clientSecret, now = Date.now, log = () => {}, timeoutMs = limits.waitMs } = {}) {
    const url = secureUrl(issuer, '--oidc-issuer');
    if (typeof clientId !== 'string' || !clientId) throw new Error('--oidc-client-id is needed.');
    if (typeof clientSecret !== 'string' || !clientSecret) throw new Error('The OIDC client secret is needed.');
    this.issuer = issuer;
    this.origin = url.origin;
    this.clientId = clientId;
    this.#secret = clientSecret;
    Object.assign(this, { now, log, timeoutMs });
    this.failedAt = 0;
  }

  /** The time of the last failed fresh fetch of discovery or of the keys. The token endpoint is not counted: anyone can make it answer 400. */
  health() {
    return this.failure ? { failedAt: this.failedAt, error: this.failure } : { failedAt: 0 };
  }

  #failed(what, error) {
    this.failedAt = this.now();
    this.failure = `${what}: ${error.message}`;
    this.log(`oidc ${what} failed: ${error.message}`);
    return error;
  }

  /**
   * The provider's discovery document, kept 24 hours; after a failure it is not fetched again for 30 seconds. Only
   * the fields the sign-in uses are kept.
   */
  async discover() {
    const t = this.now();
    if (this.document && t - this.document.at < limits.discoveryMs) return this.document.value;
    if (this.discoveryFailure && t - this.discoveryFailure.at < limits.retryMs) throw this.discoveryFailure.error;
    this.discovering ??= this.#fetchDiscovery().finally(() => { this.discovering = undefined; });
    return this.discovering;
  }

  async #fetchDiscovery() {
    try {
      const raw = await getJson(`${this.issuer.replace(/\/+$/, '')}/.well-known/openid-configuration`, 'discovery', this.timeoutMs);
      const value = this.#checked(raw);
      this.document = { value, at: this.now() };
      this.discoveryFailure = undefined;
      return value;
    } catch (error) {
      this.discoveryFailure = { at: this.now(), error: this.#failed('discovery', error) };
      throw error;
    }
  }

  #checked(raw) {
    const refuse = message => { throw new OidcError('provider', `discovery: ${message}`); };
    if (raw.issuer !== this.issuer) refuse('the issuer is not the configured one');
    const own = field => {
      let url;
      try {
        url = secureUrl(raw[field], field);
      } catch {
        return refuse(`${field} is missing or not https`);
      }
      if (url.origin !== this.origin) refuse(`${field} is not on the issuer's origin`);
      return url.href;
    };
    try {
      secureUrl(raw.authorization_endpoint, 'authorization_endpoint');
    } catch {
      refuse('authorization_endpoint is missing or not https');
    }
    const tokenEndpoint = own('token_endpoint'), jwksUri = own('jwks_uri');
    if (!Array.isArray(raw.response_types_supported) || !raw.response_types_supported.includes('code')) refuse('the provider does not offer response type code');
    if (raw.code_challenge_methods_supported !== undefined
      && (!Array.isArray(raw.code_challenge_methods_supported) || !raw.code_challenge_methods_supported.includes('S256'))) refuse('the provider does not offer PKCE S256');
    const methods = Array.isArray(raw.token_endpoint_auth_methods_supported) ? raw.token_endpoint_auth_methods_supported.filter(item => typeof item === 'string') : undefined;
    return {
      issuer: raw.issuer, authorization_endpoint: raw.authorization_endpoint, token_endpoint: tokenEndpoint, jwks_uri: jwksUri,
      response_types_supported: raw.response_types_supported, code_challenge_methods_supported: raw.code_challenge_methods_supported,
      token_endpoint_auth_methods_supported: methods, authorization_response_iss_parameter_supported: raw.authorization_response_iss_parameter_supported === true
    };
  }

  /**
   * Fetches discovery and the keys again whatever the caches hold, for break-glass (part 5): "when the failure is not
   * known, try again". At most once every 30 seconds; inside the window it fetches nothing. Answers `health()`.
   */
  async refresh() {
    const t = this.now();
    if (this.refreshedAt !== undefined && t - this.refreshedAt < limits.retryMs) return this.health();
    this.refreshedAt = t;
    this.discoveryFailure = undefined;
    this.keyFailure = undefined;
    try {
      this.discovering ??= this.#fetchDiscovery().finally(() => { this.discovering = undefined; });
      await this.discovering;
      this.fetchingKeys ??= this.#fetchKeys().finally(() => { this.fetchingKeys = undefined; });
      await this.fetchingKeys;
    } catch { /* it is in health() */ }
    return this.health();
  }

  /**
   * The provider's keys (an array of JWKs), kept one hour. A `kid` the set does not hold fetches the set again, at most
   * once a minute; when that fetch fails the keys held are returned. After a failure with nothing held it asks again
   * after 30 seconds.
   */
  async keys(kid) {
    const t = this.now(), held = this.keySet, fresh = held && t - held.at < limits.keysMs;
    if (fresh && (kid === undefined || held.list.some(key => key.kid === kid))) return held.list;
    if (fresh && t - this.keyTried < limits.unknownKidMs) return held.list;
    if (!fresh && this.keyFailure && t - this.keyFailure.at < limits.retryMs) throw this.keyFailure.error;
    try {
      this.fetchingKeys ??= this.#fetchKeys().finally(() => { this.fetchingKeys = undefined; });
      return await this.fetchingKeys;
    } catch (error) {
      if (fresh) return held.list;
      throw error;
    }
  }

  async #fetchKeys() {
    const { jwks_uri: uri } = await this.discover();
    this.keyTried = this.now();
    try {
      const raw = await getJson(uri, 'keys', this.timeoutMs);
      if (!Array.isArray(raw.keys)) throw new OidcError('provider', 'keys: the answer holds no key set');
      const list = raw.keys.filter(key => key && typeof key === 'object' && !Array.isArray(key));
      this.keySet = { list, at: this.now() };
      this.keyFailure = undefined;
      return list;
    } catch (error) {
      this.keyFailure = { at: this.now(), error: this.#failed('keys', error) };
      throw error;
    }
  }

  /**
   * Trades the code for tokens and gives `{ idToken }`: nothing else of the answer is kept. The client signs in with
   * HTTP Basic, or with the form fields when discovery lists only `client_secret_post`.
   */
  async exchange({ code, verifier, redirectUri } = {}) {
    for (const value of [code, verifier, redirectUri]) {
      if (typeof value !== 'string' || value === '') throw new OidcError('token', 'code, verifier and redirectUri are needed');
    }
    const found = await this.discover();
    const form = new URLSearchParams({ grant_type: 'authorization_code', code, redirect_uri: redirectUri, code_verifier: verifier });
    const headers = { 'Content-Type': 'application/x-www-form-urlencoded' };
    const methods = found.token_endpoint_auth_methods_supported;
    if (methods?.includes('client_secret_post') && !methods.includes('client_secret_basic')) {
      form.set('client_id', this.clientId);
      form.set('client_secret', this.#secret);
    } else {
      headers.Authorization = `Basic ${Buffer.from(`${formEncode(this.clientId)}:${formEncode(this.#secret)}`).toString('base64')}`;
    }
    const host = new URL(found.token_endpoint).host;
    let answer;
    try {
      answer = await call(found.token_endpoint, { method: 'POST', headers, body: form.toString(), timeoutMs: this.timeoutMs });
    } catch (error) {
      this.log(`oidc token call failed: ${error.message}`);
      throw error;
    }
    if (answer.status !== 200) {
      let code;
      try {
        const sent = JSON.parse(answer.body.toString('utf8'))?.error;
        if (typeof sent === 'string') code = sent.replace(/[^\x21-\x7e]/g, '?').slice(0, 40);
      } catch { /* an answer that is not JSON has no code */ }
      const message = `token endpoint ${host} answered ${answer.status}${code ? ` (${code})` : ''}`;
      this.log(`oidc ${message}`);
      throw new OidcError(answer.status >= 400 && answer.status < 500 ? 'token' : 'provider', message, { status: answer.status, code });
    }
    let idToken;
    try {
      idToken = JSON.parse(answer.body.toString('utf8'))?.id_token;
    } catch { /* handled below */ }
    if (typeof idToken !== 'string' || !idToken) {
      const message = `token endpoint ${host} answered without an ID token`;
      this.log(`oidc ${message}`);
      throw new OidcError('token', message);
    }
    return { idToken };
  }
}

// --- the ID token
/** What the header's `alg` may be, and the key it needs. `none` and the HS family are not here. */
const ALGORITHMS = { RS256: { kty: 'RSA' }, PS256: { kty: 'RSA' }, ES256: { kty: 'EC', crv: 'P-256' } };
const base64urlPart = /^[A-Za-z0-9_-]*$/;

function jsonPart(text, what) {
  let value;
  try {
    value = JSON.parse(Buffer.from(text, 'base64url').toString('utf8'));
  } catch {
    value = undefined;
  }
  if (!value || typeof value !== 'object' || Array.isArray(value)) throw new OidcError('token', `the ${what} is not a JSON object`);
  return value;
}

function parts(token) {
  if (typeof token !== 'string' || token.length > limits.tokenChars) throw new OidcError('token', 'not a token');
  const split = token.split('.');
  if (split.length !== 3 || !split[0] || !split[1] || !split.every(part => base64urlPart.test(part))) throw new OidcError('token', 'not a token');
  return split;
}

/** The `kid` of a token's header, to ask `keys(kid)` for; undefined when there is none or the token is not one. */
function kidOf(token) {
  try {
    const { kid } = jsonPart(parts(token)[0], 'header');
    return typeof kid === 'string' ? kid : undefined;
  } catch {
    return undefined;
  }
}

/** The one key to check with: by `kid`, else the only key of the right type. `jku`, `jwk`, `x5u` and `x5c` are never read. */
function keyFor(header, list) {
  const need = ALGORITHMS[header.alg];
  const fits = key => key && typeof key === 'object' && key.kty === need.kty && (!need.crv || key.crv === need.crv);
  const refuse = message => { throw new OidcError('key', message); };
  let found;
  if (header.kid !== undefined) {
    if (typeof header.kid !== 'string') refuse('the kid is not text');
    found = list.filter(key => key && key.kid === header.kid && fits(key));
  } else {
    found = list.filter(fits);
  }
  if (found.length !== 1) refuse(found.length ? 'no single key fits the header' : 'no key fits the header');
  const key = found[0];
  if (key.alg !== undefined && key.alg !== header.alg) refuse('the key is for another algorithm');
  if (key.use !== undefined && key.use !== 'sig') refuse('the key is not for signatures');
  let pub;
  try {
    pub = createPublicKey({ key: need.kty === 'RSA' ? { kty: 'RSA', n: key.n, e: key.e } : { kty: 'EC', crv: key.crv, x: key.x, y: key.y }, format: 'jwk' });
  } catch {
    return refuse('the key cannot be read');
  }
  if (need.kty === 'RSA' && (pub.asymmetricKeyDetails?.modulusLength ?? 0) < limits.rsaBits) refuse('the RSA key is under 2048 bits');
  return pub;
}

function signatureHolds(alg, data, signature, key) {
  try {
    if (alg === 'RS256') return verify('sha256', data, key, signature);
    if (alg === 'PS256') return verify('sha256', data, { key, padding: constants.RSA_PKCS1_PSS_PADDING, saltLength: 32 }, signature);
    return signature.length === 64 && verify('sha256', data, { key, dsaEncoding: 'ieee-p1363' }, signature);
  } catch {
    return false;
  }
}

const isNumber = value => typeof value === 'number' && Number.isFinite(value);

/**
 * Checks an ID token (part 3, step 4 of the callback) and gives `{ claims, authAt }`, or throws an OidcError whose
 * `reason` says what failed. `keys` is the provider's key set (an array, or `{ keys }`), `now` and `authAfter` are in
 * milliseconds. `authAfter` makes it a re-check: `auth_time` must be there and not earlier than `authAfter` less the
 * skew. `authAt` is the earlier of `auth_time` and `iat`, in milliseconds, so a provider's clock that runs ahead cannot
 * make a sign-in look fresher than its token; it is 0 without `auth_time`.
 */
function verifyIdToken(token, options = {}) {
  const { keys, issuer, clientId, nonce, now = Date.now(), skewMs = limits.skewMs, authAfter } = options;
  const [encodedHeader, encodedClaims, encodedSignature] = parts(token);
  const header = jsonPart(encodedHeader, 'header');
  if (typeof header.alg !== 'string' || !Object.hasOwn(ALGORITHMS, header.alg)) throw new OidcError('algorithm', 'the algorithm is not RS256, PS256 or ES256');
  if ('crit' in header) throw new OidcError('header', 'the header has crit');
  const claims = jsonPart(encodedClaims, 'claims');
  const list = Array.isArray(keys) ? keys : Array.isArray(keys?.keys) ? keys.keys : [];
  const key = keyFor(header, list);
  const signature = Buffer.from(encodedSignature, 'base64url');
  if (!signature.length || !signatureHolds(header.alg, Buffer.from(`${encodedHeader}.${encodedClaims}`), signature, key)) throw new OidcError('signature', 'the signature does not hold');

  if (typeof issuer !== 'string' || claims.iss !== issuer) throw new OidcError('issuer', 'the issuer differs');
  const audience = claims.aud;
  const audiences = typeof audience === 'string' ? [audience] : Array.isArray(audience) && audience.every(item => typeof item === 'string') ? audience : [];
  if (!audiences.includes(clientId)) throw new OidcError('audience', 'the audience is another client');
  if (audiences.length > 1 && claims.azp === undefined) throw new OidcError('audience', 'several audiences and no azp');
  if (claims.azp !== undefined && claims.azp !== clientId) throw new OidcError('audience', 'azp is another client');
  if (!isNumber(claims.exp) || claims.exp * 1000 <= now - skewMs) throw new OidcError('expired', 'the token has expired');
  if (!isNumber(claims.iat) || claims.iat * 1000 >= now + skewMs) throw new OidcError('issued', 'the token was issued in the future');
  if (now - claims.iat * 1000 > limits.maxAgeMs) throw new OidcError('issued', 'the token is more than 10 minutes old');
  if (typeof nonce !== 'string' || !nonce || claims.nonce !== nonce) throw new OidcError('nonce', 'the nonce differs');
  if (typeof claims.sub !== 'string' || !claims.sub || claims.sub.length > limits.subject) throw new OidcError('subject', 'sub is missing or too long');
  if (claims.auth_time !== undefined && !isNumber(claims.auth_time)) throw new OidcError('authtime', 'auth_time is not a number');
  // The key being there is the ask: a value that is not a number must not turn the re-check off.
  if (Object.hasOwn(options, 'authAfter')) {
    if (!isNumber(authAfter)) throw new OidcError('authtime', 'authAfter is not a finite number');
    if (claims.auth_time === undefined) throw new OidcError('authtime', 'auth_time is missing');
    if (claims.auth_time * 1000 < authAfter - skewMs) throw new OidcError('authtime', 'auth_time is older than the sign-in asked for');
  }
  return { claims, authAt: claims.auth_time === undefined ? 0 : Math.min(claims.auth_time, claims.iat) * 1000 };
}

// --- the login transaction
/** `state`, `nonce` and the PKCE verifier are 32 random bytes in base64url; the challenge is the base64url SHA-256 of the verifier. */
function pkce() {
  const random = () => randomBytes(32).toString('base64url');
  const verifier = random();
  return { state: random(), nonce: random(), verifier, challenge: createHash('sha256').update(verifier).digest('base64url') };
}

/**
 * The path to go to after sign-in, or `/`. Kept only when it is at most 300 characters, starts with `/`, holds no
 * character up to 0x20, no 0x7f and no `\` (browsers drop tabs and line breaks from a `Location`, so `/<tab>/evil.test`
 * would become `//evil.test`), and resolves to the public URL's origin. A value that would decode to one of those
 * characters (`%09`, `%20`, `%7f`, `%5c`, ...) is refused too, and so is a result that starts with `//` (`/.//evil.test`).
 * Only the path and the query are kept.
 */
function safeReturn(value, publicUrl) {
  if (typeof value !== 'string' || value.length > limits.returnChars || value[0] !== '/') return '/';
  if (/[\x00-\x20\x7f\\]/.test(value) || /%(?:[01][0-9a-f]|20|7f|5c)/i.test(value)) return '/';
  try {
    const base = new URL(publicUrl), url = new URL(value, base);
    const path = url.pathname + url.search;
    return url.origin === base.origin && !path.startsWith('//') ? path : '/';
  } catch {
    return '/';
  }
}

// --- accounts
const asciiEmailPattern = /^[\x21-\x7e]+@[\x21-\x7e]+$/;
/**
 * The email in lower case when it is ASCII and at most 254 characters, else undefined. JavaScript lower-cases the
 * Kelvin sign (U+212A) to `k`, so a non-ASCII email would otherwise match another person's.
 */
function asciiEmail(value) {
  return typeof value === 'string' && value.length <= limits.email && asciiEmailPattern.test(value) ? value.toLowerCase() : undefined;
}

/** A user name from one claim: decomposed and stripped of marks, `đ` as `d`, lower case, the part before an `@`, runs of other characters as `-`, cut to the rule. Empty when it comes to under 2 characters. */
function usernameBase(value) {
  if (typeof value !== 'string') return '';
  const text = value.normalize('NFKD').replace(/\p{M}/gu, '').toLowerCase().replace(/đ/g, 'd').split('@')[0]
    .replace(/[^a-z0-9._-]+/g, '-').replace(/^[^a-z0-9]+/, '').slice(0, limits.name);
  return text.length >= 2 ? text : '';
}

/**
 * The user name of a new account, from `preferred_username`, else the part of `email` before `@`, else `name`: the first
 * that comes to 2 characters or more. A name that is taken gets `-2` to `-99`, and then `u-` and 8 hex digits. `taken`
 * is a Set, an array or a function of the name: it should hold the names of accounts, retired names and names in the
 * stored data. The result fits `usernamePattern`.
 */
function usernameFrom(claims, taken) {
  const isTaken = typeof taken === 'function' ? taken : typeof taken?.has === 'function' ? name => taken.has(name)
    : Array.isArray(taken) ? name => taken.includes(name) : () => false;
  const base = [claims?.preferred_username, claims?.email, claims?.name].map(usernameBase).find(Boolean);
  if (base) {
    if (!isTaken(base)) return base;
    for (let n = 2; n <= 99; n++) {
      const name = `${base.slice(0, limits.name - String(n).length - 1)}-${n}`;
      if (!isTaken(name)) return name;
    }
  }
  let name;
  for (let tries = 0; ; tries++) {
    if (tries >= 100) throw new Error('No free user name: every name asked for is taken.');
    name = `u-${randomBytes(4).toString('hex')}`;
    if (!isTaken(name)) break;
  }
  return usernamePattern.test(name) ? name : 'u-00000000';
}

module.exports = { Provider, OidcError, limits, secureUrl, verifyIdToken, kidOf, pkce, safeReturn, asciiEmail, usernameFrom };
