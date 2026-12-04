import { defineConfig } from 'e2e';
import { web } from '@e2e-dev/web';
import { twilio } from './services/twilio.ts';

export default defineConfig({
  projectId: 'dev.example.phone',
  services: { twilio },
  targets: [
    {
      name: 'web',
      engine: web(),
      app: {
        url: 'http://127.0.0.1:0',
        command: {
          executable: 'node',
          args: ['app/server.mjs'],
          env: ({ services }) => ({
            PORT: '{port}',
            TWILIO_ACCOUNT_SID: services.twilio.accountSid,
            TWILIO_AUTH_TOKEN: services.twilio.authToken,
            TWILIO_VERIFY_SERVICE_SID: services.twilio.verifyServiceSid,
            TWILIO_API_URL: services.twilio.url,
          }),
        },
      },
    },
  ],
});
