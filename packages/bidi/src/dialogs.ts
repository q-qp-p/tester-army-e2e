/**
 * Native dialogs of one attempt (alert, confirm, prompt, beforeunload), as
 * the web engine routes them: the newest handler a test registered answers
 * each one, and a dialog with none is dismissed and fails the next step, so
 * a page never hangs on one a test did not expect.
 */

import { EngineError, isE2EError } from '@e2e-dev/core/engine';

/** A native dialog as a test's handler sees it. */
export interface Dialog {
  /** The native dialog kind, independent of its message. */
  readonly type: 'alert' | 'confirm' | 'prompt' | 'beforeunload';
  /** The dialog's text. */
  readonly message: string;
  /** The text a prompt shows in its field before anyone types; empty for the other kinds. */
  readonly defaultValue: string;
  /** Accepts the dialog once, with `text` in a prompt's field. */
  accept(text?: string): Promise<void>;
  /** Dismisses the dialog once. */
  dismiss(): Promise<void>;
}

/** What answers dialogs: always accept, always dismiss, or a function that decides. */
export type DialogHandler = 'accept' | 'dismiss' | ((dialog: Dialog) => void | Promise<void>);

/** One dialog the browser opened, and how to answer it. */
export interface OpenedDialog {
  readonly type: Dialog['type'];
  readonly message: string;
  readonly defaultValue: string;
  answer(accept: boolean, text?: string): Promise<void>;
}

export class DialogRouter {
  private handlers: { readonly handler: DialogHandler }[] = [];
  private failure: Error | undefined;
  private running = new Set<Promise<void>>();
  /** Bumped by `reset`: a handler of an earlier attempt that is still running reports into none of the next one's state. */
  private generation = 0;

  /** Registers a handler (the newest wins) and returns its unsubscribe. */
  add(handler: DialogHandler): () => void {
    const registration = { handler };
    this.handlers.push(registration);
    return () => {
      this.handlers = this.handlers.filter((entry) => entry !== registration);
    };
  }

  /** The failure a dialog left for the next step, taken once. */
  take(): Error | undefined {
    const failure = this.failure;
    this.failure = undefined;
    return failure;
  }

  /** Resolves once every handler running now has returned. */
  async settled(): Promise<void> {
    while (this.running.size > 0) await Promise.allSettled(this.running);
  }

  /** Forgets every handler, failure, and running handler: a new attempt starts with none. */
  reset(): void {
    this.handlers = [];
    this.failure = undefined;
    this.running = new Set();
    this.generation += 1;
  }

  /** Routes one dialog to the newest handler. */
  dispatch(dialog: OpenedDialog): void {
    const { running } = this;
    const work = this.route(dialog).finally(() => running.delete(work));
    running.add(work);
  }

  private async route(dialog: OpenedDialog): Promise<void> {
    const handler = this.handlers.at(-1)?.handler;
    const { generation } = this;
    const latch = (error: Error): void => {
      if (this.generation === generation) this.failure ??= error;
    };
    if (handler === undefined) {
      latch(new EngineError('INVALID_STATE', `unhandled ${dialog.type} dialog: ${dialog.message}`, { retryable: false }));
      await dialog.answer(false).catch(() => undefined);
      return;
    }
    /** The handler's one answer once it gave it, still in flight or settled. */
    let given: Promise<void> | undefined;
    /** Sends the handler's one answer: a second call fails, as the web engine's does, and never reaches the browser. */
    const decide = async (accept: boolean, text?: string): Promise<void> => {
      if (given !== undefined) throw new EngineError('INVALID_STATE', `the ${dialog.type} dialog was already answered`, { retryable: false });
      given = dialog.answer(accept, text);
      await given;
    };
    /**
     * The handler's call. A handler that does not await it (`void dialog.accept()`)
     * leaves no unhandled rejection: the router reports a refused second answer
     * here, and the first answer's failure once the handler returns.
     */
    const call = (accept: boolean, text?: string): Promise<void> => {
      const second = given !== undefined;
      const answering = decide(accept, text);
      answering.catch((error: unknown) => {
        if (second) latch(error instanceof Error ? error : new Error(String(error)));
      });
      return answering;
    };
    const shown: Dialog = {
      type: dialog.type,
      message: dialog.message,
      defaultValue: dialog.defaultValue,
      accept: (text) => call(true, text),
      dismiss: () => call(false),
    };
    try {
      if (handler === 'accept') await dialog.answer(true);
      else if (handler === 'dismiss') await dialog.answer(false);
      else {
        await handler(shown);
        // A handler can return before the answer it started settles: the dialog is answered only once that answer is.
        if (given !== undefined) await given;
        else {
          // The router's dismissal is the dialog's one answer: a callback the handler kept and calls later is refused and never reaches the browser, where it could answer a newer prompt.
          given = dialog.answer(false);
          await given.catch(() => undefined);
          latch(new EngineError('INVALID_STATE', `dialog handler returned without calling accept or dismiss for ${dialog.type} dialog: ${dialog.message}`, { retryable: false }));
        }
      }
    } catch (cause) {
      latch(isE2EError(cause) || cause instanceof EngineError ? cause : new EngineError('ENGINE_FAILURE', `dialog handler failed: ${cause instanceof Error ? cause.message : String(cause)}`, { retryable: false, cause }));
      // A handler that failed while its answer was in flight (a second call beside the first) has answered: dismiss only when the browser took none.
      const took = given === undefined ? false : await given.then(() => true, () => false);
      if (!took) {
        given = dialog.answer(false);
        await given.catch(() => undefined);
      }
    }
  }
}
