import { createEmulator } from 'emulate';
import { defineService } from 'e2e';

export const github = defineService({
  async *start() {
    const emulator = await createEmulator({
      service: 'github',
      port: 0,
      seed: {
        tokens: { gh_test: { login: 'octocat', scopes: ['repo'] } },
        github: {
          users: [{ login: 'octocat' }],
          repos: [{ owner: 'octocat', name: 'hello-world' }],
        },
      },
    });

    yield { url: emulator.url, token: 'gh_test' };

    await emulator.close();
  },
});
