import { createEmulator } from 'emulate';
import { defineService } from 'e2e';

export const google = defineService({
  async *start() {
    const emulator = await createEmulator({
      service: 'google',
      port: 0,
      seed: { google: { users: [{ email: 'ada@example.com', name: 'Ada Lovelace' }] } },
    });

    yield { url: emulator.url };

    await emulator.close();
  },
});
