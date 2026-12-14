export const MANAGE_USAGE_URL = 'https://chatgpt.com/settings/usage';

export type ChatGptErrorCode =
  // sign-in flow
  | 'sign_in_required'
  | 'access_denied'
  | 'state_mismatch'
  | 'invalid_callback'
  | 'registration_incomplete'
  | 'client_mismatch'
  | 'plan_scope_missing'
  | 'id_token_invalid'
  | 'timeout'
  | 'cancelled'
  | 'network'
  | 'token_request_failed'
  | 'bad_response'
  // API usage
  | 'unauthorized'
  | 'usage_limit_exceeded'
  | 'usage_unavailable'
  | 'not_eligible'
  | 'api_error'
  | 'no_model';

/**
 * Every ChatGPT failure carries a `code` so callers can branch without
 * matching on message text. Messages are shown to the user, so they never
 * contain token values or raw response bodies.
 */
export class ChatGptError extends Error {
  constructor(readonly code: ChatGptErrorCode, message: string) {
    super(message);
    this.name = 'ChatGptError';
  }
}

export function isChatGptError(error: unknown, code?: ChatGptErrorCode): error is ChatGptError {
  return error instanceof ChatGptError && (code === undefined || error.code === code);
}

export function signInRequiredError(): ChatGptError {
  return new ChatGptError(
    'sign_in_required',
    'ChatGPT にサインインしていません。Akaire の設定で「Continue with ChatGPT」を実行してください。',
  );
}
