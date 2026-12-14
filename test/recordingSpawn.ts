import { spawn as nodeSpawn, type ChildProcess } from 'node:child_process';

export type SpawnCall = { args: string[]; stdin: string };

// Runs the real (fake-binary) process but records each argv and whatever the
// runner wrote to its stdin, so tests can assert what a CLI would have received.
export function recordingSpawn(calls: SpawnCall[]) {
  return (cmd: string, args: string[], opts?: { cwd?: string }): ChildProcess => {
    const child = nodeSpawn(cmd, args, opts);
    const call: SpawnCall = { args, stdin: '' };
    calls.push(call);
    const stdin = child.stdin;
    if (stdin) {
      const write = stdin.write.bind(stdin) as (...a: unknown[]) => boolean;
      const end = stdin.end.bind(stdin) as (...a: unknown[]) => typeof stdin;
      stdin.write = ((chunk: string | Buffer, ...rest: unknown[]) => {
        call.stdin += chunk.toString();
        return write(chunk, ...rest);
      }) as typeof stdin.write;
      stdin.end = ((chunk?: unknown, ...rest: unknown[]) => {
        if (typeof chunk === 'string' || Buffer.isBuffer(chunk)) call.stdin += chunk.toString();
        return end(chunk, ...rest);
      }) as typeof stdin.end;
    }
    return child;
  };
}
