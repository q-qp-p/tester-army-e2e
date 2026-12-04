import { defineConfig } from 'e2e';
import { web } from '@e2e-dev/web';
import { stripe } from './services/stripe.ts';

export default defineConfig({
  projectId: 'dev.example.billing',
  services: { stripe },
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
            STRIPE_SECRET_KEY: 'sk_test_123',
            STRIPE_API_URL: services.stripe.url,
          }),
        },
      },
    },
  ],
});
