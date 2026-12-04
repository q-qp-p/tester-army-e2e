import { createEmulator } from 'emulate';
import { defineService } from 'e2e';

export const slack = defineService({
  async *start() {
    const emulator = await createEmulator({
      service: 'slack',
      port: 0,
      seed: { slack: { channels: [{ name: 'feedback' }] } },
    });

    yield { url: emulator.url };

    await emulator.close();
  },
});
