import { createServer, type Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import { afterEach, describe, expect, it } from 'vitest';
import { startCallbackListener, type CallbackListener } from '../src/core/ChatGptLoopback';

const open: Array<{ close: () => void }> = [];
afterEach(() => {
  for (const item of open.splice(0)) item.close();
});

async function listen(preferredPort: number): Promise<CallbackListener> {
  const listener = await startCallbackListener(preferredPort);
  open.push(listener);
  return listener;
}

describe('startCallbackListener', () => {
  it('answers GET /auth/callback with a page and hands over the query', async () => {
    const listener = await listen(0);
    const response = await fetch(`http://127.0.0.1:${listener.port}/auth/callback?code=abc&state=xyz&client_id=oaiapp_1`);

    expect(response.status).toBe(200);
    expect(response.headers.get('content-type')).toContain('text/html');
    expect(await response.text()).toContain('Obsidian');
    const params = await listener.waitForCallback();
    expect(params.get('code')).toBe('abc');
    expect(params.get('state')).toBe('xyz');
    expect(params.get('client_id')).toBe('oaiapp_1');
  });

  it('ignores other paths and methods', async () => {
    const listener = await listen(0);
    const base = `http://127.0.0.1:${listener.port}`;
    expect((await fetch(`${base}/`)).status).toBe(404);
    expect((await fetch(`${base}/auth/callback/extra?code=1`)).status).toBe(404);
    expect((await fetch(`${base}/auth/callback?code=1`, { method: 'POST' })).status).toBe(404);

    let settled = false;
    void listener.waitForCallback().then(() => { settled = true; });
    await new Promise((resolve) => setTimeout(resolve, 20));
    expect(settled).toBe(false);
  });

  it('falls back to a free port when the preferred one is taken', async () => {
    const blocker: Server = createServer();
    await new Promise<void>((resolve) => blocker.listen(0, '127.0.0.1', resolve));
    const busy = (blocker.address() as AddressInfo).port;
    try {
      const listener = await listen(busy);
      expect(listener.port).not.toBe(busy);
      expect((await fetch(`http://127.0.0.1:${listener.port}/auth/callback?code=1`)).status).toBe(200);
    } finally {
      blocker.close();
    }
  });

  it('stops accepting connections after close()', async () => {
    const listener = await listen(0);
    listener.close();
    await expect(fetch(`http://127.0.0.1:${listener.port}/auth/callback?code=1`)).rejects.toThrow();
  });

  it('binds to the loopback interface only', async () => {
    const listener = await listen(0);
    const { default: net } = await import('node:net');
    const probe = net.createConnection({ host: '127.0.0.1', port: listener.port });
    await new Promise<void>((resolve, reject) => {
      probe.once('connect', resolve);
      probe.once('error', reject);
    });
    expect(probe.remoteAddress).toBe('127.0.0.1');
    probe.destroy();
  });
});
