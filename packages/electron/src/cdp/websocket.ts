import type { Transport } from '@e2e-dev/dom/cdp';

export async function webSocketTransport(url: string, timeoutMs: number): Promise<Transport> {
  const socket = new WebSocket(url);
  await new Promise<void>((resolve, reject) => {
    const timer = setTimeout(() => {
      socket.close();
      reject(new Error(`no answer from ${url} within ${timeoutMs}ms`));
    }, timeoutMs);
    socket.addEventListener('open', () => {
      clearTimeout(timer);
      resolve();
    }, { once: true });
    socket.addEventListener('error', () => {
      clearTimeout(timer);
      reject(new Error(`cannot connect to ${url}`));
    }, { once: true });
  });
  const closes: (() => void)[] = [];
  let closed = false;
  const close = (): void => {
    if (closed) return;
    closed = true;
    socket.close();
    for (const handler of closes) handler();
  };
  socket.addEventListener('close', close);
  return {
    send: (message) => socket.send(JSON.stringify(message)),
    onMessage: (handler) => socket.addEventListener('message', (event) => {
      if (closed) return;
      let message: unknown;
      try {
        message = JSON.parse(String(event.data));
      } catch {
        close();
        return;
      }
      handler(message);
    }),
    onClose: (handler) => void closes.push(handler),
    close,
  };
}
