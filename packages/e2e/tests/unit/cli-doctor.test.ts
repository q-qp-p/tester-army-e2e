import { existsSync, mkdirSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { doctor, formatDoctorReport, type DoctorOptions, type DoctorReport } from '../../src/cli/doctor.ts';
import { cancelledError } from '@e2e-dev/core/lib/internal/time';
import { withProcessOutput } from '../../src/run/process-output.ts';
import { processSecrets } from '@e2e-dev/core/lib/run/secrecy';
import { createProject, type FixtureProject } from '../helpers/run-project.ts';

const projects: FixtureProject[] = [];

afterEach(() => {
  for (const project of projects.splice(0)) project.cleanup();
});

function slowProject(): FixtureProject {
  const project = createProject({
    'e2e.config.ts': `import { writeFileSync } from 'node:fs';
import { defineEngine } from '../../../src/engine/index.ts';

const slow = defineEngine({
  name: 'slow',
  version: '1.0.0',
  platform: 'fake',
  appIdentity: () => 'slow',
  start: async () => ({ launch: async () => ({ dispose: async () => undefined }), dispose: async () => undefined }),
  doctor: (options) =>
    new Promise((resolve) =>
      options.signal.addEventListener('abort', () =>
        setTimeout(() => {
          writeFileSync(\`\${options.projectRoot}/closed\`, '');
          resolve([]);
        }, 200),
      ),
    ),
});

export default { tests: 'tests/**/*.e2e.ts', targets: [{ name: 'slow', engine: slow }] };
`,
  });
  projects.push(project);
  return project;
}

function run(project: FixtureProject, signal: AbortSignal, extra: Partial<DoctorOptions> = {}): Promise<DoctorReport> {
  return withProcessOutput(processSecrets, (output) =>
    doctor({ version: '0.0.0', cwd: project.dir, env: process.env, headed: false, checkModel: false, signal, output, notice: () => {}, ...extra }),
  );
}

describe('doctor', () => {
  it('waits for a cancelled engine to settle before it reports', async () => {
    const project = slowProject();
    const controller = new AbortController();
    setTimeout(() => controller.abort(cancelledError()), 200);
    const report = await run(project, controller.signal);
    expect(existsSync(path.join(project.dir, 'closed'))).toBe(true);
    expect(report.checks.find((check) => check.target === 'slow')).toMatchObject({ id: 'engine', status: 'fail', code: 'CANCELLED' });
  });

  it('fails an engine that outlives its budget as ENGINE_FAILURE, after it settled', async () => {
    const project = slowProject();
    const report = await run(project, new AbortController().signal, { engineTimeoutMs: 100 });
    expect(existsSync(path.join(project.dir, 'closed'))).toBe(true);
    expect(report.checks.find((check) => check.target === 'slow')).toMatchObject({
      id: 'engine',
      status: 'fail',
      code: 'ENGINE_FAILURE',
      message: 'engine "slow" did not finish its checks within 100ms',
    });
    expect(formatDoctorReport(report)).toContain('1 check failed - fix the ✗ items above and re-run e2e doctor');
  });

  it('instructs the user to repair or remove an unreadable stored OAuth file before signing in', async () => {
    const project = createProject({
      'e2e.config.ts': `import { defineEngine } from '../../../src/engine/index.ts';
import { createScriptedInstance, scriptedResult } from '../../helpers/scripted-model.ts';
import { withLogin } from '../../../src/oauth/login-model.ts';

const engine = defineEngine({
  name: 'plain',
  version: '1.0.0',
  platform: 'fake',
  appIdentity: () => 'plain',
  start: async () => ({ launch: async () => ({ dispose: async () => undefined }), dispose: async () => undefined }),
});
const signed = withLogin(createScriptedInstance('openai', 'gpt-5', async () => scriptedResult([{ type: 'text', text: 'OK' }], 'stop')), 'openai');

export default {
  tests: 'tests/**/*.e2e.ts',
  targets: [{ name: 'plain', engine }],
  agents: { oauth: { model: signed } },
};
`,
    });
    projects.push(project);
    const configHome = path.join(project.dir, 'cfg');
    mkdirSync(path.join(configHome, 'e2e'), { recursive: true });
    writeFileSync(path.join(configHome, 'e2e', 'oauth.json'), '{not-json');

    const report = await run(project, new AbortController().signal, {
      env: { XDG_CONFIG_HOME: configHome },
    });
    expect(report.checks.find((check) => check.agent === 'oauth')).toMatchObject({
      status: 'fail',
      code: 'MODEL_UNAVAILABLE',
      message: expect.stringMatching(/oauth\.json is not valid JSON; repair or remove the credentials file, then run `npx e2e login openai`/),
    });
  });
});
