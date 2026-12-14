import { ChatGptError, type ChatGptErrorCode } from './ChatGptError';
import type { HttpResponse, RequestFn, TokenSource } from './ChatGptAuth';

const API_BASE = 'https://api.openai.com/v1';
const DEFAULT_TIMEOUT_MS = 180_000;

export type ChatGptInputMessage = { role: 'user' | 'assistant'; content: string };

export type ChatGptRespondArgs = {
  model: string;
  instructions: string;
  input: ChatGptInputMessage[];
  /** Asks for a JSON object matching `schema` (json_schema, not strict). */
  format?: { name: string; schema: unknown };
};

export type ChatGptResponder = {
  respond(args: ChatGptRespondArgs): Promise<string>;
};

// ------------------------------------------------------------------- errors

const KNOWN_CODES: Array<[string, ChatGptErrorCode, string]> = [
  [
    'subscription_sharing_usage_limit_exceeded',
    'usage_limit_exceeded',
    '使用量の上限に達しました。ChatGPT の設定でプランまたはこのアプリの上限を確認してください。',
  ],
  [
    'subscription_sharing_usage_unavailable',
    'usage_unavailable',
    'ChatGPT プランの使用量を確認できませんでした。しばらくしてから、もう一度お試しください。',
  ],
  [
    'subscription_sharing_user_not_eligible',
    'not_eligible',
    'この ChatGPT アカウントは、このアプリでのプラン利用の対象外です。ChatGPT の設定でプランを確認してください。',
  ],
];

/** Maps ChatGPT's usage error codes found anywhere in `text` to a typed error. */
function knownCodeError(text: string): ChatGptError | null {
  for (const [needle, code, message] of KNOWN_CODES) {
    if (text.includes(needle)) return new ChatGptError(code, message);
  }
  return null;
}

function parseJson(text: string): unknown {
  try {
    return JSON.parse(text);
  } catch {
    return undefined;
  }
}

function asRecord(value: unknown): Record<string, unknown> | null {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
    ? value as Record<string, unknown>
    : null;
}

function plain(text: string, max: number): string {
  // eslint-disable-next-line no-control-regex
  return text.replace(/[\u0000-\u001f\u007f]/g, ' ').trim().slice(0, max);
}

/** Only the server's own message is surfaced, never the raw body. */
function messageOf(value: unknown): string | undefined {
  const record = asRecord(value);
  if (!record) return undefined;
  const nested = asRecord(record.error);
  const candidate = nested?.message ?? record.message ?? record.detail
    ?? (typeof record.error === 'string' ? record.error : undefined);
  return typeof candidate === 'string' && candidate ? plain(candidate, 200) : undefined;
}

function httpError(response: HttpResponse): ChatGptError {
  const known = knownCodeError(response.text);
  if (known) return known;
  const message = messageOf(parseJson(response.text));
  return new ChatGptError(
    'api_error',
    `ChatGPT がエラーを返しました (HTTP ${response.status}${message ? `: ${message}` : ''})。`,
  );
}

function failureError(failure: unknown): ChatGptError {
  const known = knownCodeError(JSON.stringify(failure) ?? '');
  if (known) return known;
  const message = messageOf({ error: failure });
  return new ChatGptError('api_error', `ChatGPT がエラーを返しました${message ? `: ${message}` : ''}。`);
}

// ---------------------------------------------------------------------- SSE

function outputTextOf(response: unknown): string {
  const output = asRecord(response)?.output;
  if (!Array.isArray(output)) return '';
  const chunks: string[] = [];
  for (const item of output) {
    const content = asRecord(item)?.content;
    if (!Array.isArray(content)) continue;
    for (const part of content) {
      const record = asRecord(part);
      if (record?.type === 'output_text' && typeof record.text === 'string') chunks.push(record.text);
    }
  }
  return chunks.join('');
}

/**
 * Reads a fully buffered /responses event stream and returns the output text.
 * The text counts only after `response.completed`; failure, incomplete and
 * error events become typed errors.
 */
export function parseResponsesStream(body: string): string {
  let deltas = '';
  let done = '';
  let completedText = '';
  let completed = false;

  for (const block of body.split(/\r?\n\r?\n/)) {
    const data = block
      .split(/\r?\n/)
      .filter((line) => line.startsWith('data:'))
      .map((line) => line.slice(5).trim())
      .join('\n');
    if (!data || data === '[DONE]') continue;
    const event = asRecord(parseJson(data));
    if (!event) continue;

    switch (event.type) {
      case 'response.output_text.delta':
        if (typeof event.delta === 'string') deltas += event.delta;
        break;
      case 'response.output_text.done':
        if (typeof event.text === 'string') done += event.text;
        break;
      case 'response.completed':
        completed = true;
        completedText = outputTextOf(event.response);
        break;
      case 'response.failed':
        throw failureError(asRecord(event.response)?.error ?? event);
      case 'response.incomplete': {
        const reason = asRecord(asRecord(event.response)?.incomplete_details)?.reason;
        throw new ChatGptError(
          'api_error',
          `ChatGPT の応答が途中で終了しました${typeof reason === 'string' ? ` (${plain(reason, 60)})` : ''}。`,
        );
      }
      case 'error':
        throw failureError(event.error ?? event);
      default:
        break;
    }
  }

  if (!completed) {
    throw new ChatGptError('bad_response', 'ChatGPT の応答が完了する前に終了しました。');
  }
  const text = deltas || done || completedText;
  if (!text) throw new ChatGptError('bad_response', 'ChatGPT の応答が空でした。');
  return text;
}

// ------------------------------------------------------------------- client

function withTimeout<T>(promise: Promise<T>, ms: number): Promise<T> {
  let timer: number | undefined;
  const timeout = new Promise<never>((_resolve, reject) => {
    timer = window.setTimeout(() => {
      reject(new ChatGptError('timeout', 'ChatGPT の応答がタイムアウトしました。'));
    }, ms);
  });
  return Promise.race([promise, timeout]).finally(() => {
    window.clearTimeout(timer);
  });
}

export class ChatGptClient implements ChatGptResponder {
  private readonly timeoutMs: number;

  constructor(
    private readonly opts: { request: RequestFn; tokens: TokenSource; timeoutMs?: number },
  ) {
    this.timeoutMs = opts.timeoutMs ?? DEFAULT_TIMEOUT_MS;
  }

  async listModels(): Promise<string[]> {
    const response = await this.send('GET', '/models');
    if (response.status < 200 || response.status >= 300) throw httpError(response);
    const models = asRecord(parseJson(response.text))?.models;
    if (!Array.isArray(models)) {
      throw new ChatGptError('bad_response', 'ChatGPT のモデル一覧を読み取れませんでした。');
    }
    const slugs: string[] = [];
    for (const model of models) {
      const record = asRecord(model);
      if (record?.visibility === 'list' && typeof record.slug === 'string' && record.slug
        && !slugs.includes(record.slug)) {
        slugs.push(record.slug);
      }
    }
    return slugs;
  }

  async respond(args: ChatGptRespondArgs): Promise<string> {
    // Built field by field: /responses rejects anything outside this set
    // (temperature, max_output_tokens, previous_response_id, ...).
    const body = {
      model: args.model,
      instructions: args.instructions,
      input: args.input.map(({ role, content }) => ({ role, content })),
      store: false,
      stream: true,
      ...(args.format
        ? {
          text: {
            format: {
              type: 'json_schema',
              name: args.format.name,
              strict: false,
              schema: args.format.schema,
            },
          },
        }
        : {}),
    };
    const response = await this.send('POST', '/responses', JSON.stringify(body));
    if (response.status < 200 || response.status >= 300) throw httpError(response);
    return parseResponsesStream(response.text);
  }

  private async send(method: 'GET' | 'POST', path: string, body?: string): Promise<HttpResponse> {
    const attempt = (token: string): Promise<HttpResponse> => this.opts.request({
      url: `${API_BASE}${path}`,
      method,
      headers: {
        Authorization: `Bearer ${token}`,
        ...(body !== undefined
          ? { 'Content-Type': 'application/json', Accept: 'text/event-stream' }
          : { Accept: 'application/json' }),
      },
      ...(body !== undefined ? { body } : {}),
      throw: false,
    });

    return withTimeout((async () => {
      const token = await this.opts.tokens.getAccessToken();
      const first = await attempt(token);
      if (first.status !== 401) return first;
      const renewed = await this.opts.tokens.refreshAfterUnauthorized(token);
      const second = await attempt(renewed);
      if (second.status === 401) {
        this.opts.tokens.discardRejectedSession(renewed);
        throw new ChatGptError(
          'unauthorized',
          'ChatGPT のサインインが無効になりました。Akaire の設定で、もう一度サインインしてください。',
        );
      }
      return second;
    })(), this.timeoutMs);
  }
}
