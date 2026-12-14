import { Modal, Setting } from 'obsidian';
import { MANAGE_USAGE_URL } from '../core/ChatGptError';

/** Shown once, after the first sign-in that grants ChatGPT plan usage. */
export class ChatGptPlanNoticeModal extends Modal {
  onOpen(): void {
    this.setTitle('ChatGPT プランを使用しています');
    this.contentEl.createEl('p', {
      text: 'このアプリでの対象の利用は ChatGPT プランから消費されます。使用量は ChatGPT の設定で管理できます。',
    });
    new Setting(this.contentEl)
      .addButton((button) => button
        .setButtonText('使用量を管理')
        .onClick(() => {
          window.open(MANAGE_USAGE_URL);
        }))
      .addButton((button) => button
        .setButtonText('OK')
        .setCta()
        .onClick(() => {
          this.close();
        }));
  }

  onClose(): void {
    this.contentEl.empty();
  }
}
