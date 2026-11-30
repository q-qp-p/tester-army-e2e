import { defineConfig } from 'e2e';
import { registerProviderKey } from 'e2e/agent';
import { web } from '@e2e-dev/web';

registerProviderKey('agentmail', process.env.AGENTMAIL_API_KEY);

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
          env: { PORT: '{port}' },
        },
      },
    },
  ],
});
