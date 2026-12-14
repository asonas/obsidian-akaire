import { createHash, generateKeyPairSync, sign, type JsonWebKey, type KeyObject } from 'node:crypto';
import { afterEach, describe, expect, it, vi } from 'vitest';
import {
  ChatGptAuth,
  CREDENTIALS_SECRET,
  HOST_ID_SECRET,
  buildAuthorizeUrl,
  parseCredentials,
  serializeCredentials,
  validateCallback,
  verifyIdToken,
  type RequestFn,
} from '../src/core/ChatGptAuth';
import { ChatGptClient } from '../src/core/ChatGptClient';
import { ChatGptError } from '../src/core/ChatGptError';
import type { CallbackListener } from '../src/core/ChatGptLoopback';

const ISSUER = 'https://auth.openai.com';
const TOKEN_URL = `${ISSUER}/api/accounts/oauth/token`;
const JWKS_URL = `${ISSUER}/.well-known/jwks.json`;
const DISCOVERY_URL = `${ISSUER}/.well-known/openid-configuration`;
const REVOKE_URL = `${ISSUER}/api/accounts/oauth/revoke`;
const ISSUED = 'oaiapp_issued';

// ------------------------------------------------------------------ fixtures

const keyPair = generateKeyPairSync('rsa', { modulusLength: 2048 });
const otherKeyPair = generateKeyPairSync('rsa', { modulusLength: 2048 });
const jwk: JsonWebKey = { ...keyPair.publicKey.export({ format: 'jwk' }), kid: 'key-1', alg: 'RS256', use: 'sig' };

function b64(value: unknown): string {
  return Buffer.from(typeof value === 'string' ? value : JSON.stringify(value)).toString('base64url');
}

function makeIdToken(
  claims: Record<string, unknown>,
  opts: { privateKey?: KeyObject; kid?: string; alg?: string } = {},
): string {
  const header = b64({ alg: opts.alg ?? 'RS256', kid: opts.kid ?? 'key-1', typ: 'JWT' });
  const payload = b64(claims);
  const signature = sign('RSA-SHA256', Buffer.from(`${header}.${payload}`), opts.privateKey ?? keyPair.privateKey);
  return `${header}.${payload}.${signature.toString('base64url')}`;
}

const NOW = 1_800_000_000_000;
const goodClaims = (over: Record<string, unknown> = {}) => ({
  iss: ISSUER,
  aud: ISSUED,
  nonce: 'n-1',
  exp: NOW / 1000 + 3600,
  email: 'user@example.com',
  ...over,
});

function memorySecrets() {
  const map = new Map<string, string>();
  return {
    map,
    getSecret: (id: string) => map.get(id) ?? null,
    setSecret: (id: string, value: string) => { map.set(id, value); },
  };
}

type Reply = { status: number; body?: unknown };

function jsonReply({ status, body }: Reply) {
  return { status, text: body === undefined ? '' : JSON.stringify(body) };
}

// ------------------------------------------------------------------ pure parts

describe('buildAuthorizeUrl', () => {
  const base = {
    hostId: 'urn:uuid:11111111-1111-1111-1111-111111111111',
    redirectUri: 'http://127.0.0.1:1455/auth/callback',
    state: 'st',
    nonce: 'no',
    challenge: 'ch',
  };

  it('registers dynamically on first sign-in and names the app', () => {
    const url = new URL(buildAuthorizeUrl({ ...base, clientId: null }));
    const q = url.searchParams;
    expect(`${url.origin}${url.pathname}`).toBe(`${ISSUER}/api/accounts/authorize`);
    expect(q.get('client_id')).toBe('dynamic_agent_client');
    expect(q.get('agent_name_hint')).toBe('Akaire');
    expect(q.get('ext_agent_host_id')).toBe(base.hostId);
    expect(q.get('response_type')).toBe('code');
    expect(q.get('redirect_uri')).toBe(base.redirectUri);
    expect(q.get('scope')?.split(' ')).toContain('chatgpt.tokens.use.direct');
    expect(q.get('resource')).toBe('https://api.openai.com/v1');
    expect(q.get('code_challenge_method')).toBe('S256');
    expect(q.get('code_challenge')).toBe('ch');
    expect(q.get('state')).toBe('st');
    expect(q.get('nonce')).toBe('no');
  });

  it('reuses the issued client id later, without the name hint but with the host id', () => {
    const q = new URL(buildAuthorizeUrl({ ...base, clientId: ISSUED })).searchParams;
    expect(q.get('client_id')).toBe(ISSUED);
    expect(q.has('agent_name_hint')).toBe(false);
    expect(q.get('ext_agent_host_id')).toBe(base.hostId);
    expect(q.has('id_token_hint')).toBe(false);
  });
});

describe('validateCallback', () => {
  const params = (entries: Record<string, string>) => new URLSearchParams(entries);

  it('returns the code and issued client id on first registration', () => {
    expect(validateCallback(params({ code: 'c', state: 's', client_id: ISSUED }), { state: 's', savedClientId: null }))
      .toEqual({ code: 'c', clientId: ISSUED });
  });

  it('rejects a state that does not match', () => {
    expect(() => validateCallback(params({ code: 'c', state: 'evil', client_id: ISSUED }), { state: 's', savedClientId: null }))
      .toThrow(expect.objectContaining({ code: 'state_mismatch' }));
  });

  it('rejects a missing client_id on first registration', () => {
    expect(() => validateCallback(params({ code: 'c', state: 's' }), { state: 's', savedClientId: null }))
      .toThrow(expect.objectContaining({ code: 'registration_incomplete' }));
  });

  it('rejects a client_id that differs from the saved one', () => {
    expect(() => validateCallback(params({ code: 'c', state: 's', client_id: 'oaiapp_other' }), { state: 's', savedClientId: ISSUED }))
      .toThrow(expect.objectContaining({ code: 'client_mismatch' }));
  });

  it('keeps the saved client id when the callback omits it', () => {
    expect(validateCallback(params({ code: 'c', state: 's' }), { state: 's', savedClientId: ISSUED }))
      .toEqual({ code: 'c', clientId: ISSUED });
  });

  it('stops on access_denied', () => {
    expect(() => validateCallback(params({ error: 'access_denied', state: 's' }), { state: 's', savedClientId: null }))
      .toThrow(expect.objectContaining({ code: 'access_denied' }));
  });

  it('rejects a callback without a code', () => {
    expect(() => validateCallback(params({ state: 's', client_id: ISSUED }), { state: 's', savedClientId: null }))
      .toThrow(expect.objectContaining({ code: 'invalid_callback' }));
  });
});

describe('credentials storage format', () => {
  it('round-trips a signed-in session', () => {
    const credentials = {
      clientId: ISSUED,
      session: { refreshToken: 'r', accessToken: 'a', accessTokenExpiresAt: 5, idToken: 'i', email: 'e@x.com' },
    };
    expect(parseCredentials(serializeCredentials(credentials))).toEqual(credentials);
  });

  it('treats a registration without tokens as signed out but keeps the client id', () => {
    const raw = serializeCredentials({ clientId: ISSUED, session: null });
    expect(parseCredentials(raw)).toEqual({ clientId: ISSUED, session: null });
  });

  it('treats malformed values as signed out', () => {
    expect(parseCredentials(null)).toBeNull();
    expect(parseCredentials('')).toBeNull();
    expect(parseCredentials('not json')).toBeNull();
    expect(parseCredentials('[]')).toBeNull();
    expect(parseCredentials(JSON.stringify({ refreshToken: 'r' }))).toBeNull();
    expect(parseCredentials(JSON.stringify({ clientId: ISSUED, refreshToken: 'r', accessToken: 5 })))
      .toEqual({ clientId: ISSUED, session: null });
  });
});

describe('verifyIdToken', () => {
  const verify = (idToken: string, over: { nonce?: string | null; clientId?: string } = {}) => verifyIdToken(idToken, {
    clientId: over.clientId ?? ISSUED,
    nonce: over.nonce === undefined ? 'n-1' : over.nonce,
    now: NOW,
    getKeys: () => Promise.resolve([jwk]),
  });

  it('accepts a valid token and returns the email', async () => {
    await expect(verify(makeIdToken(goodClaims()))).resolves.toEqual({ email: 'user@example.com' });
  });

  it('accepts an audience array that contains the client id', async () => {
    await expect(verify(makeIdToken(goodClaims({ aud: ['other', ISSUED] })))).resolves.toBeDefined();
  });

  it('skips the nonce check only when no nonce is expected (refresh)', async () => {
    const token = makeIdToken(goodClaims({ nonce: undefined }));
    await expect(verify(token, { nonce: null })).resolves.toBeDefined();
    await expect(verify(token)).rejects.toThrow(expect.objectContaining({ code: 'id_token_invalid' }));
  });

  it.each([
    ['wrong aud', goodClaims({ aud: 'oaiapp_someone_else' })],
    ['wrong nonce', goodClaims({ nonce: 'replayed' })],
    ['wrong issuer', goodClaims({ iss: 'https://evil.example' })],
    ['expired', goodClaims({ exp: NOW / 1000 - 3600 })],
  ])('rejects %s', async (_name, claims) => {
    await expect(verify(makeIdToken(claims))).rejects.toThrow(expect.objectContaining({ code: 'id_token_invalid' }));
  });

  it('rejects a token signed by a different key', async () => {
    const forged = makeIdToken(goodClaims(), { privateKey: otherKeyPair.privateKey });
    await expect(verify(forged)).rejects.toThrow(expect.objectContaining({ code: 'id_token_invalid' }));
  });

  it('rejects a tampered payload', async () => {
    const [header, , signature] = makeIdToken(goodClaims()).split('.');
    const tampered = `${header}.${b64(goodClaims({ email: 'admin@example.com' }))}.${signature}`;
    await expect(verify(tampered)).rejects.toThrow(expect.objectContaining({ code: 'id_token_invalid' }));
  });

  it('rejects algorithms other than RS256', async () => {
    const none = `${b64({ alg: 'none', kid: 'key-1' })}.${b64(goodClaims())}.`;
    await expect(verify(none)).rejects.toThrow(expect.objectContaining({ code: 'id_token_invalid' }));
    await expect(verify(makeIdToken(goodClaims(), { alg: 'HS256' }))).rejects.toThrow(expect.objectContaining({ code: 'id_token_invalid' }));
  });

  it('refetches the key set once when the kid is unknown', async () => {
    const getKeys = vi.fn((refetch: boolean) => Promise.resolve(refetch ? [jwk] : []));
    await expect(verifyIdToken(makeIdToken(goodClaims()), { clientId: ISSUED, nonce: 'n-1', now: NOW, getKeys }))
      .resolves.toBeDefined();
    expect(getKeys.mock.calls).toEqual([[false], [true]]);
  });
});

// -------------------------------------------------------------- stateful auth

type TokenParams = URLSearchParams;

function setup(opts: {
  /** Builds the callback query from the authorize URL; omit to never call back. */
  callback?: (authorize: URL) => URLSearchParams;
  port?: number;
  scope?: string;
  token?: (form: TokenParams, authorize: URL | null) => Reply;
  revoke?: Reply | 'throw';
  signInTimeoutMs?: number;
  secrets?: ReturnType<typeof memorySecrets>;
} = {}) {
  const secrets = opts.secrets ?? memorySecrets();
  const clock = { now: NOW };
  const opened: URL[] = [];
  const forms: Array<{ url: string; form: URLSearchParams }> = [];
  let deliver!: (params: URLSearchParams) => void;
  const waiting = new Promise<URLSearchParams>((resolve) => { deliver = resolve; });
  const listener: CallbackListener = {
    port: opts.port ?? 1455,
    waitForCallback: () => waiting,
    close: vi.fn(),
  };
  const listen = vi.fn(() => Promise.resolve(listener));

  const request: RequestFn = vi.fn((req) => {
    if (req.url === JWKS_URL) return Promise.resolve(jsonReply({ status: 200, body: { keys: [jwk] } }));
    if (req.url === DISCOVERY_URL) return Promise.resolve(jsonReply({ status: 200, body: { revocation_endpoint: REVOKE_URL } }));
    const form = new URLSearchParams(req.body ?? '');
    forms.push({ url: req.url, form });
    if (req.url === REVOKE_URL) {
      if (opts.revoke === 'throw') return Promise.reject(new Error('offline'));
      return Promise.resolve(jsonReply(opts.revoke ?? { status: 200 }));
    }
    if (req.url === TOKEN_URL) {
      const authorize = opened.at(-1) ?? null;
      const reply = opts.token
        ? opts.token(form, authorize)
        : defaultToken(form, authorize, opts.scope);
      return Promise.resolve(jsonReply(reply));
    }
    return Promise.reject(new Error(`unexpected request ${req.url}`));
  });

  const auth = new ChatGptAuth({
    request,
    secrets,
    listen,
    openUrl: (url) => {
      const parsed = new URL(url);
      opened.push(parsed);
      if (opts.callback) deliver(opts.callback(parsed));
    },
    now: () => clock.now,
    signInTimeoutMs: opts.signInTimeoutMs,
  });
  return { auth, secrets, clock, opened, forms, listener, listen, request };
}

function defaultToken(form: TokenParams, authorize: URL | null, scope?: string): Reply {
  if (form.get('grant_type') === 'refresh_token') {
    return {
      status: 200,
      body: { access_token: 'access-2', refresh_token: 'refresh-2', expires_in: 3600, scope: 'x' },
    };
  }
  const nonce = authorize?.searchParams.get('nonce') ?? '';
  return {
    status: 200,
    body: {
      access_token: 'access-1',
      refresh_token: 'refresh-1',
      token_type: 'Bearer',
      expires_in: 3600,
      scope: scope ?? 'openid profile email offline_access resource.invoke chatgpt.tokens.use.direct',
      id_token: makeIdToken(goodClaims({ aud: form.get('client_id'), nonce })),
    },
  };
}

const approve = (authorize: URL) => new URLSearchParams({
  code: 'auth-code',
  state: authorize.searchParams.get('state') ?? '',
  client_id: ISSUED,
  iss: ISSUER,
});

const signedIn = (over: Partial<{ accessToken: string; accessTokenExpiresAt: number; refreshToken: string }> = {}) =>
  serializeCredentials({
    clientId: ISSUED,
    session: {
      refreshToken: 'refresh-1',
      accessToken: 'access-1',
      accessTokenExpiresAt: NOW + 3_600_000,
      idToken: 'old-id-token',
      email: 'user@example.com',
      ...over,
    },
  });

afterEach(() => {
  vi.restoreAllMocks();
});

describe('ChatGptAuth.signIn', () => {
  it('registers, exchanges the code with the issued client id, verifies the ID token and stores the session', async () => {
    const h = setup({ callback: approve, port: 51234 });
    await expect(h.auth.signIn()).resolves.toEqual({ email: 'user@example.com' });

    const authorize = h.opened[0];
    expect(authorize.searchParams.get('client_id')).toBe('dynamic_agent_client');
    expect(authorize.searchParams.get('redirect_uri')).toBe('http://127.0.0.1:51234/auth/callback');

    const exchange = h.forms.find((f) => f.url === TOKEN_URL)!.form;
    expect(exchange.get('grant_type')).toBe('authorization_code');
    expect(exchange.get('client_id')).toBe(ISSUED);
    expect(exchange.get('client_id')).not.toBe('dynamic_agent_client');
    expect(exchange.get('code')).toBe('auth-code');
    expect(exchange.get('redirect_uri')).toBe(authorize.searchParams.get('redirect_uri'));
    expect(exchange.get('resource')).toBe('https://api.openai.com/v1');
    expect(exchange.has('client_secret')).toBe(false);
    const challenge = createHash('sha256').update(exchange.get('code_verifier') ?? '').digest('base64url');
    expect(challenge).toBe(authorize.searchParams.get('code_challenge'));

    expect(parseCredentials(h.secrets.getSecret(CREDENTIALS_SECRET))).toEqual({
      clientId: ISSUED,
      session: expect.objectContaining({
        refreshToken: 'refresh-1',
        accessToken: 'access-1',
        accessTokenExpiresAt: NOW + 3_600_000,
        email: 'user@example.com',
      }),
    });
    expect(h.secrets.getSecret(HOST_ID_SECRET)).toMatch(/^urn:uuid:[0-9a-f-]{36}$/);
    expect(h.auth.getStatus()).toEqual({ signedIn: true, email: 'user@example.com' });
    expect(h.listener.close).toHaveBeenCalled();
  });

  it('uses the saved client id and the same host id on the next sign-in', async () => {
    const h = setup({ callback: approve });
    await h.auth.signIn();
    const hostId = h.secrets.getSecret(HOST_ID_SECRET);

    const second = setup({ callback: approve, secrets: h.secrets });
    await second.auth.signIn();
    const q = second.opened[0].searchParams;
    expect(q.get('client_id')).toBe(ISSUED);
    expect(q.has('agent_name_hint')).toBe(false);
    expect(q.get('ext_agent_host_id')).toBe(hostId);
  });

  it('does not exchange the code when the user denies access', async () => {
    const h = setup({
      callback: (authorize) => new URLSearchParams({ error: 'access_denied', state: authorize.searchParams.get('state') ?? '' }),
    });
    await expect(h.auth.signIn()).rejects.toThrow(expect.objectContaining({ code: 'access_denied' }));
    expect(h.forms.some((f) => f.url === TOKEN_URL)).toBe(false);
    expect(h.secrets.getSecret(CREDENTIALS_SECRET)).toBeNull();
    expect(h.listener.close).toHaveBeenCalled();
  });

  it('does not exchange the code when the state is wrong', async () => {
    const h = setup({ callback: () => new URLSearchParams({ code: 'c', state: 'forged', client_id: ISSUED }) });
    await expect(h.auth.signIn()).rejects.toThrow(expect.objectContaining({ code: 'state_mismatch' }));
    expect(h.forms.some((f) => f.url === TOKEN_URL)).toBe(false);
  });

  it('stores nothing when the plan scope was not granted', async () => {
    const h = setup({ callback: approve, scope: 'openid profile email offline_access' });
    await expect(h.auth.signIn()).rejects.toThrow(expect.objectContaining({ code: 'plan_scope_missing' }));
    expect(h.secrets.getSecret(CREDENTIALS_SECRET)).toBeNull();
  });

  it('stores nothing when the ID token nonce does not match', async () => {
    const h = setup({
      callback: approve,
      token: (form) => ({
        status: 200,
        body: {
          access_token: 'a',
          refresh_token: 'r',
          expires_in: 3600,
          scope: 'chatgpt.tokens.use.direct',
          id_token: makeIdToken(goodClaims({ aud: form.get('client_id'), nonce: 'someone-elses' })),
        },
      }),
    });
    await expect(h.auth.signIn()).rejects.toThrow(expect.objectContaining({ code: 'id_token_invalid' }));
    expect(h.secrets.getSecret(CREDENTIALS_SECRET)).toBeNull();
  });

  it('reports token endpoint errors without echoing the response body', async () => {
    const h = setup({
      callback: approve,
      token: () => ({ status: 400, body: { error: 'invalid_request', error_description: 'bad code', code: 'SECRET-LOOKING-VALUE' } }),
    });
    const error = await h.auth.signIn().catch((e: unknown) => e);
    expect(error).toBeInstanceOf(ChatGptError);
    expect((error as ChatGptError).message).toContain('invalid_request');
    expect((error as ChatGptError).message).not.toContain('SECRET-LOOKING-VALUE');
  });

  it('times out, closes the listener and does not call the token endpoint', async () => {
    const h = setup({ signInTimeoutMs: 20 });
    await expect(h.auth.signIn()).rejects.toThrow(expect.objectContaining({ code: 'timeout' }));
    expect(h.listener.close).toHaveBeenCalled();
    expect(h.auth.isSigningIn()).toBe(false);
  });

  it('can be cancelled while waiting for the browser', async () => {
    const h = setup();
    const pending = h.auth.signIn();
    await vi.waitFor(() => expect(h.auth.isSigningIn()).toBe(true));
    h.auth.cancelSignIn();
    await expect(pending).rejects.toThrow(expect.objectContaining({ code: 'cancelled' }));
    expect(h.listener.close).toHaveBeenCalled();
    expect(h.auth.isSigningIn()).toBe(false);
  });
});

describe('ChatGptAuth.getAccessToken', () => {
  it('returns the stored token without a request while it is fresh', async () => {
    const h = setup();
    h.secrets.setSecret(CREDENTIALS_SECRET, signedIn());
    await expect(h.auth.getAccessToken()).resolves.toBe('access-1');
    expect(h.request).not.toHaveBeenCalled();
  });

  it('requires sign-in when nothing is stored', async () => {
    await expect(setup().auth.getAccessToken()).rejects.toThrow(expect.objectContaining({ code: 'sign_in_required' }));
  });

  it('refreshes a token that expires within a minute and saves the rotated refresh token', async () => {
    const h = setup();
    h.secrets.setSecret(CREDENTIALS_SECRET, signedIn({ accessTokenExpiresAt: NOW + 30_000 }));
    await expect(h.auth.getAccessToken()).resolves.toBe('access-2');

    const refresh = h.forms.find((f) => f.url === TOKEN_URL)!.form;
    expect(refresh.get('grant_type')).toBe('refresh_token');
    expect(refresh.get('client_id')).toBe(ISSUED);
    expect(refresh.get('refresh_token')).toBe('refresh-1');
    expect(refresh.get('resource')).toBe('https://api.openai.com/v1');
    expect(refresh.has('scope')).toBe(false);
    expect(parseCredentials(h.secrets.getSecret(CREDENTIALS_SECRET))?.session).toMatchObject({
      refreshToken: 'refresh-2',
      accessToken: 'access-2',
      accessTokenExpiresAt: NOW + 3_600_000,
      email: 'user@example.com',
    });
  });

  it('runs one refresh for concurrent callers', async () => {
    const h = setup();
    h.secrets.setSecret(CREDENTIALS_SECRET, signedIn({ accessTokenExpiresAt: NOW }));
    const tokens = await Promise.all([h.auth.getAccessToken(), h.auth.getAccessToken(), h.auth.getAccessToken()]);
    expect(tokens).toEqual(['access-2', 'access-2', 'access-2']);
    expect(h.forms.filter((f) => f.url === TOKEN_URL)).toHaveLength(1);
  });

  it.each([
    'invalid_grant',
    'invalid_refresh_token',
    'token_expired',
    'refresh_token_expired',
    'refresh_token_invalidated',
    'refresh_token_reused',
  ])('clears the tokens but keeps client and host ids on %s', async (error) => {
    const h = setup({ token: () => ({ status: 400, body: { error } }) });
    h.secrets.setSecret(CREDENTIALS_SECRET, signedIn({ accessTokenExpiresAt: NOW }));
    h.secrets.setSecret(HOST_ID_SECRET, 'urn:uuid:11111111-1111-1111-1111-111111111111');

    await expect(h.auth.getAccessToken()).rejects.toThrow(expect.objectContaining({ code: 'sign_in_required' }));
    expect(parseCredentials(h.secrets.getSecret(CREDENTIALS_SECRET))).toEqual({ clientId: ISSUED, session: null });
    expect(h.secrets.getSecret(HOST_ID_SECRET)).toBe('urn:uuid:11111111-1111-1111-1111-111111111111');
    expect(h.auth.getStatus()).toEqual({ signedIn: false });
    await expect(h.auth.getAccessToken()).rejects.toThrow(expect.objectContaining({ code: 'sign_in_required' }));
  });

  it('keeps the tokens when the refresh fails for a transient reason', async () => {
    const h = setup({ token: () => ({ status: 503, body: { error: 'temporarily_unavailable' } }) });
    h.secrets.setSecret(CREDENTIALS_SECRET, signedIn({ accessTokenExpiresAt: NOW }));
    await expect(h.auth.getAccessToken()).rejects.toThrow(expect.objectContaining({ code: 'token_request_failed' }));
    expect(h.auth.getStatus().signedIn).toBe(true);
  });

  it('drops a refresh result that arrives after sign-out', async () => {
    let release!: () => void;
    const gate = new Promise<void>((resolve) => { release = resolve; });
    const h = setup();
    h.secrets.setSecret(CREDENTIALS_SECRET, signedIn({ accessTokenExpiresAt: NOW }));
    const original = h.request;
    const slow: RequestFn = async (req) => {
      const reply = await original(req);
      if (req.url === TOKEN_URL) await gate;
      return reply;
    };
    const auth = new ChatGptAuth({
      request: slow,
      secrets: h.secrets,
      listen: h.listen,
      openUrl: () => undefined,
      now: () => NOW,
    });

    const pending = auth.getAccessToken();
    await vi.waitFor(() => expect(original).toHaveBeenCalled());
    await auth.signOut();
    release();
    await expect(pending).rejects.toThrow(expect.objectContaining({ code: 'sign_in_required' }));
    expect(parseCredentials(h.secrets.getSecret(CREDENTIALS_SECRET))).toEqual({ clientId: ISSUED, session: null });
  });
});

describe('ChatGptAuth.refreshAfterUnauthorized', () => {
  it('reuses a newer token that another caller already stored', async () => {
    const h = setup();
    h.secrets.setSecret(CREDENTIALS_SECRET, signedIn({ accessToken: 'newer' }));
    await expect(h.auth.refreshAfterUnauthorized('older')).resolves.toBe('newer');
    expect(h.request).not.toHaveBeenCalled();
  });

  it('refreshes when the rejected token is still the stored one', async () => {
    const h = setup();
    h.secrets.setSecret(CREDENTIALS_SECRET, signedIn());
    await expect(h.auth.refreshAfterUnauthorized('access-1')).resolves.toBe('access-2');
  });
});

describe('ChatGptAuth.discardRejectedSession', () => {
  it('signs out when the rejected token is still the stored one, keeping the client id', () => {
    const h = setup();
    h.secrets.setSecret(CREDENTIALS_SECRET, signedIn({ accessToken: 'rejected' }));
    h.auth.discardRejectedSession('rejected');
    expect(parseCredentials(h.secrets.getSecret(CREDENTIALS_SECRET))).toEqual({ clientId: ISSUED, session: null });
    expect(h.auth.getStatus()).toEqual({ signedIn: false });
  });

  it('leaves a newer session alone', () => {
    const h = setup();
    h.secrets.setSecret(CREDENTIALS_SECRET, signedIn({ accessToken: 'newer' }));
    h.auth.discardRejectedSession('older');
    expect(h.auth.getStatus().signedIn).toBe(true);
  });

  it('requires sign-in after the API refuses both the stored and the refreshed token', async () => {
    const h = setup();
    h.secrets.setSecret(CREDENTIALS_SECRET, signedIn());
    const api: RequestFn = (req) => (
      req.url.startsWith('https://api.openai.com')
        ? Promise.resolve({ status: 401, text: '' })
        : h.request(req)
    );
    const client = new ChatGptClient({ request: api, tokens: h.auth });

    await expect(client.respond({ model: 'm', instructions: 'i', input: [] }))
      .rejects.toThrow(expect.objectContaining({ code: 'unauthorized' }));
    expect(h.auth.getStatus()).toEqual({ signedIn: false });
    expect(parseCredentials(h.secrets.getSecret(CREDENTIALS_SECRET))).toEqual({ clientId: ISSUED, session: null });
    await expect(client.listModels()).rejects.toThrow(expect.objectContaining({ code: 'sign_in_required' }));
  });
});

describe('ChatGptAuth.signOut', () => {
  it('revokes the refresh token and clears the tokens, keeping the client id', async () => {
    const h = setup();
    h.secrets.setSecret(CREDENTIALS_SECRET, signedIn());
    await expect(h.auth.signOut()).resolves.toEqual({ revoked: true });

    const revoke = h.forms.find((f) => f.url === REVOKE_URL)!.form;
    expect(Object.fromEntries(revoke)).toEqual({
      token: 'refresh-1',
      token_type_hint: 'refresh_token',
      client_id: ISSUED,
    });
    expect(parseCredentials(h.secrets.getSecret(CREDENTIALS_SECRET))).toEqual({ clientId: ISSUED, session: null });
  });

  it('clears the tokens even when revoking fails, and never logs them', async () => {
    const h = setup({ revoke: 'throw' });
    h.secrets.setSecret(CREDENTIALS_SECRET, signedIn());
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => undefined);

    await expect(h.auth.signOut()).resolves.toEqual({ revoked: false });
    expect(h.auth.getStatus().signedIn).toBe(false);
    expect(JSON.stringify(warn.mock.calls)).not.toContain('refresh-1');
  });

  it('reports a non-200 revoke as not revoked but still signs out', async () => {
    const h = setup({ revoke: { status: 500 } });
    h.secrets.setSecret(CREDENTIALS_SECRET, signedIn());
    await expect(h.auth.signOut()).resolves.toEqual({ revoked: false });
    expect(h.auth.getStatus().signedIn).toBe(false);
  });
});
