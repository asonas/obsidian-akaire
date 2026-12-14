import {
  Plugin,
  MarkdownView,
  TFile,
  WorkspaceLeaf,
  Editor,
  FileSystemAdapter,
  requestUrl,
} from 'obsidian';
import { spawn } from 'node:child_process';
import { EditorView } from '@codemirror/view';
import { SidebarView, VIEW_TYPE_EDITOR } from './ui/SidebarView';
import { ReviewSession } from './core/ReviewSession';
import { ClaudeRunner } from './core/ClaudeRunner';
import { CodexRunner } from './core/CodexRunner';
import { OllamaRunner } from './core/OllamaRunner';
import { OllamaClient, parseHttpHeaders } from './core/OllamaClient';
import { storeOllamaHeadersSecret } from './core/OllamaHeaderSecret';
import { ChatGptAuth, type ChatGptStatus, type RequestFn } from './core/ChatGptAuth';
import { ChatGptClient } from './core/ChatGptClient';
import { isChatGptError } from './core/ChatGptError';
import { startCallbackListener } from './core/ChatGptLoopback';
import { ChatGptRunner } from './core/ChatGptRunner';
import { ChatGptPlanNoticeModal } from './ui/ChatGptPlanNoticeModal';
import type { ReviewRunner } from './core/ReviewRunner';
import { TextlintRunner } from './core/TextlintRunner';
import { BuiltinTextlintRunner } from './core/BuiltinTextlintRunner';
import { AnchorStore } from './core/AnchorStore';
import { PromptResolver } from './core/PromptResolver';
import { makeFsApi, makeAnchorFsApi } from './util/obsidianFs';
import { resolveBinary } from './util/resolveBinary';
import { log } from './util/logger';
import { anchorField, jumpFlashField, setAnchorMarks, clearAnchorMarks } from './editor/decoration';
import { AkaireSettingTab, DEFAULT_SETTINGS, type AkaireSettings } from './settings';

type StoredAkaireSettings = Partial<AkaireSettings> & {
  ollamaHeaders?: unknown;
};

// Obsidian の Editor は内部に CodeMirror 6 の EditorView を持つ。
// 公式型では未公開なので、最小限のローカル型で読み出す。
interface EditorWithCm extends Editor {
  cm: EditorView;
}
function getCmView(editor: Editor): EditorView {
  return (editor as EditorWithCm).cm;
}

// The Obsidian side of ChatGPT's injected IO. Only status and body text are
// read: `requestUrl().json` throws on empty or non-JSON bodies (revoke, SSE).
const chatGptRequest: RequestFn = async (request) => {
  const response = await requestUrl(request);
  return { status: response.status, text: response.text };
};

export default class EditorPlugin extends Plugin {
  settings: AkaireSettings = DEFAULT_SETTINGS;
  private session: ReviewSession | null = null;
  private runner!: ReviewRunner;
  // Created once: createRunner() runs on every saveSettings(), and the refresh
  // single-flight and the sign-in listener must outlive each runner.
  private chatgptAuth!: ChatGptAuth;
  private chatgptClient!: ChatGptClient;
  private chatgptSignIns = 0;
  private textlint!: TextlintRunner;
  private anchorStore!: AnchorStore;
  private promptResolver!: PromptResolver;
  private currentAbort: AbortController | null = null;
  private leafGen = 0;

  async onload(): Promise<void> {
    await this.loadSettings();
    // Ahead of getVaultRoot(), which throws off the desktop, so onunload() can close it.
    this.chatgptAuth = new ChatGptAuth({
      request: chatGptRequest,
      secrets: this.app.secretStorage,
      listen: startCallbackListener,
      openUrl: (url) => {
        window.open(url);
      },
    });
    this.chatgptClient = new ChatGptClient({
      request: chatGptRequest,
      tokens: this.chatgptAuth,
    });

    const vaultRoot = this.getVaultRoot();
    log('info', 'plugin onload start', {
      vaultRoot,
      processPath: process.env.PATH,
      processCwd: process.cwd(),
    });

    const claudeBin = resolveBinary('claude');
    const codexBin = resolveBinary('codex');
    const textlintBin = resolveBinary('textlint');
    log('info', 'binaries resolved', { claudeBin, codexBin, textlintBin });

    this.runner = this.createRunner({ claudeBin, codexBin });
    this.textlint = new TextlintRunner({
      binary: textlintBin,
      spawn,
      fallback: new BuiltinTextlintRunner(),
    });
    this.anchorStore = new AnchorStore({
      vaultRoot,
      fs: makeAnchorFsApi(this.app),
    });
    this.promptResolver = new PromptResolver({
      vaultRoot,
      fs: makeFsApi(this.app),
    });
    this.addSettingTab(new AkaireSettingTab(this.app, this));

    this.registerView(VIEW_TYPE_EDITOR, (leaf) => {
      const v = new SidebarView(leaf);
      v.setActions({
        onReviewFull: () => {
          void this.runReview('full');
        },
        onReviewDiff: () => {
          void this.runReview('diff');
        },
      });
      v.setChatGptPlanNotice(this.settings.provider === 'chatgpt');
      return v;
    });
    this.registerEditorExtension([anchorField, jumpFlashField]);

    this.registerEvent(
      this.app.workspace.on('active-leaf-change', (leaf) => {
        if (!this.app.workspace.layoutReady) return;
        void this.onLeafChange(leaf);
      })
    );

    // プラグイン再読み込み時、既にmarkdownノートが開いていれば initial probe
    this.app.workspace.onLayoutReady(() => {
      const view = this.app.workspace.getActiveViewOfType(MarkdownView);
      void this.onLeafChange(view?.leaf ?? null);
    });

    this.addCommand({
      id: 'review-changed',
      name: 'Review changed paragraphs',
      editorCallback: () => {
        void this.runReview('diff');
      },
    });
    this.addCommand({
      id: 'review-full',
      name: 'Review whole note',
      editorCallback: () => {
        void this.runReview('full');
      },
    });
    this.addCommand({
      id: 'open-sidebar',
      name: 'Open sidebar',
      callback: () => {
        void this.activateView();
      },
    });
    this.addRibbonIcon('edit-3', 'Akaire', () => {
      void this.activateView();
    });
  }

  async saveSettings(): Promise<void> {
    await this.saveData(this.settings);
    this.runner = this.createRunner({
      claudeBin: resolveBinary('claude'),
      codexBin: resolveBinary('codex'),
    });
    this.session = null;
    for (const leaf of this.app.workspace.getLeavesOfType(VIEW_TYPE_EDITOR)) {
      if (leaf.view instanceof SidebarView) {
        leaf.view.setChatGptPlanNotice(this.settings.provider === 'chatgpt');
      }
    }
    const view = this.app.workspace.getActiveViewOfType(MarkdownView);
    void this.onLeafChange(view?.leaf ?? null);
  }

  async testOllamaConnection(): Promise<string[]> {
    const client = new OllamaClient({
      baseUrl: this.settings.ollamaBaseUrl,
      headers: parseHttpHeaders(this.getOllamaHeaders()),
    }, requestUrl);
    return client.listModels();
  }

  getChatGptStatus(): ChatGptStatus & { signingIn: boolean } {
    return { ...this.chatgptAuth.getStatus(), signingIn: this.chatgptSignIns > 0 };
  }

  /** Resolves once the user has approved in the browser and the tokens are stored. */
  async signInChatGpt(): Promise<void> {
    this.chatgptSignIns += 1;
    try {
      await this.chatgptAuth.signIn();
    } finally {
      this.chatgptSignIns -= 1;
    }

    try {
      await this.loadChatGptModels();
    } catch (error) {
      // The user can retry from "Refresh models"; sign-in itself succeeded.
      log('warn', 'chatgpt model list failed after sign-in', {
        code: isChatGptError(error) ? error.code : undefined,
      });
    }
    // Reaching here means the token response confirmed the plan scope.
    const showNotice = !this.settings.chatgptPlanNoticeShown;
    this.settings.chatgptPlanNoticeShown = true;
    await this.saveSettings();
    if (showNotice) new ChatGptPlanNoticeModal(this.app).open();
  }

  cancelChatGptSignIn(): void {
    this.chatgptAuth.cancelSignIn();
  }

  /** Sign-in is per device, so the vault-synced model list is left as it is. */
  signOutChatGpt(): Promise<{ revoked: boolean }> {
    return this.chatgptAuth.signOut();
  }

  async refreshChatGptModels(): Promise<string[]> {
    const models = await this.loadChatGptModels();
    await this.saveSettings();
    return models;
  }

  private async loadChatGptModels(): Promise<string[]> {
    const models = await this.chatgptClient.listModels();
    this.settings.chatgptModels = models;
    if (models.length > 0 && !models.includes(this.settings.chatgptModel)) {
      this.settings.chatgptModel = models[0];
    }
    return models;
  }

  private createRunner(binaries: { claudeBin: string; codexBin: string }): ReviewRunner {
    if (this.settings.provider === 'codex') {
      return new CodexRunner({
        binary: binaries.codexBin,
        spawn,
        timeoutMs: 180_000,
        model: this.settings.codexModel || undefined,
      });
    }
    if (this.settings.provider === 'ollama') {
      return new OllamaRunner({
        baseUrl: this.settings.ollamaBaseUrl,
        model: this.settings.ollamaModel,
        headersText: this.getOllamaHeaders(),
      });
    }
    if (this.settings.provider === 'chatgpt') {
      return new ChatGptRunner({
        client: this.chatgptClient,
        model: this.settings.chatgptModel,
      });
    }
    return new ClaudeRunner({
      claudeBinary: binaries.claudeBin,
      spawn,
      timeoutMs: 180_000,
      model: this.settings.claudeModel || undefined,
    });
  }

  private async loadSettings(): Promise<void> {
    const stored = (await this.loadData() ?? {}) as StoredAkaireSettings;
    const legacyHeaders = stored.ollamaHeaders;
    const current = { ...stored };
    delete current.ollamaHeaders;
    this.settings = { ...DEFAULT_SETTINGS, ...current };

    if (!this.settings.ollamaHeadersSecret
      && typeof legacyHeaders === 'string'
      && legacyHeaders.trim()) {
      this.settings.ollamaHeadersSecret = storeOllamaHeadersSecret(
        legacyHeaders,
        this.app.secretStorage,
      );
    }
    if ('ollamaHeaders' in stored) await this.saveData(this.settings);
  }

  private getOllamaHeaders(): string {
    const secretId = this.settings.ollamaHeadersSecret;
    return secretId ? this.app.secretStorage.getSecret(secretId) ?? '' : '';
  }

  onunload(): void {
    this.chatgptAuth.cancelSignIn();
    this.currentAbort?.abort();
    if (this.session) void this.session.persist();
  }

  private getVaultRoot(): string {
    const adapter = this.app.vault.adapter;
    if (!(adapter instanceof FileSystemAdapter)) {
      throw new Error('Akaire requires a FileSystemAdapter (desktop only).');
    }
    return adapter.getBasePath();
  }

  private async onLeafChange(leaf: WorkspaceLeaf | null): Promise<void> {
    const sidebars = this.app.workspace.getLeavesOfType(VIEW_TYPE_EDITOR);
    const sidebarView = sidebars[0]?.view as SidebarView | undefined;

    const view = leaf?.view instanceof MarkdownView ? leaf.view : null;
    const targetFile = view?.file ?? null;

    // 非markdownリーフ（サイドバー自身、設定画面など）にフォーカスが移っただけの
    // ケースでは現在のバインディングを保持する。これがないと Jump で本文に
    // 飛ばしたり、サイドバーを直接クリックしただけでセッションがリセットされる。
    if (!targetFile || !view) {
      return;
    }

    // 同じファイルなら EditorView 参照だけ更新して終了（再描画しない）
    if (this.session && this.session.notePath === targetFile.path) {
      const cm = getCmView(view.editor);
      sidebarView?.setEditorView?.(cm);
      // サイドバーがまだセッションにバインドされていなければここで結ぶ。
      // （プラグイン起動後にサイドバーを開いた場合や、同じファイルを開いたまま
      //  サイドバーを後から開いた場合、bind() が一度も呼ばれずに残るため。）
      if (sidebarView && !sidebarView.hasSession()) {
        sidebarView.bind(this.session, cm);
      }
      return;
    }

    // ここから本物の切り替え
    this.currentAbort?.abort();
    const myGen = ++this.leafGen;

    if (this.session) {
      await this.session.persist();
      if (myGen !== this.leafGen) return;
      this.session = null;
      sidebarView?.unbind?.();
    }

    const newSession = this.makeSession(view);
    if (myGen !== this.leafGen) return;

    // frontmatter から sessionId を読む
    const cache = this.app.metadataCache.getFileCache(targetFile);
    const frontmatter: Record<string, unknown> = cache?.frontmatter ?? {};
    const fmSessionId = frontmatter.editor_session;
    if (typeof fmSessionId === 'string') newSession.sessionId = fmSessionId;

    await newSession.rehydrate();
    if (myGen !== this.leafGen) return;
    this.session = newSession;

    const cm = getCmView(view.editor);
    sidebarView?.bind?.(this.session, cm);

    // textlintの可用性を確認しバナー表示
    // normalizePath は vault 内の相対パス用で先頭の / を落とすため、絶対パスには使わない
    const absoluteFilePath = `${this.getVaultRoot()}/${targetFile.path}`;
    log('info', 'onLeafChange probing textlint', { filePath: targetFile.path, absoluteFilePath });
    const probe = await this.textlint.lint(absoluteFilePath);
    if (myGen !== this.leafGen) return;
    log('info', 'textlint probe result', probe);
    if (!probe.available) {
      sidebarView?.setBanner(`textlint が見つかりません — ${probe.reason}`);
    } else if (probe.installCommand) {
      sidebarView?.showTextlintInstallNotice(probe.installCommand);
    } else {
      sidebarView?.setBanner(null);
    }
  }

  private makeSession(view: MarkdownView): ReviewSession {
    const file = view.file;
    if (!(file instanceof TFile)) {
      throw new Error('Akaire: active markdown view has no associated file.');
    }
    const editor = view.editor;
    const cm = getCmView(view.editor);
    const bridge = {
      getText: () => editor.getValue(),
      replaceRange: (text: string, from: number, to: number) => {
        const fromPos = editor.offsetToPos(from);
        const toPos = editor.offsetToPos(to);
        editor.replaceRange(text, fromPos, toPos);
      },
      setHighlights: (marks: Array<{ from: number; to: number; commentId: string }>) => {
        cm.dispatch({
          effects: setAnchorMarks.of(
            marks.map((m) => ({ ...m, source: 'ai' as const }))
          ),
        });
      },
      clearHighlights: () => {
        cm.dispatch({ effects: clearAnchorMarks.of() });
      },
    };
    const vaultRoot = this.getVaultRoot();
    return new ReviewSession({
      notePath: file.path,
      editor: bridge,
      anchorStore: this.anchorStore,
      runner: this.runner,
      textlint: this.textlint,
      promptResolver: this.promptResolver,
      vaultDir: vaultRoot,
      // 質問から始まったセッションも、レビューと同じく frontmatter に残す。
      saveSessionId: (sessionId) => this.writeSessionId(file, sessionId),
    });
  }

  private writeSessionId(file: TFile, sessionId: string): Promise<void> {
    return this.app.fileManager.processFrontMatter(
      file,
      (fm: Record<string, unknown>) => {
        if (fm.editor_session !== sessionId) {
          fm.editor_session = sessionId;
        }
      }
    );
  }

  private async runReview(mode: 'full' | 'diff'): Promise<void> {
    log('info', 'runReview invoked', { mode, hasSession: !!this.session });
    if (!this.session) return;
    this.currentAbort?.abort();
    this.currentAbort = new AbortController();

    const startView = this.app.workspace.getActiveViewOfType(MarkdownView);
    const targetFile = startView?.file;

    const sidebar = (): SidebarView | undefined =>
      this.app.workspace.getLeavesOfType(VIEW_TYPE_EDITOR)[0]?.view as SidebarView | undefined;

    sidebar()?.setPhase?.('reviewing');

    try {
      await this.session.runReview(mode, this.currentAbort.signal);
      log('info', 'runReview completed', {
        sessionId: this.session.sessionId,
        commentCount: this.session.comments.length,
      });
      sidebar()?.setBanner?.(null);
      sidebar()?.markReviewed?.();
    } catch (e) {
      if ((e as Error).message === 'aborted') {
        sidebar()?.setPhase?.('idle');
        return;
      }
      log('error', 'runReview failed', { error: (e as Error).message });
      if (isChatGptError(e, 'usage_limit_exceeded')) {
        sidebar()?.showUsageLimit();
        return;
      }
      sidebar()?.setBanner?.(`レビュー失敗: ${(e as Error).message}`);
      return;
    }
    // 開始時のファイルがまだ同じなら frontmatter に書き戻す
    if (this.session.sessionId && targetFile) {
      const currentView = this.app.workspace.getActiveViewOfType(MarkdownView);
      if (currentView?.file?.path === targetFile.path) {
        await this.writeSessionId(targetFile, this.session.sessionId);
      }
    }
    // サイドバーをリフレッシュ
    const sb = this.app.workspace.getLeavesOfType(VIEW_TYPE_EDITOR)[0]?.view as SidebarView | undefined;
    sb?.refresh?.();
  }

  private async activateView(): Promise<void> {
    const { workspace } = this.app;
    let leaf: WorkspaceLeaf | null = null;
    const existing = workspace.getLeavesOfType(VIEW_TYPE_EDITOR);
    if (existing.length > 0) leaf = existing[0];
    else {
      leaf = workspace.getRightLeaf(false);
      await leaf?.setViewState({ type: VIEW_TYPE_EDITOR, active: true });
    }
    if (leaf) void workspace.revealLeaf(leaf);

    // 既存のセッションがあるのにサイドバーが未バインドなら結ぶ。
    // Obsidian起動時はサイドバーが閉じた状態で onLeafChange が走るため、
    // 後からサイドバーを開いても active-leaf-change が発火するまでバインドされない。
    const sidebarView = leaf?.view as SidebarView | undefined;
    const mdView = workspace.getActiveViewOfType(MarkdownView);
    if (sidebarView && this.session && mdView?.file?.path === this.session.notePath) {
      const cm = getCmView(mdView.editor);
      sidebarView.bind(this.session, cm);
    }
  }
}
