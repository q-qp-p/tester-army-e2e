import type { E2EConfig } from 'e2e';
import { mobile } from '@e2e-dev/mobile-experimental';
import { github } from '@e2e-dev/github';
import { htmlReport } from '@e2e-dev/html-reporter';

const APP_ID = 'dev.e2e.benchmark';

process.env.E2E_MOBILE_BENCHMARK_ENGINE = 'experimental';

const comment = process.env.E2E_MOBILE_BENCHMARK_COMMENT;

const iosDevices = process.env.E2E_MOBILE_BENCHMARK_IOS_DEVICE?.split(',')
  .map((udid) => udid.trim())
  .filter((udid) => udid !== '');

const ios = mobile({
  platform: 'ios',
  device: iosDevices === undefined || iosDevices.length !== 1 ? iosDevices : iosDevices[0],
  session: 'e2e-mobile-experimental-ios',
  app: { bundleId: APP_ID, appPath: process.env.E2E_MOBILE_BENCHMARK_IOS_APP },
  transition: 1_500,
});

const android = mobile({
  platform: 'android',
  device: process.env.E2E_MOBILE_BENCHMARK_ANDROID_DEVICE,
  session: 'e2e-mobile-experimental-android',
  app: { bundleId: APP_ID, appPath: process.env.E2E_MOBILE_BENCHMARK_ANDROID_APP },
  transition: 1_500,
});

export default {
  projectId: 'dev.e2e.mobile-benchmark-experimental',
  tests: 'tests/**/*.e2e.ts',
  targets: [
    {
      name: 'ios-simulator',
      engine: ios,
      appIdentity: `${APP_ID}-ios`,
    },
    {
      name: 'android-emulator',
      engine: android,
      appIdentity: `${APP_ID}-android`,
    },
  ],
  workers: Math.max(1, iosDevices?.length ?? 1),
  reporters: ['list', github({ ...(comment === undefined ? {} : { key: comment }), artifact: htmlReport() })],
  credentials: {
    benchmark: {
      username: 'tester@tester.army',
      password: 'benchmark123',
    },
  },
} satisfies E2EConfig;
