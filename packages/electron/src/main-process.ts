import type { LogLocation } from '@e2e-dev/core/engine';
import { consoleText, locationOf } from '@e2e-dev/dom/cdp';
import { answerWithin } from './budget.ts';
import { Connection, webSocketTransport } from './cdp/connection.ts';
import { releaseArguments } from './console-text.ts';
import { callForPlainData, checkJsonArgument, describeException, functionSource } from './evaluate.ts';
import type { ElectronMainModule } from './fixtures.ts';

export type MainConsole = (type: string, text: string, location: LogLocation | undefined) => void;

export class MainProcess {
  private module: Promise<string> | undefined;

  private constructor(private readonly connection: Connection) {}

  static async connect(url: string, timeoutMs: number, onConsole: MainConsole): Promise<MainProcess> {
    const connection = new Connection(await webSocketTransport(url, timeoutMs));
    const { root } = connection;
    root.on('Runtime.consoleAPICalled', (event) => {
      releaseArguments(root, event.args);
      if (event.executionContextId !== 0) onConsole(event.type, consoleText(event.args), locationOf(event.stackTrace));
    });
    await root.send('Runtime.enable');
    return new MainProcess(connection);
  }

  private electronModule(): Promise<string> {
    if (this.module === undefined) {
      const module = (async () => {
        const { result, exceptionDetails } = await this.connection.root.send('Runtime.evaluate', { expression: "require('electron')", includeCommandLineAPI: true });
        if (exceptionDetails !== undefined || result.objectId === undefined) throw new Error(`the main process has no electron module: ${exceptionDetails === undefined ? result.type : describeException(exceptionDetails)}`);
        return result.objectId;
      })();
      this.module = module;
      module.catch(() => {
        if (this.module === module) this.module = undefined;
      });
    }
    return this.module;
  }

  async evaluate<R, A>(fn: (electron: ElectronMainModule, arg: A) => R | Promise<R>, arg: A): Promise<R> {
    checkJsonArgument(arg, 'app.evaluate');
    const source = functionSource(fn, 'app.evaluate');
    const objectId = await this.electronModule();
    return (await callForPlainData(this.connection.root, { objectId, source, leading: [{ objectId }], arg })) as R;
  }

  async bind(name: string, handler: (payload: string) => void): Promise<void> {
    const { root } = this.connection;
    root.on('Runtime.bindingCalled', (event) => {
      if (event.name === name) handler(event.payload);
    });
    await root.send('Runtime.addBinding', { name });
  }

  close(): void {
    this.connection.close();
  }

  async release(withinMs: number): Promise<void> {
    await answerWithin(this.connection.root.send('Runtime.getIsolateId'), withinMs);
    this.close();
  }
}
