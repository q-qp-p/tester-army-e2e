import type { E2EConfig } from 'e2e';
import { desktop } from '@e2e-dev/desktop';
import { mobile } from '@e2e-dev/mobile';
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
  // Pick one with --target or the test:e2e:ios and test:e2e:macos scripts.
  targets: [
    {
      name: 'ios',
      engine: mobile({ platform: 'ios' }),
      // PRODUCT_BUNDLE_IDENTIFIER in the Xcode project. Build and install the app
      // first with Xcode's Run command; the tests open the installed app.
      app: { bundleId: 'dev.e2e.examples.swiftui' },
    },
    {
      name: 'macos',
      engine: desktop(),
      // Built by `npm run build:macos`, which `npm run test:e2e:macos` runs first.
      app: { appPath: '../build/Build/Products/Debug/HelloApp.app' },
    },
  ],
  workers: 1,
} satisfies E2EConfig;
