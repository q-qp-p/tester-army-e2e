import picocolors from 'picocolors';
import { optionalBoolean } from '@e2e-dev/core/lib/config/validate';
import { classifyError, errorMessage, exitCodeForCategory } from '@e2e-dev/core/lib/internal/errors';
import { redactError, registerProviderKeys } from '@e2e-dev/core/lib/run/secrecy';
import { failureLine } from '../report/format.ts';
import { discoverConfig, loadConfigModule } from '../config/load.ts';
import type { Telemetry, TelemetryDisabledBy } from '../telemetry/telemetry.ts';
import { DOCS_URL } from './docs-url.ts';
import { claimRunnerOutput } from './run-output.ts';

export type TelemetryAction = 'status' | 'enable' | 'disable';

const REASONS: Readonly<Record<TelemetryDisabledBy, string>> = {
  E2E_TELEMETRY_DISABLED: 'E2E_TELEMETRY_DISABLED is set',
  DO_NOT_TRACK: 'DO_NOT_TRACK is set',
  checkout: 'running from a source checkout of e2e',
  config: 'telemetry: false in the project config',
  preference: 'switched off with e2e telemetry disable',
  store: 'the preferences directory is not writable',
};

export async function telemetry(action: TelemetryAction, instance: Telemetry, options: { readonly cwd: string; readonly config?: string | undefined }): Promise<number> {
  const out = (text: string): void => void process.stdout.write(`${text}\n`);
  try {
    const project = await projectTelemetry(options.cwd, options.config);
    if (project !== undefined) instance.applyConfig({ telemetry: project });
  } catch (cause) {
    if (options.config !== undefined) {
      const error = classifyError(cause);
      process.stderr.write(failureLine(error));
      return exitCodeForCategory(error.category);
    }
    process.stderr.write(`the project config did not load, so the status leaves it out: ${redactError(errorMessage(cause))}\n`);
  }
  if (action !== 'status') {
    const enable = action === 'enable';
    const saved = instance.setEnabled(enable);
    if (saved === undefined) {
      process.stderr.write(`the choice could not be saved: ${instance.preferencesPath} is not writable\n`);
      return 2;
    }
    out(`telemetry ${enable ? 'enabled' : 'disabled'}; saved to ${saved}`);
  }
  const disabledBy = instance.disabledBy;
  if (disabledBy === undefined) {
    out(`Status: ${picocolors.green('enabled')}`);
    out('Anonymous usage data is sent: the command, the versions, the OS, and summaries of runs and MCP sessions. Never test names, app data, or credentials.');
  } else {
    out(`Status: ${picocolors.red('disabled')} (${REASONS[disabledBy]})`);
    out(disabledBy === 'config' ? 'No usage data is sent for this project.' : 'No usage data is sent from this machine.');
  }
  out(`Details: ${DOCS_URL}/telemetry`);
  return 0;
}

async function projectTelemetry(cwd: string, config: string | undefined): Promise<boolean | undefined> {
  const { configPath } = discoverConfig(cwd, config);
  if (configPath === undefined) return undefined;
  registerProviderKeys(process.env);
  claimRunnerOutput();
  const { registerAvailableSecrets } = await import('../config/project.ts');
  const raw = await loadConfigModule(configPath);
  registerAvailableSecrets(raw);
  return optionalBoolean(raw.telemetry, 'telemetry') ?? true;
}
