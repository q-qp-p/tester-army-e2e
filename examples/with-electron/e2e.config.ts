import type { E2EConfig } from 'e2e';
import { electron } from '@e2e-dev/electron';
import { gateway } from 'ai';

export default {
  // The Vercel AI Gateway serves the model and reads AI_GATEWAY_API_KEY.
  // Only tests that use `agent` need it; tests/deterministic.e2e.ts runs without one.
  agents: {
    default: {
      model: gateway('openai/gpt-6-luna-fast'),
      system: 'You are a thorough QA agent. Verify every outcome.',
    },
  },
  targets: [
    {
      name: 'electron',
      // The runner launches the app with the `electron` package installed here,
      // on an empty user-data directory for every test.
      engine: electron(),
      app: { appPath: '.' },
    },
  ],
} satisfies E2EConfig;
