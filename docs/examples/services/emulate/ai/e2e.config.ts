import { defineConfig } from 'e2e';
import { web } from '@e2e-dev/web';
import { ai } from './services/ai.ts';

export default defineConfig({
  projectId: 'dev.example.summaries',
  services: { ai },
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
            OPENAI_API_KEY: 'test',
            OPENAI_BASE_URL: `${services.ai.url}/v1`,
          }),
        },
      },
    },
  ],
});
