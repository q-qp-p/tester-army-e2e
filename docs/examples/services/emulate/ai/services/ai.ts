import { createEmulator } from 'emulate';
import { defineService } from 'e2e';

export const ai = defineService({
  async *start() {
    const emulator = await createEmulator({
      service: 'ai',
      port: 0,
      seed: {
        ai: {
          rules: [{ id: 'summary', reply: [{ type: 'text', text: 'A short summary of the article.' }] }],
        },
      },
    });

    yield { url: emulator.url };

    await emulator.close();
  },
});
