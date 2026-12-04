import { createEmulator } from 'emulate';
import { defineService } from 'e2e';

export const twilio = defineService({
  async *start() {
    const emulator = await createEmulator({ service: 'twilio', port: 0 });

    yield {
      url: emulator.url,
      accountSid: 'AC00000000000000000000000000000000',
      authToken: 'twilio_test_auth_token',
      verifyServiceSid: 'VA00000000000000000000000000000000',
    };

    await emulator.close();
  },
});
