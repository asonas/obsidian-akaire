import { beforeEach, describe, expect, it, vi } from 'vitest';

const requestUrl = vi.hoisted(() => vi.fn());
vi.mock('obsidian', () => ({ requestUrl }));

import { OllamaRunner } from '../src/core/OllamaRunner';
import { ConversationGoneError } from '../src/core/ReviewRunner';

type ChatBody = {
  model: string;
  messages: Array<{ role: string; content: string }>;
  stream: boolean;
  format?: unknown;
};

function replyWith(...contents: string[]) {
  const bodies: ChatBody[] = [];
  requestUrl.mockImplementation((req: { body?: string }) => {
    bodies.push(structuredClone(JSON.parse(req.body ?? '{}')) as ChatBody);
    const content = contents.shift() ?? '';
    return Promise.resolve({
      status: 200,
      text: '',
      json: { message: { role: 'assistant', content } },
    });
  });
  return bodies;
}

const opts = { baseUrl: 'http://localhost:11434', model: 'gemma-test' };

describe('OllamaRunner.startChat', () => {
  beforeEach(() => {
    requestUrl.mockReset();
  });

  it('opens a conversation with the note text, then chat() continues it with the returned id', async () => {
    const bodies = replyWith('first answer', 'second answer');
    const runner = new OllamaRunner(opts);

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
    // First turn: system prompt, then the note and the question in one user turn. No review schema.
    expect(bodies[0].model).toBe('gemma-test');
    expect(bodies[0]).not.toHaveProperty('format');
    expect(bodies[0].messages).toHaveLength(2);
    expect(bodies[0].messages[0]).toEqual({ role: 'system', content: 'ノートの編集者として答える' });
    expect(bodies[0].messages[1].role).toBe('user');
    expect(bodies[0].messages[1].content).toContain('レビュー前のノート本文');
    expect(bodies[0].messages[1].content).toContain('結論は何ですか？');
    // The follow-up replays the first turn and its answer before the new question.
    expect(bodies[1].messages).toEqual([
      ...bodies[0].messages,
      { role: 'assistant', content: 'first answer' },
      { role: 'user', content: 'もう少し詳しく' },
    ]);
  });

  it('keeps separate conversations apart when two notes start a chat', async () => {
    const bodies = replyWith('answer A', 'answer B', 'follow-up A');
    const runner = new OllamaRunner(opts);

    const a = await runner.startChat({ text: '本文A', systemPrompt: 's', message: 'qA', vaultDir: '/v' });
    const b = await runner.startChat({ text: '本文B', systemPrompt: 's', message: 'qB', vaultDir: '/v' });
    await runner.chat({ message: 'q2', sessionId: a.newSessionId, vaultDir: '/v' });

    expect(a.newSessionId).not.toBe(b.newSessionId);
    expect(JSON.stringify(bodies[2].messages)).toContain('本文A');
    expect(JSON.stringify(bodies[2].messages)).not.toContain('本文B');
  });

  it('reports a forgotten conversation as ConversationGoneError so the session can start a new one', async () => {
    replyWith('unused');

    await expect(new OllamaRunner(opts).chat({ message: 'q', sessionId: 'missing', vaultDir: '/v' }))
      .rejects.toBeInstanceOf(ConversationGoneError);
    expect(requestUrl).not.toHaveBeenCalled();
  });

  it('throws "aborted" without sending when the signal already fired', async () => {
    replyWith('unused');
    const controller = new AbortController();
    controller.abort();

    await expect(new OllamaRunner(opts).startChat({
      text: 't', systemPrompt: 's', message: 'q', vaultDir: '/v', signal: controller.signal,
    })).rejects.toThrow('aborted');
    expect(requestUrl).not.toHaveBeenCalled();
  });
});
