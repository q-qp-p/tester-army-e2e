import { Connection, type Session } from '@e2e-dev/dom/cdp';

export function answeringSession(answer: (method: string) => object = () => ({})): Session {
  let receive: (message: unknown) => void = () => undefined;
  const connection = new Connection({
    send: (message) => {
      const { id, method }: { readonly id: number; readonly method: string } = message;
      const result = answer(method);

      queueMicrotask(() => receive({ id, result }));
    },
    onMessage: (handler) => {
      receive = handler;
    },
    onClose: () => undefined,
    close: () => undefined,
  });

  return connection.session('S1');
}
