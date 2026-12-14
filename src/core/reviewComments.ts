import type { ReviewComment } from '../types';

// 書き手への呼びかけで終わる文。置き換え文がこれで終わるなら、本文ではなく助言。
const ADVICE_ENDING = /(てください|でしょうか|とよいです|といいです|しましょう|てみては|検討してください|おすすめします)[。.！!？?]?\s*$/;

// 「適用」は quote を置き換え文で丸ごと置き換える。モデルがそこに助言を書くと
// 本文が助言で上書きされるので、助言に見えるものは置き換え文として扱わない。
// quote 自体が同じ言い回しで終わる場合は、本文の書き換えとして受け入れる。
export function isAdviceLike(replacement: string, quote: string): boolean {
  return ADVICE_ENDING.test(replacement) && !ADVICE_ENDING.test(quote);
}

// モデルの出力から ReviewComment へ。スキーマ上の名前は replacement で、
// 保存済みデータとの互換のため内部では suggestion として持つ。
export function toReviewComments(raw: unknown[]): ReviewComment[] {
  return raw.map((item) => {
    const { replacement, suggestion, ...rest } = item as Partial<ReviewComment> & { replacement?: unknown };
    const comment = rest as ReviewComment;
    const text = typeof replacement === 'string' ? replacement : suggestion;
    if (typeof text === 'string' && text !== '' && !isAdviceLike(text, comment.quote ?? '')) {
      comment.suggestion = text;
    }
    return comment;
  });
}
