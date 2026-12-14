import { describe, expect, it } from 'vitest';
import { toReviewComments } from '../src/core/reviewComments';

const base = {
  id: 'c1',
  quote: '最近はサブスクのみ配信ということも増えていてそれは少しさみしいところもある。',
  contextBefore: '前',
  contextAfter: '後',
  severity: 'suggestion',
  message: '掘り下げると作者ならではの音楽プレイヤー観が見えてきます。',
};

describe('toReviewComments', () => {
  it('reads the replacement field as the text that the apply button inserts', () => {
    const [c] = toReviewComments([{ ...base, quote: '色々な人', replacement: '多くの人' }]);
    expect(c.suggestion).toBe('多くの人');
    expect(c).not.toHaveProperty('replacement');
  });

  // 「適用」で本文が助言の文に置き換わった不具合の再発防止。
  it('drops a replacement that is advice to the author', () => {
    const [c] = toReviewComments([{
      ...base,
      replacement: 'たとえば、購入した音源を手元に残しておきたいという思いがあるなら、そのことを一文添えてみてください。',
    }]);
    expect(c.suggestion).toBeUndefined();
    expect(c.message).toBe(base.message);
  });

  it('drops advice that ends in a question to the author', () => {
    const [c] = toReviewComments([{
      ...base,
      quote: '長い間',
      replacement: '具体的な期間を示すか、期間そのものが重要でなければ「これまでに」とするのはいかがでしょうか。',
    }]);
    expect(c.suggestion).toBeUndefined();
  });

  it('keeps a request sentence when the quote itself is one', () => {
    const [c] = toReviewComments([{
      ...base,
      quote: 'ここにご記入ください。',
      replacement: 'こちらにご記入ください。',
    }]);
    expect(c.suggestion).toBe('こちらにご記入ください。');
  });

  it('still accepts the older suggestion field', () => {
    const [c] = toReviewComments([{ ...base, quote: '嬉しいと思っている', suggestion: '嬉しい' }]);
    expect(c.suggestion).toBe('嬉しい');
  });
});
