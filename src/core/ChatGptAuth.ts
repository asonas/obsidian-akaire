import {
  createHash,
  createPublicKey,
  randomBytes,
  randomUUID,
  verify as verifySignature,
  type JsonWebKey,
} from 'node:crypto';
import { log } from '../util/logger';
import { ChatGptError, signInRequiredError } from './ChatGptError';
import { CALLBACK_PATH, type CallbackListener } from './ChatGptLoopback';

export type HttpResponse = { status: number; text: string };

export type RequestFn = (request: {
  url: string;
  method: string;
  headers: Record<string, string>;
  body?: string;
  throw: boolean;
}) => Promise<HttpResponse>;

export type SecretStore = {
  getSecret(id: string): string | null;
  setSecret(id: string, secret: string): void;
};

/** What ChatGptClient needs from the auth side. */
export type TokenSource = {
  getAccessToken(): Promise<string>;
  /** Called after a 401. `rejectedToken` is the access token the API refused. */
  refreshAfterUnauthorized(rejectedToken: string): Promise<string>;
  /**
   * Called when even a freshly refreshed token was refused: signs this device
   * out (keeping the client id) so the user is asked to sign in again.
   */
  discardRejectedSession(rejectedToken: string): void;
};

export const ISSUER = 'https://auth.openai.com';
export const RESOURCE = 'https://api.openai.com/v1';
const AUTHORIZE_URL = `${ISSUER}/api/accounts/authorize`;
const TOKEN_URL = `${ISSUER}/api/accounts/oauth/token`;
const JWKS_URL = `${ISSUER}/.well-known/jwks.json`;
const DISCOVERY_URL = `${ISSUER}/.well-known/openid-configuration`;
const DYNAMIC_CLIENT_ID = 'dynamic_agent_client';
const AGENT_NAME = 'Akaire';
const PLAN_SCOPE = 'chatgpt.tokens.use.direct';
export const SCOPE = `openid profile email offline_access resource.invoke ${PLAN_SCOPE}`;
export const PREFERRED_PORT = 1455;
export const HOST_ID_SECRET = 'akaire-chatgpt-host-id';
export const CREDENTIALS_SECRET = 'akaire-chatgpt-credentials';
const REFRESH_MARGIN_MS = 60_000;
const CLOCK_SKEW_MS = 60_000;
const DEFAULT_EXPIRES_IN_S = 300;
const DEFAULT_SIGN_IN_TIMEOUT_MS = 5 * 60_000;

// Token endpoint errors that mean the refresh token can never work again.
const REFRESH_FATAL_ERRORS = new Set([
  'invalid_grant',
  'invalid_refresh_token',
  'token_expired',
  'refresh_token_expired',
  'refresh_token_invalidated',
  'refresh_token_reused',
]);

// ---------------------------------------------------------------- stored data

export type ChatGptSession = {
  refreshToken: string;
  accessToken: string;
  /** epoch milliseconds */
  accessTokenExpiresAt: number;
  idToken: string;
  email?: string;
};

/**
 * `session: null` means "registered, but signed out": the issued client id is
 * kept so the next sign-in reuses it instead of registering a new client.
 */
export type ChatGptCredentials = {
  clientId: string;
  session: ChatGptSession | null;
};

export function parseCredentials(raw: string | null): ChatGptCredentials | null {
  if (!raw) return null;
  const value = parseObject(raw);
  if (!value || typeof value.clientId !== 'string' || !value.clientId) return null;
  const { refreshToken, accessToken, accessTokenExpiresAt, idToken, email } = value;
  if (
    typeof refreshToken !== 'string' || !refreshToken
    || typeof accessToken !== 'string' || !accessToken
    || typeof accessTokenExpiresAt !== 'number' || !Number.isFinite(accessTokenExpiresAt)
    || typeof idToken !== 'string'
  ) {
    return { clientId: value.clientId, session: null };
  }
  return {
    clientId: value.clientId,
    session: {
      refreshToken,
      accessToken,
      accessTokenExpiresAt,
      idToken,
      ...(typeof email === 'string' && email ? { email } : {}),
    },
  };
}

export function serializeCredentials(credentials: ChatGptCredentials): string {
  return JSON.stringify({ clientId: credentials.clientId, ...credentials.session });
}

// ------------------------------------------------------------------ pure parts

function base64url(buffer: Buffer): string {
  return buffer.toString('base64url');
}

export function createPkce(): { verifier: string; challenge: string } {
  const verifier = base64url(randomBytes(32));
  return { verifier, challenge: base64url(createHash('sha256').update(verifier).digest()) };
}

export function buildAuthorizeUrl(params: {
  /** The issued client id, or null for the first (dynamic) registration. */
  clientId: string | null;
  hostId: string;
  redirectUri: string;
  state: string;
  nonce: string;
  challenge: string;
}): string {
  const url = new URL(AUTHORIZE_URL);
  const query: Record<string, string> = {
    client_id: params.clientId ?? DYNAMIC_CLIENT_ID,
    ...(params.clientId === null ? { agent_name_hint: AGENT_NAME } : {}),
    ext_agent_host_id: params.hostId,
    response_type: 'code',
    redirect_uri: params.redirectUri,
    scope: SCOPE,
    resource: RESOURCE,
    state: params.state,
    nonce: params.nonce,
    code_challenge_method: 'S256',
    code_challenge: params.challenge,
  };
  for (const [key, value] of Object.entries(query)) url.searchParams.set(key, value);
  return url.toString();
}

function plain(text: string, max: number): string {
  // eslint-disable-next-line no-control-regex
  return text.replace(/[\u0000-\u001f\u007f]/g, ' ').trim().slice(0, max);
}

export function validateCallback(
  params: URLSearchParams,
  expected: { state: string; savedClientId: string | null },
): { code: string; clientId: string } {
  const error = params.get('error');
  if (error) {
    if (error === 'access_denied') {
      throw new ChatGptError('access_denied', 'ChatGPT でのサインインが許可されませんでした。');
    }
    throw new ChatGptError('invalid_callback', `ChatGPT のサインインに失敗しました: ${plain(error, 80)}`);
  }
  if (params.get('state') !== expected.state) {
    throw new ChatGptError('state_mismatch', 'サインインの応答を検証できませんでした (state が一致しません)。もう一度お試しください。');
  }
  const code = params.get('code');
  if (!code) {
    throw new ChatGptError('invalid_callback', 'サインインの応答に認可コードが含まれていません。');
  }
  const issued = params.get('client_id');
  if (expected.savedClientId === null) {
    if (!issued) {
      throw new ChatGptError('registration_incomplete', 'このアプリの登録が完了しませんでした。もう一度お試しください。');
    }
    return { code, clientId: issued };
  }
  if (issued && issued !== expected.savedClientId) {
    throw new ChatGptError('client_mismatch', 'サインインの応答が、登録済みのアプリと一致しません。');
  }
  return { code, clientId: expected.savedClientId };
}

function parseObject(text: string): Record<string, unknown> | null {
  try {
    const value: unknown = JSON.parse(text);
    return typeof value === 'object' && value !== null && !Array.isArray(value)
      ? value as Record<string, unknown>
      : null;
  } catch {
    return null;
  }
}

function decodeSegment(segment: string): Record<string, unknown> | null {
  try {
    return parseObject(Buffer.from(segment, 'base64url').toString('utf8'));
  } catch {
    return null;
  }
}

function invalidIdToken(reason: string): ChatGptError {
  return new ChatGptError('id_token_invalid', `ChatGPT の ID トークンを検証できませんでした (${reason})。`);
}

/**
 * Verifies an RS256 ID token: signature against the issuer's JWKS, iss, aud,
 * exp and (when `nonce` is given) nonce. `getKeys(true)` must bypass any cache;
 * it is called once if the token's `kid` is not in the cached key set.
 */
export async function verifyIdToken(
  idToken: string,
  expected: {
    clientId: string;
    /** Required at code exchange. Refresh responses carry no nonce. */
    nonce: string | null;
    now: number;
    getKeys: (refetch: boolean) => Promise<JsonWebKey[]>;
  },
): Promise<{ email?: string }> {
  const parts = idToken.split('.');
  if (parts.length !== 3) throw invalidIdToken('format');
  const header = decodeSegment(parts[0]);
  const payload = decodeSegment(parts[1]);
  if (!header || !payload) throw invalidIdToken('format');
  if (header.alg !== 'RS256') throw invalidIdToken('alg');

  const signingInput = Buffer.from(`${parts[0]}.${parts[1]}`);
  const signature = Buffer.from(parts[2], 'base64url');
  const matchesKey = (keys: JsonWebKey[]): boolean => {
    const jwk = keys.find((key) => key.kid === header.kid);
    if (!jwk) return false;
    try {
      return verifySignature('RSA-SHA256', signingInput, createPublicKey({ key: jwk, format: 'jwk' }), signature);
    } catch {
      return false;
    }
  };
  const cached = await expected.getKeys(false);
  const keyKnown = cached.some((key) => key.kid === header.kid);
  const keys = keyKnown ? cached : await expected.getKeys(true);
  if (!matchesKey(keys)) throw invalidIdToken('signature');

  if (payload.iss !== ISSUER) throw invalidIdToken('iss');
  const audience = payload.aud;
  const audienceOk = typeof audience === 'string'
    ? audience === expected.clientId
    : Array.isArray(audience) && audience.includes(expected.clientId);
  if (!audienceOk) throw invalidIdToken('aud');
  if (expected.nonce !== null && payload.nonce !== expected.nonce) throw invalidIdToken('nonce');
  if (typeof payload.exp !== 'number' || payload.exp * 1000 <= expected.now - CLOCK_SKEW_MS) {
    throw invalidIdToken('exp');
  }
  return typeof payload.email === 'string' && payload.email ? { email: payload.email } : {};
}

// ------------------------------------------------------------------ token I/O

type TokenSet = {
  accessToken: string;
  refreshToken?: string;
  idToken?: string;
  expiresInMs: number;
  scope?: string;
};

type TokenOutcome =
  | { ok: true; tokens: TokenSet }
  | { ok: false; status: number; error?: string; description?: string };

function parseTokenSet(body: Record<string, unknown>): TokenSet | null {
  if (typeof body.access_token !== 'string' || !body.access_token) return null;
  const expiresIn = typeof body.expires_in === 'number' && body.expires_in > 0
    ? body.expires_in
    : DEFAULT_EXPIRES_IN_S;
  return {
    accessToken: body.access_token,
    expiresInMs: expiresIn * 1000,
    ...(typeof body.refresh_token === 'string' && body.refresh_token ? { refreshToken: body.refresh_token } : {}),
    ...(typeof body.id_token === 'string' && body.id_token ? { idToken: body.id_token } : {}),
    ...(typeof body.scope === 'string' ? { scope: body.scope } : {}),
  };
}

function tokenFailure(outcome: Extract<TokenOutcome, { ok: false }>): ChatGptError {
  const detail = [outcome.error, outcome.description].filter(Boolean).join(': ');
  return new ChatGptError(
    'token_request_failed',
    `ChatGPT のトークン取得に失敗しました (HTTP ${outcome.status}${detail ? `, ${detail}` : ''})。`,
  );
}

// ----------------------------------------------------------------------- auth

export type ChatGptAuthDeps = {
  request: RequestFn;
  secrets: SecretStore;
  listen: (preferredPort: number) => Promise<CallbackListener>;
  openUrl: (url: string) => void;
  now?: () => number;
  signInTimeoutMs?: number;
};

export type ChatGptStatus = { signedIn: boolean; email?: string };

export class ChatGptAuth implements TokenSource {
  private readonly now: () => number;
  private readonly signInTimeoutMs: number;
  private refreshInFlight: Promise<ChatGptSession> | null = null;
  private activeSignIn: { cancel: () => void } | null = null;
  private jwks: JsonWebKey[] | null = null;

  constructor(private readonly deps: ChatGptAuthDeps) {
    this.now = deps.now ?? Date.now;
    this.signInTimeoutMs = deps.signInTimeoutMs ?? DEFAULT_SIGN_IN_TIMEOUT_MS;
  }

  getStatus(): ChatGptStatus {
    const session = this.loadCredentials()?.session;
    return session ? { signedIn: true, ...(session.email ? { email: session.email } : {}) } : { signedIn: false };
  }

  isSigningIn(): boolean {
    return this.activeSignIn !== null;
  }

  /** Stops a pending sign-in and closes its loopback listener. */
  cancelSignIn(): void {
    this.activeSignIn?.cancel();
  }

  async signIn(): Promise<{ email?: string }> {
    this.cancelSignIn();
    const hostId = this.getHostId();
    const savedClientId = this.loadCredentials()?.clientId ?? null;
    const pkce = createPkce();
    const state = base64url(randomBytes(16));
    const nonce = base64url(randomBytes(16));

    const listener = await this.deps.listen(PREFERRED_PORT);
    let params: URLSearchParams;
    let redirectUri: string;
    try {
      redirectUri = `http://127.0.0.1:${listener.port}${CALLBACK_PATH}`;
      const pending = listener.waitForCallback();
      this.deps.openUrl(buildAuthorizeUrl({
        clientId: savedClientId,
        hostId,
        redirectUri,
        state,
        nonce,
        challenge: pkce.challenge,
      }));
      params = await this.waitUntilCallback(pending);
    } finally {
      listener.close();
    }

    const callback = validateCallback(params, { state, savedClientId });
    const outcome = await this.postToken({
      grant_type: 'authorization_code',
      client_id: callback.clientId,
      code: callback.code,
      code_verifier: pkce.verifier,
      redirect_uri: redirectUri,
      resource: RESOURCE,
    });
    if (!outcome.ok) throw tokenFailure(outcome);
    const { tokens } = outcome;
    if (!tokens.scope?.split(/\s+/).includes(PLAN_SCOPE)) {
      throw new ChatGptError('plan_scope_missing', 'ChatGPT プランの使用が許可されませんでした。もう一度サインインして、権限を許可してください。');
    }
    if (!tokens.refreshToken || !tokens.idToken) {
      throw new ChatGptError('bad_response', 'ChatGPT のトークン応答が不完全でした。');
    }
    const { email } = await verifyIdToken(tokens.idToken, {
      clientId: callback.clientId,
      nonce,
      now: this.now(),
      getKeys: (refetch) => this.getJwks(refetch),
    });

    this.saveCredentials({
      clientId: callback.clientId,
      session: {
        refreshToken: tokens.refreshToken,
        accessToken: tokens.accessToken,
        accessTokenExpiresAt: this.now() + tokens.expiresInMs,
        idToken: tokens.idToken,
        ...(email ? { email } : {}),
      },
    });
    return email ? { email } : {};
  }

  /**
   * Drops the tokens on this device first, then asks the server to revoke the
   * refresh token. A failed revoke does not keep the user signed in.
   */
  async signOut(): Promise<{ revoked: boolean }> {
    this.cancelSignIn();
    const credentials = this.loadCredentials();
    if (!credentials) return { revoked: true };
    const refreshToken = credentials.session?.refreshToken;
    this.saveCredentials({ clientId: credentials.clientId, session: null });
    if (!refreshToken) return { revoked: true };
    try {
      return { revoked: await this.revoke(refreshToken, credentials.clientId) };
    } catch {
      log('warn', 'chatgpt revoke request failed');
      return { revoked: false };
    }
  }

  async getAccessToken(): Promise<string> {
    const session = this.loadCredentials()?.session;
    if (!session) throw signInRequiredError();
    if (session.accessTokenExpiresAt - this.now() > REFRESH_MARGIN_MS) return session.accessToken;
    return (await this.refresh()).accessToken;
  }

  async refreshAfterUnauthorized(rejectedToken: string): Promise<string> {
    const session = this.loadCredentials()?.session;
    if (!session) throw signInRequiredError();
    // Another caller may already have rotated the tokens since this one read them.
    if (session.accessToken !== rejectedToken
      && session.accessTokenExpiresAt - this.now() > REFRESH_MARGIN_MS) {
      return session.accessToken;
    }
    return (await this.refresh()).accessToken;
  }

  discardRejectedSession(rejectedToken: string): void {
    const credentials = this.loadCredentials();
    // A newer token means another caller already renewed the session; leave it.
    if (credentials?.session?.accessToken !== rejectedToken) return;
    this.saveCredentials({ clientId: credentials.clientId, session: null });
  }

  // ---------------------------------------------------------------- internals

  private refresh(): Promise<ChatGptSession> {
    // Refresh tokens rotate, so two refreshes in flight would invalidate each other.
    this.refreshInFlight ??= this.doRefresh().finally(() => {
      this.refreshInFlight = null;
    });
    return this.refreshInFlight;
  }

  private async doRefresh(): Promise<ChatGptSession> {
    const credentials = this.loadCredentials();
    if (!credentials?.session) throw signInRequiredError();
    const used = credentials.session;

    const outcome = await this.postToken({
      grant_type: 'refresh_token',
      client_id: credentials.clientId,
      refresh_token: used.refreshToken,
      resource: RESOURCE,
    });
    if (!outcome.ok) {
      if (outcome.error && REFRESH_FATAL_ERRORS.has(outcome.error)) {
        const current = this.loadCredentials();
        if (current?.session?.refreshToken === used.refreshToken) {
          this.saveCredentials({ clientId: credentials.clientId, session: null });
        }
        throw signInRequiredError();
      }
      throw tokenFailure(outcome);
    }

    // The user may have signed out, or in again, while the request was in flight.
    const current = this.loadCredentials();
    if (!current?.session) throw signInRequiredError();
    if (current.session.refreshToken !== used.refreshToken) return current.session;

    const { tokens } = outcome;
    const next: ChatGptSession = {
      refreshToken: tokens.refreshToken ?? used.refreshToken,
      accessToken: tokens.accessToken,
      accessTokenExpiresAt: this.now() + tokens.expiresInMs,
      idToken: tokens.idToken ?? used.idToken,
      ...(used.email ? { email: used.email } : {}),
    };
    // Persist the rotated refresh token before anyone can use the new access token.
    this.saveCredentials({ clientId: credentials.clientId, session: next });
    return next;
  }

  private async waitUntilCallback(pending: Promise<URLSearchParams>): Promise<URLSearchParams> {
    let timer: number | undefined;
    let cancel!: () => void;
    const stopped = new Promise<never>((_resolve, reject) => {
      timer = window.setTimeout(() => {
        reject(new ChatGptError('timeout', 'ChatGPT でのサインインがタイムアウトしました。もう一度お試しください。'));
      }, this.signInTimeoutMs);
      cancel = () => {
        reject(new ChatGptError('cancelled', 'サインインをキャンセルしました。'));
      };
    });
    const handle = { cancel };
    this.activeSignIn = handle;
    try {
      return await Promise.race([pending, stopped]);
    } finally {
      window.clearTimeout(timer);
      if (this.activeSignIn === handle) this.activeSignIn = null;
    }
  }

  private async postForm(url: string, fields: Record<string, string>): Promise<{ status: number; body: Record<string, unknown> | null }> {
    try {
      const response = await this.deps.request({
        url,
        method: 'POST',
        headers: {
          'Content-Type': 'application/x-www-form-urlencoded',
          Accept: 'application/json',
        },
        body: new URLSearchParams(fields).toString(),
        throw: false,
      });
      return { status: response.status, body: parseObject(response.text) };
    } catch (error) {
      throw new ChatGptError('network', `ChatGPT との通信に失敗しました: ${plain((error as Error).message ?? '', 120)}`);
    }
  }

  private async postToken(fields: Record<string, string>): Promise<TokenOutcome> {
    const { status, body } = await this.postForm(TOKEN_URL, fields);
    const tokens = status >= 200 && status < 300 && body ? parseTokenSet(body) : null;
    if (tokens) return { ok: true, tokens };
    return {
      ok: false,
      status,
      ...(typeof body?.error === 'string' ? { error: plain(body.error, 80) } : {}),
      ...(typeof body?.error_description === 'string' ? { description: plain(body.error_description, 200) } : {}),
    };
  }

  private async revoke(refreshToken: string, clientId: string): Promise<boolean> {
    const discovery = await this.deps.request({
      url: DISCOVERY_URL,
      method: 'GET',
      headers: { Accept: 'application/json' },
      throw: false,
    });
    const endpoint = parseObject(discovery.text)?.revocation_endpoint;
    if (typeof endpoint !== 'string' || !endpoint.startsWith('https://')) return false;
    const { status } = await this.postForm(endpoint, {
      token: refreshToken,
      token_type_hint: 'refresh_token',
      client_id: clientId,
    });
    return status >= 200 && status < 300;
  }

  private async getJwks(refetch: boolean): Promise<JsonWebKey[]> {
    if (this.jwks && !refetch) return this.jwks;
    const response = await this.deps.request({
      url: JWKS_URL,
      method: 'GET',
      headers: { Accept: 'application/json' },
      throw: false,
    });
    const keys = parseObject(response.text)?.keys;
    if (response.status !== 200 || !Array.isArray(keys)) {
      throw new ChatGptError('bad_response', 'ChatGPT の署名鍵を取得できませんでした。');
    }
    this.jwks = keys.filter((key): key is JsonWebKey => typeof key === 'object' && key !== null);
    return this.jwks;
  }

  private getHostId(): string {
    const existing = this.deps.secrets.getSecret(HOST_ID_SECRET);
    if (existing && /^urn:uuid:[0-9a-f-]{36}$/i.test(existing)) return existing;
    const created = `urn:uuid:${randomUUID()}`;
    this.deps.secrets.setSecret(HOST_ID_SECRET, created);
    return created;
  }

  private loadCredentials(): ChatGptCredentials | null {
    return parseCredentials(this.deps.secrets.getSecret(CREDENTIALS_SECRET));
  }

  private saveCredentials(credentials: ChatGptCredentials): void {
    this.deps.secrets.setSecret(CREDENTIALS_SECRET, serializeCredentials(credentials));
  }
}
