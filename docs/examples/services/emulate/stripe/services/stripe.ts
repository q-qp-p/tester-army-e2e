import { createEmulator } from 'emulate';
import { defineService } from 'e2e';

export const stripe = defineService({
  async *start() {
    const emulator = await createEmulator({ service: 'stripe', port: 0 });

    yield { url: emulator.url };

    await emulator.close();
  },
});
