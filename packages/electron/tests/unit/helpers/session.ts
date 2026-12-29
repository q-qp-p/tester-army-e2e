import { Connection, type Session } from '@e2e-dev/dom/cdp';

export function answeringSession(answer: (method: string) => object = () => ({}), refuse: (method: string) => string | undefined = () => undefined): Session {
  let receive: (message: unknown) => void = () => undefined;
  const connection = new Connection({
    send: (message) => {
      const { id, method }: { readonly id: number; readonly method: string } = message;
      const refusal = refuse(method);
      const reply = refusal === undefined ? { id, result: answer(method) } : { id, error: { code: -32000, message: refusal } };

      queueMicrotask(() => receive(reply));
    },
    onMessage: (handler) => {
      receive = handler;
    },
    onClose: () => undefined,
    close: () => undefined,
  });

  return connection.session('S1');
}
