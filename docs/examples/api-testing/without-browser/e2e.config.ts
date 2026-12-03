import type { E2EConfig } from 'e2e';
import { defineEngine } from 'e2e/engine';

const empty = defineEngine({ name: 'empty', version: '1.0.0', spiVersion: 1, platform: 'none' });

export default {
  targets: [{ name: 'api', engine: empty }],
} satisfies E2EConfig;
