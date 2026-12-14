import type { ReviewComment } from '../types';

export type KeepAsIsItem = {
  quote: string;
  message: string;
  replacement?: string;
};

export type ReviewArgs = {
  text: string;
  systemPrompt: string;
  textlintFindings?: unknown[];
  keepAsIs?: KeepAsIsItem[];
  sessionId: string | null;
  vaultDir: string;
  signal?: AbortSignal;
};

export type ReviewResult = {
  comments: ReviewComment[];
  newSessionId: string;
  rawStdout?: string;
  structuredOutput?: unknown;
};

export type ChatArgs = {
  message: string;
  sessionId: string;
  vaultDir: string;
  signal?: AbortSignal;
};

// Opens a conversation about a note without a review: the note text rides in
// the first turn, so `chat()` can continue it with the returned session id.
export type StartChatArgs = {
  text: string;
  systemPrompt: string;
  message: string;
  vaultDir: string;
  signal?: AbortSignal;
};

export type StartChatResult = {
  reply: string;
  newSessionId: string;
};

// A runner that keeps conversations in memory (Ollama, ChatGPT) throws this
// from chat() once it has forgotten the id, e.g. after a reload. The id in the
// note's frontmatter outlives it, so the session starts a new conversation.
export class ConversationGoneError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'ConversationGoneError';
  }
}

export type ReviewRunner = {
  review(args: ReviewArgs): Promise<ReviewResult>;
  startChat(args: StartChatArgs): Promise<StartChatResult>;
  chat(args: ChatArgs): Promise<{ reply: string }>;
};
