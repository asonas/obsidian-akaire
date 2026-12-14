import { ItemView, setIcon, WorkspaceLeaf } from 'obsidian';
import { EditorView } from '@codemirror/view';
import { setJumpFlash } from '../editor/decoration';
import { log } from '../util/logger';
import { isChatGptError, MANAGE_USAGE_URL } from '../core/ChatGptError';
import { renderCommentCard, type CommentCardCallbacks } from './CommentCard';
import type { ReviewComment } from '../types';
import type { ReviewSession } from '../core/ReviewSession';

export const VIEW_TYPE_EDITOR = 'editor-plugin-sidebar';

export type SidebarPhase = 'idle' | 'reviewing' | 'reviewed' | 'error';

export type SidebarActions = {
  onReviewFull: () => void;
  onReviewDiff: () => void;
};


export class SidebarView extends ItemView {
  private currentSession: ReviewSession | null = null;
  private currentEditorView: EditorView | null = null;
  private actions: SidebarActions | null = null;
  private chatGptPlanNotice = false;
  private usageLimitShown = false;

  private elMeta!: HTMLElement;
  private elActions!: HTMLElement;
  private elPlan!: HTMLElement;
  private elState!: HTMLElement;
  private elSection!: HTMLElement;
  private elCards!: HTMLElement;
  private elLegend!: HTMLElement;
  private elChatLog!: HTMLElement;
  private elChatInput!: HTMLTextAreaElement;
  private elChatSend!: HTMLButtonElement;
  private elChatLocked!: HTMLElement;

  constructor(leaf: WorkspaceLeaf) {
    super(leaf);
  }

  getViewType(): string { return VIEW_TYPE_EDITOR; }
  getDisplayText(): string { return 'Akaire'; }
  getIcon(): string { return 'edit-3'; }

  setActions(actions: SidebarActions): void {
    this.actions = actions;
    this.wireActions();
  }

  /** Shows the "using your ChatGPT plan" line while the ChatGPT provider is selected. */
  setChatGptPlanNotice(visible: boolean): void {
    this.chatGptPlanNotice = visible;
    this.renderPlanNotice();
  }

  showUsageLimit(): void {
    this.setPhase('error');
    this.setStateBlock({
      kind: 'error',
      title: '使用量の上限に達しました',
      body: 'ChatGPT の設定でプランまたはこのアプリの上限を確認してください。',
      link: { text: '使用量を管理', href: MANAGE_USAGE_URL },
    });
    this.usageLimitShown = true;
  }

  private renderPlanNotice(): void {
    if (!this.elPlan) return;
    this.elPlan.empty();
    this.elPlan.toggleClass('akaire-hidden', !this.chatGptPlanNotice);
    if (!this.chatGptPlanNotice) return;
    this.elPlan.createSpan({ text: 'ChatGPT プランを使用中' });
    this.elPlan.createSpan({ cls: 'akaire-plan__sep', text: '·' });
    this.elPlan.createEl('a', {
      text: '使用量を管理',
      href: MANAGE_USAGE_URL,
      attr: { target: '_blank', rel: 'noopener' },
    });
  }

  onOpen(): Promise<void> {
    const root = this.contentEl;
    root.empty();
    const wrap = root.createDiv({ cls: 'akaire-root' });

    // ---- meta line (file, last-reviewed)
    this.elMeta = wrap.createDiv({ cls: 'akaire-meta' });

    // ---- action bar
    this.elActions = wrap.createDiv({ cls: 'akaire-actions' });
    // テーマによってはボタンの影が無く平らに見えるので、アイコンで押せることを示す
    const actionButton = (text: string, icon: string, action: string, cls?: string) => {
      const button = this.elActions.createEl('button', {
        cls,
        attr: { type: 'button', 'data-action': action },
      });
      setIcon(button.createSpan({ cls: 'akaire-actions__icon' }), icon);
      button.createSpan({ text });
    };
    actionButton('全文をレビュー', 'file-text', 'review-full', 'mod-cta');
    actionButton('差分のみ', 'git-compare', 'review-diff');

    // ---- plan line (ChatGPT provider only)
    this.elPlan = wrap.createDiv({ cls: 'akaire-plan akaire-hidden' });
    this.renderPlanNotice();

    // ---- transient state (empty / reviewing / error)
    this.elState = wrap.createDiv({ cls: 'akaire-state' });

    // ---- comments section
    this.elSection = wrap.createDiv();
    const head = this.elSection.createDiv({ cls: 'akaire-section-head' });
    head.createSpan({
      cls: 'akaire-section-head__title',
      attr: { id: 'akaire-section-count' },
      text: '指摘',
    });
    this.elLegend = head.createSpan({ cls: 'akaire-legend' });
    this.elCards = this.elSection.createDiv({ cls: 'akaire-cards' });
    this.elSection.addClass('akaire-hidden');

    // ---- chat
    const chat = wrap.createDiv({ cls: 'akaire-chat' });
    const chatHead = chat.createDiv({ cls: 'akaire-chat__head' });
    chatHead.createSpan({
      cls: 'akaire-chat__title',
      text: '内容について質問する',
    });

    this.elChatLog = chat.createDiv({ cls: 'akaire-chat__log' });

    this.elChatLocked = chat.createEl('p', {
      cls: 'akaire-chat__locked',
      text: 'ノートを開くと、本文について質問できます。',
    });

    const form = chat.createDiv({ cls: 'akaire-chat__form' });
    this.elChatInput = form.createEl('textarea', {
      cls: 'akaire-chat__input',
      attr: { placeholder: '例: 2段落目の主張は読み手に伝わりますか？', rows: '3' },
    });
    this.elChatSend = form.createEl('button', {
      cls: 'akaire-chat__send mod-cta',
      text: '送信',
      attr: { type: 'button' },
    });

    chat.createDiv({
      cls: 'akaire-chat__shortcut',
      text: '⌘/Ctrl + Enter で送信',
    });

    this.attachChatHandler();
    this.renderEmpty();
    this.updateChatLockUI();
    this.wireActions();
    return Promise.resolve();
  }

  onClose(): Promise<void> {
    return Promise.resolve();
  }

  bind(session: ReviewSession, editorView: EditorView): void {
    this.currentSession = session;
    this.currentEditorView = editorView;
    this.refresh();
    this.renderChatHistory();
    this.updateChatLockUI();
    this.updateMeta();
    if (session.comments.length > 0) {
      this.setPhase('reviewed');
    }
  }

  setEditorView(editorView: EditorView): void {
    this.currentEditorView = editorView;
  }

  hasSession(): boolean {
    return this.currentSession !== null;
  }

  unbind(): void {
    this.currentSession = null;
    this.currentEditorView = null;
    this.setBanner(null);
    this.elCards?.empty();
    this.elChatLog?.empty();
    this.renderEmpty();
    this.updateChatLockUI();
    this.updateMeta();
  }

  refresh(): void {
    if (!this.currentSession) {
      this.renderEmpty();
      return;
    }
    const items = this.currentSession.getVisibleItems();
    this.renderCards(items, {
      onApply: (id) => { this.currentSession!.applyComment(id); this.refresh(); },
      onKeep: (id) => { this.currentSession!.keepAsIs(id); this.refresh(); },
      onClose: (id) => { this.currentSession!.closeComment(id); this.refresh(); },
      onJump: (id) => this.jumpTo(id),
    });
    this.updateChatLockUI();
  }

  markReviewed(at: Date = new Date()): void {
    this.setPhase('reviewed');
    this.updateMeta(at);
  }

  renderCards(comments: Array<{ comment: ReviewComment; stale: boolean }>, cb: CommentCardCallbacks): void {
    if (!this.elCards) return;
    this.elCards.empty();

    if (comments.length === 0) {
      this.elSection.addClass('akaire-hidden');
      this.setStateBlock({
        kind: 'empty',
        title: '指摘なし',
        body: 'このノートに対する指摘はありません。差分レビューや、対話で追問することもできます。',
      });
      return;
    }

    this.clearStateBlock();
    this.elSection.removeClass('akaire-hidden');

    const countEl = this.containerEl.querySelector('#akaire-section-count');
    if (countEl) countEl.setText(`指摘 ${comments.length}件`);

    this.renderLegend(comments.map((c) => c.comment.severity));

    let idx = 0;
    for (const item of comments) {
      idx++;
      renderCommentCard(this.elCards, item.comment, idx, item.stale, cb);
    }
  }

  private renderLegend(severities: Array<ReviewComment['severity']>): void {
    if (!this.elLegend) return;
    this.elLegend.empty();
    const counts: Record<ReviewComment['severity'], number> = {
      warning: 0, suggestion: 0, info: 0,
    };
    for (const s of severities) counts[s]++;

    const items: Array<{ key: ReviewComment['severity']; label: string }> = [
      { key: 'warning', label: '要修正' },
      { key: 'suggestion', label: '提案' },
      { key: 'info', label: '補足' },
    ];

    this.elLegend.setText(items
      .filter((it) => counts[it.key] > 0)
      .map((it) => `${it.label} ${counts[it.key]}`)
      .join('、'));
  }

  /** legacy banner API — routes errors to the state block */
  setBanner(text: string | null): void {
    if (!text) {
      this.setPhase('idle');
      this.clearStateBlock();
      return;
    }
    this.setPhase('error');
    this.setStateBlock({
      kind: 'error',
      title: 'エラー',
      body: text,
    });
  }

  showTextlintInstallNotice(installCommand: string): void {
    this.setPhase('idle');
    this.setStateBlock({
      kind: 'notice',
      title: '内蔵ルールでチェックしています',
      body: 'textlint が見つからないため、.textlintrc の代わりに内蔵ルールを使っています。.textlintrc を使うには、ターミナルで次のコマンドを実行し、Akaire を再読み込みしてください。',
      command: installCommand,
    });
  }

  setPhase(phase: SidebarPhase): void {
    if (phase === 'reviewing') {
      this.setStateBlock({
        kind: 'reviewing',
        title: 'レビュー中…',
        body: '通常10〜60秒ほどかかります。長い原稿ではそれ以上かかることがあります。',
      });
      this.elActions
        ?.querySelectorAll('button')
        .forEach((b) => ((b).disabled = true));
    } else {
      this.elActions
        ?.querySelectorAll('button')
        .forEach((b) => ((b).disabled = false));
    }
  }

  private setStateBlock(opts: {
    kind: 'empty' | 'reviewing' | 'error' | 'notice';
    title: string;
    body: string;
    command?: string;
    link?: { text: string; href: string };
  }): void {
    if (!this.elState) return;
    this.usageLimitShown = false;
    this.elState.empty();
    this.elState.setAttribute('data-kind', opts.kind);
    this.elState.removeClass('akaire-hidden');
    this.elState.createEl('p', { cls: 'akaire-state__title', text: opts.title });
    this.elState.createEl('p', { cls: 'akaire-state__body', text: opts.body });
    if (opts.command) {
      const command = opts.command;
      const row = this.elState.createDiv({ cls: 'akaire-state__command' });
      row.createEl('code', { text: command });
      const copy = row.createEl('button', { text: 'コピー', attr: { type: 'button' } });
      const copyCommand = async () => {
        try {
          await navigator.clipboard.writeText(command);
          copy.setText('コピーしました');
        } catch {
          copy.setText('コピーできませんでした');
        }
      };
      copy.addEventListener('click', () => { void copyCommand(); });
    }
    if (opts.link) {
      this.elState.createEl('a', {
        cls: 'akaire-state__link',
        text: opts.link.text,
        href: opts.link.href,
        attr: { target: '_blank', rel: 'noopener' },
      });
    }
  }
  private clearStateBlock(): void {
    if (!this.elState) return;
    this.usageLimitShown = false;
    this.elState.empty();
    this.elState.addClass('akaire-hidden');
  }

  private renderEmpty(): void {
    this.elCards?.empty();
    this.elSection.addClass('akaire-hidden');
    this.setPhase('idle');
    this.setStateBlock({
      kind: 'empty',
      title: 'ノートを開いてください',
      body: 'Markdown ノートを開くと、ここからレビューを実行できます。コマンドパレットの「Akaire: Review whole note」からも実行できます。',
    });
  }

  private updateMeta(reviewedAt?: Date): void {
    if (!this.elMeta) return;
    this.elMeta.empty();
    this.elMeta.toggleClass('akaire-hidden', !this.currentSession);
    if (!this.currentSession) return;
    const path = this.currentSession.notePath;
    const baseName = path.split('/').pop() ?? path;
    this.elMeta.createSpan({ cls: 'akaire-meta__file', text: baseName });
    if (reviewedAt) {
      this.elMeta.createSpan({ text: `${formatTime(reviewedAt)} にレビュー` });
    }
  }

  private updateChatLockUI(): void {
    if (!this.elChatInput) return;
    // 質問はレビュー前でも送れる。ノートに結び付いていれば足りる。
    const hasNote = this.currentSession !== null;
    this.elChatInput.disabled = !hasNote;
    this.elChatSend.disabled = !hasNote;
    this.elChatLocked.toggleClass('akaire-hidden', hasNote);
  }

  private wireActions(): void {
    if (!this.actions || !this.elActions) return;
    const full = this.elActions.querySelector<HTMLButtonElement>('[data-action="review-full"]');
    const diff = this.elActions.querySelector<HTMLButtonElement>('[data-action="review-diff"]');
    if (full) full.onclick = () => this.actions!.onReviewFull();
    if (diff) diff.onclick = () => this.actions!.onReviewDiff();
  }

  private jumpTo(commentId: string): void {
    if (!this.currentEditorView || !this.currentSession) return;
    const range = this.currentSession.getAnchorRange(commentId);
    log('info', 'jumpTo resolved range', {
      commentId,
      range,
      docLen: this.currentEditorView.state.doc.length,
    });
    if (!range) return;
    const view = this.currentEditorView;
    // y: 'start' で対象を画面上部寄せ、yMargin で天井から少し離して読みやすく。
    view.dispatch({
      selection: { anchor: range.from },
      effects: [
        EditorView.scrollIntoView(range.from, { y: 'start', yMargin: 80 }),
        setJumpFlash.of(range),
      ],
    });
    view.focus();
    // フラッシュは一定時間後に消す。同じ箇所への連打でも再アニメーションが
    // 効くよう、毎回 set→clear を都度発火させる。
    window.setTimeout(() => {
      view.dispatch({ effects: setJumpFlash.of(null) });
    }, 1500);
  }

  private attachChatHandler(): void {
    if (!this.elChatSend || !this.elChatInput || !this.elChatLog) return;

    const send = async () => {
      if (!this.currentSession || !this.elChatInput.value) return;
      const msg = this.elChatInput.value;
      this.appendChatMsg('user', msg);
      this.elChatInput.value = '';
      this.elChatSend.disabled = true;
      try {
        const reply = await this.currentSession.sendChatMessage(msg);
        this.appendChatMsg('ai', reply);
        if (this.usageLimitShown) {
          // The limit block is stale once a reply went through.
          this.refresh();
          this.setPhase('reviewed');
        }
      } catch (e) {
        this.appendChatMsg('err', (e as Error).message);
        if (isChatGptError(e, 'usage_limit_exceeded')) this.showUsageLimit();
      } finally {
        this.updateChatLockUI();
      }
    };

    this.elChatSend.onclick = () => {
      void send();
    };
    this.elChatInput.addEventListener('keydown', (e) => {
      if ((e.metaKey || e.ctrlKey) && e.key === 'Enter') {
        e.preventDefault();
        void send();
      }
    });
  }

  private appendChatMsg(kind: 'user' | 'ai' | 'err', text: string): void {
    const msg = this.elChatLog.createDiv({
      cls: `akaire-chat__msg akaire-chat__msg--${kind}`,
    });
    msg.createDiv({ cls: 'akaire-chat__msg__body', text });
    this.elChatLog.scrollTop = this.elChatLog.scrollHeight;
  }

  private renderChatHistory(): void {
    if (!this.elChatLog) return;
    this.elChatLog.empty();
    if (!this.currentSession) return;
    for (const msg of this.currentSession.chatLog) {
      this.appendChatMsg(msg.kind, msg.text);
    }
  }
}

function formatTime(d: Date): string {
  const pad = (n: number) => String(n).padStart(2, '0');
  return `${pad(d.getHours())}:${pad(d.getMinutes())}`;
}
