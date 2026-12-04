import { defineConfig } from 'e2e';
import { web } from '@e2e-dev/web';
import { slack } from './services/slack.ts';

export default defineConfig({
  projectId: 'dev.example.feedback',
  services: { slack },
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
            SLACK_BOT_TOKEN: 'xoxb-test',
            SLACK_API_URL: `${services.slack.url}/api`,
          }),
        },
      },
    },
  ],
});
