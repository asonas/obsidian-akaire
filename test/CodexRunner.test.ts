import { spawn } from 'node:child_process';
import path from 'node:path';
import { describe, expect, it } from 'vitest';
import { CodexRunner } from '../src/core/CodexRunner';
import { recordingSpawn, type SpawnCall } from './recordingSpawn';

const FAKE_CODEX = path.resolve(__dirname, 'fixtures/fake-codex.sh');

describe('CodexRunner', () => {
  it('parses the Codex JSONL agent message', async () => {
    const runner = new CodexRunner({
      binary: FAKE_CODEX,
      spawn,
      timeoutMs: 5_000,
    });

    const result = await runner.review({
      text: 'これは冗長です',
      systemPrompt: '簡潔にレビューする',
      sessionId: null,
      vaultDir: '/tmp',
    });

    expect(result.newSessionId).toBe('codex-session-1');
    expect(result.comments[0].quote).toBe('冗長');
  });
});

describe('CodexRunner.startChat', () => {
  it('opens a new thread with the note text, then chat() resumes the returned thread id', async () => {
    const calls: SpawnCall[] = [];
    const runner = new CodexRunner({
      binary: FAKE_CODEX,
      spawn: recordingSpawn(calls) as typeof spawn,
      timeoutMs: 5_000,
      model: 'gpt-test',
    });

    const started = await runner.startChat({
      text: 'レビュー前のノート本文',
      systemPrompt: 'ノートの編集者として答える',
      message: '結論は何ですか？',
      vaultDir: '/tmp',
    });
    await runner.chat({ message: 'もう少し詳しく', sessionId: started.newSessionId, vaultDir: '/tmp' });

    expect(started.newSessionId).toBe('codex-session-1');
    expect(started.reply).toContain('comments');

    // A new thread: `exec` without `resume`, read-only like review, model kept.
    expect(calls[0].args.slice(0, 2)).toEqual(['exec', '--json']);
    expect(calls[0].args).not.toContain('resume');
    expect(calls[0].args).toContain('read-only');
    expect(calls[0].args[calls[0].args.indexOf('--model') + 1]).toBe('gpt-test');
    expect(calls[0].stdin).toContain('ノートの編集者として答える');
    expect(calls[0].stdin).toContain('レビュー前のノート本文');
    expect(calls[0].stdin).toContain('結論は何ですか？');
    // The follow-up resumes the thread the first turn reported.
    expect(calls[1].args.slice(0, 3)).toEqual(['exec', 'resume', '--json']);
    expect(calls[1].args).toContain('codex-session-1');
    expect(calls[1].stdin).toBe('もう少し詳しく');
  });
});
