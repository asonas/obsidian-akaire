import { randomUUID } from 'node:crypto';
import { toReviewComments } from './reviewComments';
import { extractJsonObject } from '../util/extractJsonObject';
import { buildReviewUserPrompt, buildStartChatUserPrompt, REVIEW_SCHEMA } from './ClaudeRunner';
import { ChatGptError } from './ChatGptError';
import type { ChatGptInputMessage, ChatGptResponder } from './ChatGptClient';
import {
  ConversationGoneError,
  type ChatArgs, type ReviewArgs, type ReviewResult, type ReviewRunner,
  type StartChatArgs, type StartChatResult,
} from './ReviewRunner';

type Conversation = { instructions: string; input: ChatGptInputMessage[] };

export class ChatGptRunner implements ReviewRunner {
  private sessions = new Map<string, Conversation>();

  constructor(private opts: { client: ChatGptResponder; model: string }) {}

  async review(args: ReviewArgs): Promise<ReviewResult> {
    const input: ChatGptInputMessage[] = [{ role: 'user', content: buildReviewUserPrompt(args) }];
    const content = await this.request(
      args.systemPrompt,
      input,
      { name: 'akaire_review', schema: REVIEW_SCHEMA },
      args.signal,
    );
    const parsed = extractJsonObject(content) as { comments?: unknown };
    if (!Array.isArray(parsed.comments)) throw new Error('ChatGPT schema mismatch');
    const sessionId = randomUUID();
    this.sessions.set(sessionId, {
      instructions: args.systemPrompt,
      input: [...input, { role: 'assistant', content }],
    });
    return {
      comments: toReviewComments(parsed.comments),
      newSessionId: sessionId,
      rawStdout: content,
      structuredOutput: parsed,
    };
  }

  async startChat(args: StartChatArgs): Promise<StartChatResult> {
    const input: ChatGptInputMessage[] = [{ role: 'user', content: buildStartChatUserPrompt(args) }];
    const reply = await this.request(args.systemPrompt, input, undefined, args.signal);
    const sessionId = randomUUID();
    this.sessions.set(sessionId, {
      instructions: args.systemPrompt,
      input: [...input, { role: 'assistant', content: reply }],
    });
    return { reply, newSessionId: sessionId };
  }

  async chat(args: ChatArgs): Promise<{ reply: string }> {
    const conversation = this.sessions.get(args.sessionId);
    if (!conversation) throw new ConversationGoneError('ChatGPT conversation is no longer available; run review again');
    // Responses are stateless (store: false), so every turn resends the history.
    // It is only extended after a successful reply, so a failed turn can be retried.
    const user: ChatGptInputMessage = { role: 'user', content: args.message };
    const reply = await this.request(
      conversation.instructions,
      [...conversation.input, user],
      undefined,
      args.signal,
    );
    conversation.input.push(user, { role: 'assistant', content: reply });
    return { reply };
  }

  private async request(
    instructions: string,
    input: ChatGptInputMessage[],
    format: { name: string; schema: unknown } | undefined,
    signal?: AbortSignal,
  ): Promise<string> {
    if (!this.opts.model) {
      throw new ChatGptError('no_model', 'ChatGPT のモデルが選択されていません。Akaire の設定で「Refresh models」を実行して選択してください。');
    }
    if (signal?.aborted) throw new Error('aborted');
    const content = await this.opts.client.respond({
      model: this.opts.model,
      instructions,
      input,
      ...(format ? { format } : {}),
    });
    if (signal?.aborted) throw new Error('aborted');
    return content;
  }
}
