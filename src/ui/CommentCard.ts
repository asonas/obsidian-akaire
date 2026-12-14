import type { ReviewComment } from '../types';

export type CommentCardCallbacks = {
  onApply(commentId: string): void;
  onKeep(commentId: string): void;
  onClose(commentId: string): void;
  onJump(commentId: string): void;
};

const SEVERITY_LABEL: Record<ReviewComment['severity'], string> = {
  warning: '要修正',
  suggestion: '提案',
  info: '補足',
};

export function renderCommentCard(
  parent: HTMLElement,
  comment: ReviewComment,
  index: number,
  stale: boolean,
  cb: CommentCardCallbacks
): HTMLElement {
  const card = parent.createDiv({
    cls: `akaire-card${stale ? ' is-stale' : ''}`,
    attr: { 'data-severity': comment.severity },
  });

  const head = card.createDiv({ cls: 'akaire-card__head' });
  head.createSpan({
    cls: 'akaire-card__sev',
    text: `${index}. ${SEVERITY_LABEL[comment.severity] ?? comment.severity}`,
  });
  if (stale) {
    head.createSpan({ cls: 'akaire-card__stale', text: '該当箇所が見つかりません' });
  }

  card.createEl('blockquote', {
    cls: 'akaire-card__quote',
    text: comment.quote,
  });

  card.createEl('p', {
    cls: 'akaire-card__msg',
    text: comment.message,
  });

  if (comment.suggestion) {
    const sug = card.createDiv({ cls: 'akaire-card__suggestion' });
    sug.createSpan({
      cls: 'akaire-card__suggestion__label',
      text: '修正案',
    });
    sug.appendText(comment.suggestion);
  }

  const buttons = card.createDiv({ cls: 'akaire-card__buttons' });

  if (comment.suggestion) {
    const apply = buttons.createEl('button', {
      text: '適用',
      cls: 'mod-cta',
      attr: { type: 'button', title: '修正案を本文に反映する' },
    });
    apply.addEventListener('click', () => cb.onApply(comment.id));
  }
  const jump = buttons.createEl('button', {
    text: '本文へ移動',
    attr: { type: 'button', title: 'エディタの該当箇所へ移動する' },
  });
  jump.addEventListener('click', () => cb.onJump(comment.id));

  const keep = buttons.createEl('button', {
    text: 'このままにする',
    attr: {
      type: 'button',
      title: 'この指摘を「このままで良い」と判断する。次回レビューでAIにもこの意図を伝えます',
    },
  });
  keep.addEventListener('click', () => cb.onKeep(comment.id));

  const close = buttons.createEl('button', {
    text: '閉じる',
    attr: {
      type: 'button',
      title: 'このコメントを非表示にする。手動で別の表現に直したときなどに使います（AIには伝えません）',
    },
  });
  close.addEventListener('click', () => cb.onClose(comment.id));

  return card;
}
