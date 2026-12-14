import type { ChildProcess } from 'node:child_process';
import { existsSync, readFileSync } from 'node:fs';
import { dirname, isAbsolute, join } from 'node:path';
import type { TextlintResult, TextlintMessage } from '../types';
import { log } from '../util/logger';
import { buildTextlintInstallCommand } from './textlintInstallCommand';

export type SpawnFn = (
  cmd: string,
  args: string[],
  opts?: { cwd?: string }
) => ChildProcess;

const TEXTLINTRC_NAMES = [
  '.textlintrc',
  '.textlintrc.json',
  '.textlintrc.js',
  '.textlintrc.yml',
  '.textlintrc.yaml',
];

function findUpwardTextlintrc(start: string): string | null {
  let dir = start;
  while (true) {
    for (const name of TEXTLINTRC_NAMES) {
      const candidate = join(dir, name);
      if (existsSync(candidate)) return candidate;
    }
    const parent = dirname(dir);
    if (parent === dir) return null;
    dir = parent;
  }
}

function readConfigText(configPath: string | null): string | null {
  if (!configPath || configPath.endsWith('.js')) return null;
  try {
    return readFileSync(configPath, 'utf8');
  } catch {
    return null;
  }
}

export class TextlintRunner {
  constructor(
    private opts: {
      binary: string;
      preArgs?: string[];
      spawn: SpawnFn;
      // .textlintrc がノートの祖先ディレクトリに無い場合に使う既定の設定ファイル。
      // Akaireはプラグインフォルダに同梱した.textlintrc.jsonを渡す。
      defaultConfigPath?: string;
      fallback?: { lint(filePath: string): Promise<TextlintResult> };
    }
  ) {}

  async lint(filePath: string): Promise<TextlintResult> {
    // textlint は CWD から `.textlintrc` を探すので、ファイルのあるディレクトリを cwd にする
    const cwd = isAbsolute(filePath) ? dirname(filePath) : undefined;
    const upwardConfig = cwd ? findUpwardTextlintrc(cwd) : null;
    const hasUpwardConfig = upwardConfig !== null;
    if (cwd && !hasUpwardConfig && this.opts.fallback) {
      return this.opts.fallback.lint(filePath);
    }
    const useDefault =
      !!this.opts.defaultConfigPath &&
      !!cwd &&
      !hasUpwardConfig &&
      existsSync(this.opts.defaultConfigPath);
    const args = [
      ...(this.opts.preArgs ?? []),
      ...(useDefault ? ['--config', this.opts.defaultConfigPath!] : []),
      '-f',
      'json',
      filePath,
    ];
    log('info', 'TextlintRunner.lint spawn', {
      binary: this.opts.binary,
      args,
      cwd,
      useDefaultConfig: useDefault,
    });
    return new Promise((resolve) => {
      const child = this.opts.spawn(this.opts.binary, args, cwd ? { cwd } : undefined);
      let stdout = '';
      let stderr = '';
      let spawnFailed = false;
      child.stdout?.on('data', (d: Buffer) => { stdout += d.toString(); });
      child.stderr?.on('data', (d: Buffer) => { stderr += d.toString(); });
      child.on('error', (e) => {
        spawnFailed = true;
        log('error', 'TextlintRunner spawn error', { binary: this.opts.binary, error: e.message });
        if (this.opts.fallback) {
          const installCommand = buildTextlintInstallCommand(readConfigText(upwardConfig));
          const fallback = this.opts.fallback;
          void (async () => {
            try {
              const result = await fallback.lint(filePath);
              resolve(result.available ? { ...result, installCommand } : result);
            } catch (fallbackError) {
              resolve({ available: false, reason: `built-in textlint error: ${(fallbackError as Error).message}` });
            }
          })();
        } else {
          resolve({ available: false, reason: `spawn error: ${e.message}` });
        }
      });
      child.on('close', (code) => {
        log('info', 'TextlintRunner closed', { code, stdoutLen: stdout.length, stderr: stderr.trim() });
        // spawn に失敗すると Node は error の後に close も code -2 などで発火させる。
        // 結果は error ハンドラ側（フォールバック）に任せる。
        if (spawnFailed) return;
        if (code !== 0 && code !== 1) {
          resolve({ available: false, reason: `exit ${code}: ${stderr.trim()}` });
          return;
        }
        // textlint は .textlintrc が見つからないとき exit 1 と共に
        // "== No rules found ==" を stdout に書き出す。バイナリ自体は動いている
        // ので "見つからない" 扱いにせず、findings 0 件として扱う。
        if (/No rules? found/i.test(stdout)) {
          log('info', 'TextlintRunner no rules configured', { cwd });
          resolve({ available: true, messages: [] });
          return;
        }
        try {
          const arr = JSON.parse(stdout) as Array<{ messages?: TextlintMessage[] }> | undefined;
          const messages: TextlintMessage[] = arr?.[0]?.messages ?? [];
          resolve({ available: true, messages });
        } catch (e) {
          resolve({ available: false, reason: `parse failed: ${(e as Error).message}` });
        }
      });
    });
  }
}
