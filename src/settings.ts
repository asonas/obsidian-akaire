import {
  App,
  Notice,
  PluginSettingTab,
  SecretComponent,
  Setting,
  type SettingDefinitionItem,
} from 'obsidian';
import { isChatGptError, MANAGE_USAGE_URL } from './core/ChatGptError';
import type EditorPlugin from './main';

export type LlmProvider = 'claude' | 'codex' | 'ollama' | 'chatgpt';

export type AkaireSettings = {
  provider: LlmProvider;
  claudeModel: string;
  codexModel: string;
  ollamaBaseUrl: string;
  ollamaHeadersSecret: string;
  ollamaModel: string;
  ollamaModels: string[];
  chatgptModel: string;
  chatgptModels: string[];
  chatgptPlanNoticeShown: boolean;
};

export const DEFAULT_SETTINGS: AkaireSettings = {
  provider: 'claude',
  claudeModel: 'sonnet',
  codexModel: '',
  ollamaBaseUrl: 'http://localhost:11434',
  ollamaHeadersSecret: '',
  ollamaModel: 'gpt-oss',
  ollamaModels: [],
  chatgptModel: '',
  chatgptModels: [],
  chatgptPlanNoticeShown: false,
};

type SettingKey = Exclude<
  keyof AkaireSettings,
  'ollamaHeadersSecret' | 'ollamaModels' | 'chatgptModels' | 'chatgptPlanNoticeShown'
>;

export class AkaireSettingTab extends PluginSettingTab {
  private testingOllama = false;
  private refreshingChatGptModels = false;

  constructor(app: App, private plugin: EditorPlugin) {
    super(app, plugin);
  }

  getSettingDefinitions(): SettingDefinitionItem<SettingKey>[] {
    const modelOptions = Object.fromEntries(
      this.plugin.settings.ollamaModels.map((model) => [model, model]),
    );
    if (this.plugin.settings.ollamaModel
      && !(this.plugin.settings.ollamaModel in modelOptions)) {
      modelOptions[this.plugin.settings.ollamaModel] = this.plugin.settings.ollamaModel;
    }

    const chatgptModelOptions = Object.fromEntries(
      this.plugin.settings.chatgptModels.map((model) => [model, model]),
    );
    if (this.plugin.settings.chatgptModel
      && !(this.plugin.settings.chatgptModel in chatgptModelOptions)) {
      chatgptModelOptions[this.plugin.settings.chatgptModel] = this.plugin.settings.chatgptModel;
    }
    const chatgpt = this.plugin.getChatGptStatus();
    const isChatGpt = () => this.plugin.settings.provider === 'chatgpt';
    const signInAction = chatgpt.signedIn
      ? {
        name: 'Sign out',
        desc: 'このデバイスのサインイン情報を削除し、トークンを取り消します',
        action: () => { void this.signOutChatGpt(); },
      }
      : chatgpt.signingIn
        ? {
          name: 'Cancel sign-in',
          desc: 'ブラウザでの承認を待っています。キャンセルするとこの待ち受けを終了します',
          action: () => { this.plugin.cancelChatGptSignIn(); },
        }
        : {
          name: 'Continue with ChatGPT',
          desc: 'ブラウザで ChatGPT にサインインします。この機能は OpenAI のプレビューです',
          action: () => { void this.signInChatGpt(); },
        };

    return [
      {
        name: 'LLM provider',
        desc: 'レビューと対話に使うプロバイダ',
        control: {
          type: 'dropdown',
          key: 'provider',
          options: {
            claude: 'Claude code',
            codex: 'Codex CLI',
            ollama: 'Ollama',
            chatgpt: 'ChatGPT',
          },
        },
      },
      {
        name: 'Claude model',
        desc: '空欄なら Claude Code の既定値を使います',
        visible: () => this.plugin.settings.provider === 'claude',
        control: {
          type: 'text',
          key: 'claudeModel',
        },
      },
      {
        name: 'Codex model',
        desc: '空欄なら Codex CLI の既定値を使います',
        visible: () => this.plugin.settings.provider === 'codex',
        control: {
          type: 'text',
          key: 'codexModel',
        },
      },
      {
        name: 'Ollama URL',
        desc: 'Ollama API のベース URL。Cloudflare Access 経由の URL も指定できます',
        visible: () => this.plugin.settings.provider === 'ollama',
        control: {
          type: 'text',
          key: 'ollamaBaseUrl',
        },
      },
      {
        name: 'HTTP headers',
        desc: '1行に1つ「name: value」を記載したシークレットを選択します',
        visible: () => this.plugin.settings.provider === 'ollama',
        render: (setting: Setting) => {
          setting.addComponent((element) => new SecretComponent(this.app, element)
            .setValue(this.plugin.settings.ollamaHeadersSecret)
            .onChange(async (value) => {
              this.plugin.settings.ollamaHeadersSecret = value;
              await this.plugin.saveSettings();
            }));
        },
      },
      {
        name: this.testingOllama ? 'Testing connection…' : 'Test connection',
        desc: '接続を確認し、このサーバーで利用できるモデルを取得します',
        visible: () => this.plugin.settings.provider === 'ollama',
        disabled: () => this.testingOllama,
        action: () => {
          void this.testOllamaConnection();
        },
      },
      {
        name: 'Ollama model',
        desc: this.plugin.settings.ollamaModels.length > 0
          ? 'このサーバーにダウンロード済みのモデル'
          : '接続テストを実行するとモデルを選択できます',
        visible: () => this.plugin.settings.provider === 'ollama',
        control: {
          type: 'dropdown',
          key: 'ollamaModel',
          options: modelOptions,
          disabled: () => this.plugin.settings.ollamaModels.length === 0,
        },
      },
      {
        name: 'ChatGPT account',
        desc: chatgpt.signedIn
          ? `${chatgpt.email ?? 'ChatGPT アカウント'} でサインイン中です。使用量は ChatGPT プランから消費されます`
          : 'サインインしていません',
        visible: isChatGpt,
      },
      {
        ...signInAction,
        visible: isChatGpt,
      },
      {
        name: this.refreshingChatGptModels ? 'Refreshing models…' : 'Refresh models',
        desc: 'ChatGPT プランで使えるモデルの一覧を取得します',
        visible: isChatGpt,
        disabled: () => !chatgpt.signedIn || this.refreshingChatGptModels,
        action: () => {
          void this.refreshChatGptModels();
        },
      },
      {
        name: 'ChatGPT model',
        desc: this.plugin.settings.chatgptModels.length > 0
          ? 'ChatGPT プランで使えるモデル'
          : 'サインインしてモデルを取得すると選択できます',
        visible: isChatGpt,
        control: {
          type: 'dropdown',
          key: 'chatgptModel',
          options: chatgptModelOptions,
          disabled: () => this.plugin.settings.chatgptModels.length === 0,
        },
      },
      {
        name: 'Manage usage',
        desc: 'ChatGPT の設定で、プランの使用量を確認します',
        visible: isChatGpt,
        action: () => {
          window.open(MANAGE_USAGE_URL);
        },
      },
    ];
  }

  async setControlValue(key: string, value: unknown): Promise<void> {
    switch (key) {
      case 'provider':
        if (value !== 'claude' && value !== 'codex' && value !== 'ollama' && value !== 'chatgpt') return;
        this.plugin.settings.provider = value;
        break;
      case 'claudeModel':
      case 'codexModel':
      case 'ollamaBaseUrl':
      case 'ollamaModel':
      case 'chatgptModel':
        if (typeof value !== 'string') return;
        this.plugin.settings[key] = value.trim();
        break;
      default:
        return;
    }

    await this.plugin.saveSettings();
    if (key === 'provider') this.refreshDomState();
  }

  private async signInChatGpt(): Promise<void> {
    // signInChatGpt() marks the sign-in as pending before its first await,
    // so this re-render already shows "Cancel sign-in".
    const pending = this.plugin.signInChatGpt();
    this.update();
    try {
      await pending;
      new Notice('ChatGPT にサインインしました');
    } catch (error) {
      this.reportChatGptError(error, 'ChatGPT へのサインインに失敗しました');
    } finally {
      this.update();
    }
  }

  private async signOutChatGpt(): Promise<void> {
    try {
      const { revoked } = await this.plugin.signOutChatGpt();
      new Notice(revoked
        ? 'ChatGPT からサインアウトしました'
        : 'ChatGPT からサインアウトしました。サーバー側のトークン取り消しには失敗しました', 8_000);
    } catch (error) {
      this.reportChatGptError(error, 'サインアウトに失敗しました');
    } finally {
      this.update();
    }
  }

  private async refreshChatGptModels(): Promise<void> {
    if (this.refreshingChatGptModels) return;
    this.refreshingChatGptModels = true;
    this.update();
    try {
      const models = await this.plugin.refreshChatGptModels();
      new Notice(models.length > 0
        ? `${models.length}件のモデルを取得しました`
        : '利用できるモデルがありません');
    } catch (error) {
      this.reportChatGptError(error, 'モデルの取得に失敗しました');
    } finally {
      this.refreshingChatGptModels = false;
      this.update();
    }
  }

  private reportChatGptError(error: unknown, fallback: string): void {
    if (isChatGptError(error, 'cancelled')) return;
    const message = error instanceof Error ? error.message : fallback;
    new Notice(message, 8_000);
  }

  private async testOllamaConnection(): Promise<void> {
    if (this.testingOllama) return;
    this.testingOllama = true;
    this.update();
    try {
      const models = await this.plugin.testOllamaConnection();
      this.plugin.settings.ollamaModels = models;
      if (models.length > 0 && !models.includes(this.plugin.settings.ollamaModel)) {
        this.plugin.settings.ollamaModel = models[0];
      }
      await this.plugin.saveSettings();
      new Notice(models.length > 0
        ? `Ollama に接続しました。${models.length}件のモデルを取得しました`
        : 'Ollama に接続しましたが、利用できるモデルがありません');
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error);
      new Notice(`Ollama への接続に失敗しました: ${message}`, 8_000);
    } finally {
      this.testingOllama = false;
      this.update();
    }
  }
}
