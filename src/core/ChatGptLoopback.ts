import { createServer, type Server } from 'node:http';

export const CALLBACK_PATH = '/auth/callback';

export type CallbackListener = {
  port: number;
  /** Resolves with the query of the first GET /auth/callback. Never rejects. */
  waitForCallback(): Promise<URLSearchParams>;
  close(): void;
};

const PAGE = [
  '<!doctype html>',
  '<html lang="ja"><head><meta charset="utf-8"><title>Akaire</title></head>',
  '<body style="font-family: sans-serif; margin: 3rem;">',
  '<p>このタブを閉じて Obsidian に戻ってください。</p>',
  '</body></html>',
].join('');

function listenOn(server: Server, port: number): Promise<void> {
  return new Promise((resolve, reject) => {
    const onError = (error: Error): void => reject(error);
    server.once('error', onError);
    server.listen(port, '127.0.0.1', () => {
      server.off('error', onError);
      resolve();
    });
  });
}

/**
 * Starts a one-shot HTTP listener on 127.0.0.1 for the OAuth redirect. It
 * prefers `preferredPort` and falls back to an OS-chosen port when that one is
 * busy. Only GET /auth/callback is answered; everything else is a 404.
 */
export async function startCallbackListener(preferredPort: number): Promise<CallbackListener> {
  let deliver!: (params: URLSearchParams) => void;
  const callback = new Promise<URLSearchParams>((resolve) => {
    deliver = resolve;
  });

  const server = createServer((req, res) => {
    let url: URL;
    try {
      url = new URL(req.url ?? '/', 'http://127.0.0.1');
    } catch {
      res.writeHead(404, { Connection: 'close' }).end();
      return;
    }
    if (req.method !== 'GET' || url.pathname !== CALLBACK_PATH) {
      res.writeHead(404, { Connection: 'close' }).end();
      return;
    }
    res.writeHead(200, {
      'Content-Type': 'text/html; charset=utf-8',
      'Cache-Control': 'no-store',
      Connection: 'close',
    });
    res.end(PAGE);
    deliver(url.searchParams);
  });

  try {
    await listenOn(server, preferredPort);
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== 'EADDRINUSE') throw error;
    await listenOn(server, 0);
  }

  const address = server.address();
  if (address === null || typeof address === 'string') {
    server.close();
    throw new Error('Callback listener has no TCP port');
  }

  return {
    port: address.port,
    waitForCallback: () => callback,
    close: () => {
      if (!server.listening) return;
      server.close();
      // The callback response sets `Connection: close`, so an in-flight response
      // finishes on its own. Only idle sockets (browser preconnects) are dropped.
      server.closeIdleConnections();
    },
  };
}
