import path from 'node:path';
import { discoverConfig, loadConfigModule, missingConfigError } from '../config/load.ts';
import { resolveConfig, type ResolvedRunConfig } from '../config/resolve-run.ts';
import { preloadBuiltinReportersIfNeeded } from '../report/builtin.ts';
import { ConfigurationError } from '@e2e-dev/core/lib/internal/errors';
import { sessionHints, type SessionGateway } from '../session-tools/surface.ts';
import { loadEngine, type EngineLookup, type FactoryRef } from './default-engine.ts';

export interface ProjectOptions {
  readonly cwd: string;
  readonly configPath?: string | undefined;
}

export type LoadedConfig = ResolvedRunConfig & { readonly configPath: string };

export function locateProjectConfig(options: ProjectOptions & { readonly gateway?: SessionGateway | undefined }): string {
  const { configPath } = discoverConfig(options.cwd, options.configPath);
  if (configPath === undefined) {
    const hints = sessionHints(options.gateway ?? 'mcp');
    throw missingConfigError(options.cwd, hints.missingConfigHint, hints.nestedConfigHint);
  }
  return configPath;
}

export type EngineSession = FactoryRef;

export function refuseEngineWithConfig(cwd: string, configPath: string | undefined, gateway: SessionGateway = 'mcp'): void {
  const found = discoverConfig(cwd, configPath).configPath;
  if (found === undefined) return;
  const hints = sessionHints(gateway);
  throw new ConfigurationError('INVALID_ARGUMENT', `${hints.openName}: ${hints.engineWithConfig(found)}`);
}

export async function loadEngineConfig(
  options: ProjectOptions & { readonly env: NodeJS.ProcessEnv; readonly gateway?: SessionGateway | undefined } & Pick<EngineLookup, 'enginesDir'>,
  session: EngineSession,
): Promise<ResolvedRunConfig> {
  const gateway = options.gateway ?? 'mcp';
  refuseEngineWithConfig(options.cwd, options.configPath, gateway);
  const engine = await loadEngine(session, { cwd: options.cwd, enginesDir: options.enginesDir, gateway });
  await preloadBuiltinReportersIfNeeded();
  return resolveConfig(
    { targets: [{ engine }] },
    { projectRoot: path.resolve(options.cwd), env: options.env, outputMode: 'session' },
  );
}

export async function loadProjectConfig(configPath: string, env: NodeJS.ProcessEnv, graph: string): Promise<LoadedConfig> {
  const [raw] = await Promise.all([loadConfigModule(configPath, { graph }), preloadBuiltinReportersIfNeeded()]);
  return { ...resolveConfig(raw, { projectRoot: path.dirname(configPath), configPath, env, outputMode: 'session' }), configPath };
}
