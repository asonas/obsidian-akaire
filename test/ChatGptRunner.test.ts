import { describe, expect, it, vi } from 'vitest';
import type { RequestFn, TokenSource } from '../src/core/ChatGptAuth';
import { ChatGptClient, type ChatGptRespondArgs, type ChatGptResponder } from '../src/core/ChatGptClient';
import { ChatGptRunner } from '../src/core/ChatGptRunner';
import { REVIEW_SCHEMA } from '../src/core/ClaudeRunner';
import { ConversationGoneError } from '../src/core/ReviewRunner';

const REVIEW_JSON = JSON.stringify({
  comments: [{
    id: 'c1', quote: 'ですです', contextBefore: '文章', contextAfter: '。', severity: 'warning', message: '重複',
  }],
});

function fakeResponder(replies: Array<string | Error>) {
  const calls: ChatGptRespondArgs[] = [];
  const respond = vi.fn((args: ChatGptRespondArgs) => {
    calls.push(structuredClone(args));
    const next = replies.shift();
    return next instanceof Error ? Promise.reject(next) : Promise.resolve(next ?? '');
  });
  const client: ChatGptResponder = { respond };
  return { client, calls, respond };
}

const reviewArgs = (over: Partial<Parameters<ChatGptRunner['review']>[0]> = {}) => ({
  text: '文章ですです。',
  systemPrompt: 'あなたは編集者です',
  sessionId: null,
  vaultDir: '/vault',
  ...over,
});

describe('ChatGptRunner.review', () => {
  it('sends the system prompt as instructions and asks for the review schema', async () => {
    const { client, calls } = fakeResponder([REVIEW_JSON]);
    const runner = new ChatGptRunner({ client, model: 'gpt-6.3-astra' });

    const result = await runner.review(reviewArgs());

    expect(calls).toHaveLength(1);
    expect(calls[0].model).toBe('gpt-6.3-astra');
    expect(calls[0].instructions).toBe('あなたは編集者です');
    expect(calls[0].input).toHaveLength(1);
    expect(calls[0].input[0].role).toBe('user');
    expect(calls[0].input[0].content).toContain('文章ですです。');
    expect(calls[0].format).toEqual({ name: 'akaire_review', schema: REVIEW_SCHEMA });
    expect(result.comments).toHaveLength(1);
    expect(result.comments[0].quote).toBe('ですです');
    expect(result.newSessionId).toBeTruthy();
  });

  it('maps replacement to the applied text and drops advice placed there', async () => {
    const reply = JSON.stringify({
      comments: [
        { id: 'c1', quote: 'ですです', contextBefore: '文章', contextAfter: '。', severity: 'warning', message: '重複', replacement: 'です' },
        { id: 'c2', quote: '文章', contextBefore: 'x', contextAfter: 'ですです', severity: 'suggestion', message: '掘り下げる', replacement: '具体例を一文添えてみてください。' },
      ],
    });
    const { client } = fakeResponder([reply]);
    const result = await new ChatGptRunner({ client, model: 'm' }).review(reviewArgs());
    expect(result.comments.map((c) => c.suggestion)).toEqual(['です', undefined]);
  });

  it('accepts JSON wrapped in a code fence', async () => {
    const { client } = fakeResponder([`\`\`\`json\n${REVIEW_JSON}\n\`\`\``]);
    const result = await new ChatGptRunner({ client, model: 'm' }).review(reviewArgs());
    expect(result.comments).toHaveLength(1);
  });

  it('rejects a reply without a comments array', async () => {
    const { client } = fakeResponder(['{"foo":1}']);
    await expect(new ChatGptRunner({ client, model: 'm' }).review(reviewArgs())).rejects.toThrow('schema mismatch');
  });

  it('asks the user to pick a model instead of sending an empty one', async () => {
    const { client, respond } = fakeResponder([REVIEW_JSON]);
    await expect(new ChatGptRunner({ client, model: '' }).review(reviewArgs()))
      .rejects.toThrow(expect.objectContaining({ code: 'no_model' }));
    expect(respond).not.toHaveBeenCalled();
  });

  it('throws "aborted" before and after the request when the signal fires', async () => {
    const early = fakeResponder([REVIEW_JSON]);
    const controller = new AbortController();
    controller.abort();
    await expect(new ChatGptRunner({ client: early.client, model: 'm' }).review(reviewArgs({ signal: controller.signal })))
      .rejects.toThrow('aborted');
    expect(early.respond).not.toHaveBeenCalled();

    const late = new AbortController();
    const respond = vi.fn(() => {
      late.abort();
      return Promise.resolve(REVIEW_JSON);
    });
    await expect(new ChatGptRunner({ client: { respond }, model: 'm' }).review(reviewArgs({ signal: late.signal })))
      .rejects.toThrow('aborted');
  });
});

describe('ChatGptRunner.chat', () => {
  it('resends the whole history, review turn included, on every message', async () => {
    const { client, calls } = fakeResponder([REVIEW_JSON, 'first answer', 'second answer']);
    const runner = new ChatGptRunner({ client, model: 'm' });
    const { newSessionId } = await runner.review(reviewArgs());

    await expect(runner.chat({ message: 'もっと厳しく', sessionId: newSessionId, vaultDir: '/vault' }))
      .resolves.toEqual({ reply: 'first answer' });
    await runner.chat({ message: '別案を', sessionId: newSessionId, vaultDir: '/vault' });

    const reviewInput = calls[0].input;
    expect(calls[1].instructions).toBe('あなたは編集者です');
    expect(calls[1].format).toBeUndefined();
    expect(calls[1].input).toEqual([
      reviewInput[0],
      { role: 'assistant', content: REVIEW_JSON },
      { role: 'user', content: 'もっと厳しく' },
    ]);
    expect(calls[2].input).toEqual([
      reviewInput[0],
      { role: 'assistant', content: REVIEW_JSON },
      { role: 'user', content: 'もっと厳しく' },
      { role: 'assistant', content: 'first answer' },
      { role: 'user', content: '別案を' },
    ]);
  });

  it('does not keep a failed turn, so a retry sends the same history', async () => {
    const { client, calls } = fakeResponder([REVIEW_JSON, new Error('network down'), 'recovered']);
    const runner = new ChatGptRunner({ client, model: 'm' });
    const { newSessionId } = await runner.review(reviewArgs());

    await expect(runner.chat({ message: 'q', sessionId: newSessionId, vaultDir: '/vault' })).rejects.toThrow('network down');
    await runner.chat({ message: 'q', sessionId: newSessionId, vaultDir: '/vault' });

    expect(calls[2].input).toEqual(calls[1].input);
    expect(calls[2].input.filter((m) => m.role === 'user' && m.content === 'q')).toHaveLength(1);
  });

  it('asks for a new review when the conversation is gone', async () => {
    const { client } = fakeResponder([]);
    const gone = new ChatGptRunner({ client, model: 'm' }).chat({ message: 'q', sessionId: 'missing', vaultDir: '/v' });

    await expect(gone).rejects.toThrow('run review again');
    // ReviewSession keys its "start a new conversation" fallback on this type.
    await expect(gone).rejects.toBeInstanceOf(ConversationGoneError);
  });
});

describe('ChatGptRunner.startChat', () => {
  it('opens a conversation with the note text, then chat() continues it with the returned id', async () => {
    const { client, calls } = fakeResponder(['first answer', 'second answer']);
    const runner = new ChatGptRunner({ client, model: 'gpt-6.3-astra' });

    const started = await runner.startChat({
      text: 'レビュー前のノート本文',
      systemPrompt: 'ノートの編集者として答える',
      message: '結論は何ですか？',
      vaultDir: '/vault',
    });
    await expect(runner.chat({ message: 'もう少し詳しく', sessionId: started.newSessionId, vaultDir: '/vault' }))
      .resolves.toEqual({ reply: 'second answer' });

    expect(started.reply).toBe('first answer');
    expect(started.newSessionId).toBeTruthy();
    // Instructions carry the system prompt (no system role), and no review schema is requested.
    expect(calls[0].model).toBe('gpt-6.3-astra');
    expect(calls[0].instructions).toBe('ノートの編集者として答える');
    expect(calls[0].format).toBeUndefined();
    expect(calls[0].input).toHaveLength(1);
    expect(calls[0].input[0].role).toBe('user');
    expect(calls[0].input[0].content).toContain('レビュー前のノート本文');
    expect(calls[0].input[0].content).toContain('結論は何ですか？');
    // The follow-up resends the first turn, since nothing is stored server-side.
    expect(calls[1].instructions).toBe('ノートの編集者として答える');
    expect(calls[1].input).toEqual([
      calls[0].input[0],
      { role: 'assistant', content: 'first answer' },
      { role: 'user', content: 'もう少し詳しく' },
    ]);
  });
});

describe('ChatGptRunner through ChatGptClient', () => {
  it('never puts unsupported fields on the wire, across review and chat', async () => {
    const bodies: Array<Record<string, unknown>> = [];
    const done = (text: string) =>
      `data: ${JSON.stringify({ type: 'response.output_text.delta', delta: text })}\n\n`
      + `data: ${JSON.stringify({ type: 'response.completed', response: {} })}\n\n`;
    const replies = [done(REVIEW_JSON), done('chat reply')];
    const request: RequestFn = (req) => {
      bodies.push(JSON.parse(req.body ?? '{}') as Record<string, unknown>);
      return Promise.resolve({ status: 200, text: replies.shift() ?? '' });
    };
    const tokens: TokenSource = {
      getAccessToken: () => Promise.resolve('t'),
      refreshAfterUnauthorized: () => Promise.resolve('t'),
      discardRejectedSession: () => undefined,
    };
    const runner = new ChatGptRunner({ client: new ChatGptClient({ request, tokens }), model: 'm' });

    const { newSessionId } = await runner.review(reviewArgs());
    await runner.chat({ message: 'q', sessionId: newSessionId, vaultDir: '/v' });

    expect(bodies).toHaveLength(2);
    for (const body of bodies) {
      expect(Object.keys(body).sort()).toEqual(
        ['input', 'instructions', 'model', 'store', 'stream', ...('text' in body ? ['text'] : [])].sort(),
      );
      expect(body.store).toBe(false);
      expect(body.stream).toBe(true);
      expect(body).not.toHaveProperty('previous_response_id');
    }
    expect(bodies[0]).toHaveProperty('text');
    expect(bodies[1]).not.toHaveProperty('text');
    expect((bodies[1].input as unknown[]).length).toBe(3);
  });

  it('sends a first chat turn without the review schema and without server-side state', async () => {
    const bodies: Array<Record<string, unknown>> = [];
    const done = (text: string) =>
      `data: ${JSON.stringify({ type: 'response.output_text.delta', delta: text })}\n\n`
      + `data: ${JSON.stringify({ type: 'response.completed', response: {} })}\n\n`;
    const replies = [done('first'), done('second')];
    const request: RequestFn = (req) => {
      bodies.push(JSON.parse(req.body ?? '{}') as Record<string, unknown>);
      return Promise.resolve({ status: 200, text: replies.shift() ?? '' });
    };
    const tokens: TokenSource = {
      getAccessToken: () => Promise.resolve('t'),
      refreshAfterUnauthorized: () => Promise.resolve('t'),
      discardRejectedSession: () => undefined,
    };
    const runner = new ChatGptRunner({ client: new ChatGptClient({ request, tokens }), model: 'm' });

    const { newSessionId } = await runner.startChat({
      text: '本文', systemPrompt: 'sys', message: 'q', vaultDir: '/v',
    });
    await runner.chat({ message: 'q2', sessionId: newSessionId, vaultDir: '/v' });

    expect(bodies).toHaveLength(2);
    for (const body of bodies) {
      expect(Object.keys(body).sort()).toEqual(['input', 'instructions', 'model', 'store', 'stream']);
      expect(body.store).toBe(false);
      expect(body.instructions).toBe('sys');
    }
    expect((bodies[0].input as unknown[]).length).toBe(1);
    expect((bodies[1].input as unknown[]).length).toBe(3);
  });
});
