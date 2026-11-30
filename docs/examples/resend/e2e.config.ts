import { defineConfig } from 'e2e';
import { registerProviderKey } from 'e2e/agent';
import { web } from '@e2e-dev/web';

registerProviderKey('resend', process.env.RESEND_API_KEY);

export default defineConfig({
  projectId: 'dev.example.signup',
  targets: [
    {
      name: 'web',
      engine: web(),
      app: {
        url: 'http://127.0.0.1:0',
        command: {
          executable: 'node',
          args: ['app/server.mjs'],
          inheritEnv: ['RESEND_API_KEY'],
          env: { PORT: '{port}' },
        },
      },
    },
  ],
});
