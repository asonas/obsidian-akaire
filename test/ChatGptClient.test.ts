import { describe, expect, it, vi } from 'vitest';
import type { RequestFn, TokenSource } from '../src/core/ChatGptAuth';
import { ChatGptClient, parseResponsesStream } from '../src/core/ChatGptClient';

const sse = (...events: Array<Record<string, unknown>>): string =>
  events.map((event) => `event: ${String(event.type)}\ndata: ${JSON.stringify(event)}\n\n`).join('');

const COMPLETE = (text: string) => sse(
  { type: 'response.created', response: { id: 'resp_1' } },
  { type: 'response.output_item.added' },
  { type: 'response.output_text.delta', delta: text.slice(0, 3) },
  { type: 'response.output_text.delta', delta: text.slice(3) },
  { type: 'response.metadata' },
  { type: 'response.output_text.done', text },
  { type: 'response.completed', response: { id: 'resp_1' } },
);

describe('parseResponsesStream', () => {
  it('returns the streamed text once response.completed arrives', () => {
    expect(parseResponsesStream(COMPLETE('こんにちは世界'))).toBe('こんにちは世界');
  });

  it('does not return partial text when the stream stops before response.completed', () => {
    const truncated = sse(
      { type: 'response.created' },
      { type: 'response.output_text.delta', delta: 'partial' },
      { type: 'response.output_text.done', text: 'partial' },
    );
    expect(() => parseResponsesStream(truncated)).toThrow(expect.objectContaining({ code: 'bad_response' }));
  });

  it('falls back to the completed response output when no delta events were sent', () => {
    const body = sse({
      type: 'response.completed',
      response: { output: [{ type: 'message', content: [{ type: 'output_text', text: 'from output' }] }] },
    });
    expect(parseResponsesStream(body)).toBe('from output');
  });

  it('accepts CRLF separators and ignores [DONE]', () => {
    const body = COMPLETE('abcdef').replace(/\n/g, '\r\n') + 'data: [DONE]\r\n\r\n';
    expect(parseResponsesStream(body)).toBe('abcdef');
  });

  it('maps a usage-limit failure to a typed error', () => {
    const body = sse(
      { type: 'response.created' },
      {
        type: 'response.failed',
        response: { error: { code: 'subscription_sharing_usage_limit_exceeded', message: 'limit reached' } },
      },
    );
    expect(() => parseResponsesStream(body)).toThrow(expect.objectContaining({ code: 'usage_limit_exceeded' }));
  });

  it('maps a usage-limit error event to a typed error', () => {
    const body = sse({ type: 'error', code: 'subscription_sharing_usage_limit_exceeded', message: 'x' });
    expect(() => parseResponsesStream(body)).toThrow(expect.objectContaining({ code: 'usage_limit_exceeded' }));
  });

  it('turns other failure and incomplete events into errors', () => {
    expect(() => parseResponsesStream(sse({ type: 'response.failed', response: { error: { message: 'boom' } } })))
      .toThrow(expect.objectContaining({ code: 'api_error', message: expect.stringContaining('boom') }));
    expect(() => parseResponsesStream(sse({ type: 'response.incomplete', response: { incomplete_details: { reason: 'content_filter' } } })))
      .toThrow(expect.objectContaining({ code: 'api_error', message: expect.stringContaining('content_filter') }));
  });

  it('rejects a completed stream with no text', () => {
    expect(() => parseResponsesStream(sse({ type: 'response.completed', response: {} })))
      .toThrow(expect.objectContaining({ code: 'bad_response' }));
  });
});

function makeClient(handler: (req: Parameters<RequestFn>[0]) => { status: number; text: string }, extra: { timeoutMs?: number } = {}) {
  const request = vi.fn<Parameters<RequestFn>, ReturnType<RequestFn>>((req) => Promise.resolve(handler(req)));
  const tokens = {
    getAccessToken: vi.fn(() => Promise.resolve('access-1')),
    refreshAfterUnauthorized: vi.fn(() => Promise.resolve('access-2')),
    discardRejectedSession: vi.fn(),
  } satisfies TokenSource;
  return { client: new ChatGptClient({ request, tokens, ...extra }), request, tokens };
}

describe('ChatGptClient.listModels', () => {
  it('reads models[].slug and keeps only visibility "list"', async () => {
    const { client, request } = makeClient(() => ({
      status: 200,
      text: JSON.stringify({
        models: [
          { slug: 'gpt-6.3-astra', visibility: 'list' },
          { slug: 'gpt-reserve', visibility: 'hide' },
          { slug: 'gpt-6.2-sol', visibility: 'list' },
          { slug: 'gpt-6.3-astra', visibility: 'list' },
          { visibility: 'list' },
        ],
      }),
    }));
    await expect(client.listModels()).resolves.toEqual(['gpt-6.3-astra', 'gpt-6.2-sol']);
    expect(request).toHaveBeenCalledWith(expect.objectContaining({
      url: 'https://api.openai.com/v1/models',
      method: 'GET',
      headers: expect.objectContaining({ Authorization: 'Bearer access-1' }),
      throw: false,
    }));
  });

  it('does not accept the documented `data` shape, which this endpoint does not use', async () => {
    const { client } = makeClient(() => ({ status: 200, text: JSON.stringify({ data: [{ id: 'gpt-x' }] }) }));
    await expect(client.listModels()).rejects.toThrow(expect.objectContaining({ code: 'bad_response' }));
  });
});

describe('ChatGptClient.respond', () => {
  const ALLOWED = ['model', 'instructions', 'input', 'store', 'stream', 'text'];
  const FORBIDDEN = [
    'background', 'conversation', 'max_output_tokens', 'max_tool_calls', 'metadata', 'moderation',
    'multi_agent', 'prompt', 'prompt_cache_retention', 'safety_identifier', 'temperature',
    'top_logprobs', 'top_p', 'truncation', 'user', 'previous_response_id',
  ];

  it('posts a stateless streaming request with only the allowed fields', async () => {
    const { client, request } = makeClient(() => ({ status: 200, text: COMPLETE('answer') }));
    const schema = { type: 'object' };
    await expect(client.respond({
      model: 'gpt-6.3-astra',
      instructions: 'be an editor',
      input: [{ role: 'user', content: 'hi' }, { role: 'assistant', content: 'hello' }, { role: 'user', content: 'again' }],
      format: { name: 'akaire_review', schema },
    })).resolves.toBe('answer');

    const call = request.mock.calls[0][0];
    expect(call.url).toBe('https://api.openai.com/v1/responses');
    expect(call.method).toBe('POST');
    expect(call.headers).toEqual({
      Authorization: 'Bearer access-1',
      'Content-Type': 'application/json',
      Accept: 'text/event-stream',
    });
    const body = JSON.parse(call.body ?? '') as Record<string, unknown>;
    expect(body).toEqual({
      model: 'gpt-6.3-astra',
      instructions: 'be an editor',
      input: [{ role: 'user', content: 'hi' }, { role: 'assistant', content: 'hello' }, { role: 'user', content: 'again' }],
      store: false,
      stream: true,
      text: { format: { type: 'json_schema', name: 'akaire_review', strict: false, schema } },
    });
    for (const key of Object.keys(body)) expect(ALLOWED).toContain(key);
    for (const key of FORBIDDEN) expect(body).not.toHaveProperty(key);
  });

  it('omits the text format for plain chat replies', async () => {
    const { client, request } = makeClient(() => ({ status: 200, text: COMPLETE('answer') }));
    await client.respond({ model: 'm', instructions: 'i', input: [{ role: 'user', content: 'q' }] });
    expect(JSON.parse(request.mock.calls[0][0].body ?? '')).not.toHaveProperty('text');
  });

  it('maps a 429 usage-limit response to a typed error', async () => {
    const { client } = makeClient(() => ({
      status: 429,
      text: JSON.stringify({ error: { code: 'subscription_sharing_usage_limit_exceeded', message: 'limit' } }),
    }));
    await expect(client.respond({ model: 'm', instructions: 'i', input: [] }))
      .rejects.toThrow(expect.objectContaining({
        code: 'usage_limit_exceeded',
        message: expect.stringContaining('使用量の上限に達しました'),
      }));
  });

  it.each([
    ['subscription_sharing_user_not_eligible', 'not_eligible'],
    ['subscription_sharing_usage_unavailable', 'usage_unavailable'],
  ])('maps %s on a 403 without retrying', async (apiCode, code) => {
    const { client, request, tokens } = makeClient(() => ({
      status: 403,
      text: JSON.stringify({ error: { code: apiCode } }),
    }));
    await expect(client.respond({ model: 'm', instructions: 'i', input: [] })).rejects.toThrow(expect.objectContaining({ code }));
    expect(request).toHaveBeenCalledTimes(1);
    expect(tokens.refreshAfterUnauthorized).not.toHaveBeenCalled();
  });

  it('reports other HTTP errors with the status and the server message only', async () => {
    const { client } = makeClient(() => ({ status: 500, text: JSON.stringify({ error: { message: 'upstream down' }, trace: 'INTERNAL-TRACE' }) }));
    const error = await client.respond({ model: 'm', instructions: 'i', input: [] })
      .then(() => new Error('expected a rejection'), (e: unknown) => e as Error);
    expect(error.message).toContain('500');
    expect(error.message).toContain('upstream down');
    expect(error.message).not.toContain('INTERNAL-TRACE');
  });

  it('retries once with a refreshed token after a 401', async () => {
    let calls = 0;
    const { client, request, tokens } = makeClient((req) => {
      calls += 1;
      return req.headers.Authorization === 'Bearer access-2'
        ? { status: 200, text: COMPLETE('ok!') }
        : { status: 401, text: '' };
    });
    await expect(client.respond({ model: 'm', instructions: 'i', input: [] })).resolves.toBe('ok!');
    expect(calls).toBe(2);
    expect(tokens.refreshAfterUnauthorized).toHaveBeenCalledWith('access-1');
    expect(request.mock.calls[1][0].headers.Authorization).toBe('Bearer access-2');
  });

  it('asks the user to sign in again when the refreshed token is also refused', async () => {
    const { client, tokens } = makeClient(() => ({ status: 401, text: '' }));
    await expect(client.respond({ model: 'm', instructions: 'i', input: [] })).rejects.toThrow(expect.objectContaining({ code: 'unauthorized' }));
    expect(tokens.refreshAfterUnauthorized).toHaveBeenCalledTimes(1);
    expect(tokens.discardRejectedSession).toHaveBeenCalledWith('access-2');
  });

  it('keeps the session when the first 401 is cured by the refresh', async () => {
    const { client, tokens } = makeClient((req) => (
      req.headers.Authorization === 'Bearer access-2'
        ? { status: 200, text: COMPLETE('ok!') }
        : { status: 401, text: '' }
    ));
    await client.respond({ model: 'm', instructions: 'i', input: [] });
    expect(tokens.discardRejectedSession).not.toHaveBeenCalled();
  });

  it('gives up when the request never completes', async () => {
    const tokens: TokenSource = {
      getAccessToken: () => Promise.resolve('t'),
      refreshAfterUnauthorized: () => Promise.resolve('t'),
      discardRejectedSession: () => undefined,
    };
    const client = new ChatGptClient({ request: () => new Promise(() => undefined), tokens, timeoutMs: 20 });
    await expect(client.respond({ model: 'm', instructions: 'i', input: [] })).rejects.toThrow(expect.objectContaining({ code: 'timeout' }));
  });
});
