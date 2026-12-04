/**
 * Asserts that every code block a docs page or the consumer skill shows from
 * `docs/examples/` matches the file it came from, and that every example file
 * is shown somewhere.
 *
 * The examples are typechecked against the built packages (`pnpm --filter
 * @e2e-dev/docs typecheck`); a page cannot import a file and a
 * skill is plain markdown, so the page carries a copy of each and this script
 * keeps the copies honest.
 *
 * The map below names which page shows each example, and is the only place
 * that knows it; the file list is read from the filesystem (`docs-examples.ts`)
 * rather than trusted to the map, so an example added without a page is
 * reported instead of silently unchecked.
 *
 * Usage: `node scripts/check-docs-examples.ts`. Exits 1 listing every block
 * that drifted from its example, and every example no page shows.
 */

import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { unmappedExamples } from './docs-examples.ts';

const ROOT = fileURLToPath(new URL('..', import.meta.url));
/** Example file to the page that shows it verbatim. */
const EXAMPLES: Record<string, string> = {
  'docs/examples/vercel/e2e.config.ts': 'docs/ci/vercel-previews.mdx',
  'docs/examples/browser-run/e2e.config.ts': 'docs/integrations/browser-run.mdx',
  'docs/examples/agentmail/e2e.config.ts': 'docs/integrations/agentmail.mdx',
  'docs/examples/agentmail/tests/signup.e2e.ts': 'docs/integrations/agentmail.mdx',
  'docs/examples/resend/e2e.config.ts': 'docs/integrations/resend.mdx',
  'docs/examples/resend/tests/signup.e2e.ts': 'docs/integrations/resend.mdx',
  'docs/examples/runner/run.ts': 'docs/reference/runner.mdx',
  'docs/examples/core/prices.ts': 'docs/core.mdx',
  'docs/examples/core/checkout.ts': 'docs/core.mdx',
  'docs/examples/core/chat.e2e.ts': 'docs/core.mdx',
  'docs/examples/core/desktop.ts': 'docs/core.mdx',
  'docs/examples/runner/explore.ts': 'docs/reference/runner.mdx',
  'docs/examples/limrun/e2e.config.ts': 'docs/integrations/limrun.mdx',
  'docs/examples/limrun/greeting.e2e.ts': 'docs/integrations/limrun.mdx',
  'docs/examples/quickstart/e2e.config.ts': 'docs/quickstart.mdx',
  'docs/examples/quickstart/tests/example.e2e.ts': 'docs/quickstart.mdx',
  'docs/examples/quickstart/tests/agent.e2e.ts': 'docs/quickstart.mdx',
  'docs/examples/quickstart/mobile/e2e.config.ts': 'docs/quickstart.mdx',
  'docs/examples/quickstart/mobile/tests/example.e2e.ts': 'docs/quickstart.mdx',
  'docs/examples/quickstart/mobile/tests/agent.e2e.ts': 'docs/quickstart.mdx',
  'docs/examples/quickstart/e2e.command.config.ts': 'docs/web.mdx',
  'docs/examples/nextjs/e2e.config.ts': 'docs/frameworks/nextjs.mdx',
  'docs/examples/quickstart/e2e.common.config.ts': 'docs/quickstart.mdx',
  'docs/examples/javascript/e2e.config.js': 'docs/reference/config.mdx',
  'docs/examples/desktop/e2e.config.ts': 'docs/desktop.mdx',
  'docs/examples/desktop/tests/sign-in.e2e.ts': 'docs/desktop.mdx',
  'docs/examples/electron/e2e.config.ts': 'docs/electron.mdx',
  'docs/examples/electron/tests/sign-in.e2e.ts': 'docs/electron.mdx',
  'docs/examples/mobile/device-provider.ts': 'docs/mobile.mdx',
  'docs/examples/mobile/device-cloud-provider.ts': 'docs/mobile.mdx',
  'docs/examples/mobile/testmu.config.ts': 'docs/integrations/testmu.mdx',
  'docs/examples/mobile/testmu.e2e.ts': 'docs/integrations/testmu.mdx',
  'docs/examples/mobile/browserstack.config.ts': 'docs/integrations/browserstack.mdx',
  'docs/examples/mobile/browserstack.e2e.ts': 'docs/integrations/browserstack.mdx',
  'docs/examples/mobile/e2b.config.ts': 'docs/integrations/e2b.mdx',
  'docs/examples/web/browser-provider.ts': 'docs/reference/web.mdx',
  'docs/examples/web/moli.config.ts': 'docs/integrations/moli.mdx',
  'docs/examples/web/testmu-browsers.config.ts': 'docs/integrations/testmu.mdx',
  'docs/examples/web/e2b-browsers.config.ts': 'docs/integrations/e2b.mdx',
  'docs/examples/web/e2b-template.ts': 'docs/integrations/e2b.mdx',
  'docs/examples/appium/e2e.config.ts': 'docs/migrate/appium.mdx',
  'docs/examples/appium/tests/login.e2e.ts': 'docs/migrate/appium.mdx',
  'docs/examples/appium/tests/order-link.e2e.ts': 'docs/migrate/appium.mdx',
  'docs/examples/fixtures/tests/fixtures.ts': 'docs/fixtures.mdx',
  'docs/examples/fixtures/tests/tasks.e2e.ts': 'docs/fixtures.mdx',
  'docs/examples/fixtures/platforms/e2e.config.ts': 'docs/fixtures.mdx',
  'docs/examples/fixtures/platforms/tests/fixtures.ts': 'docs/fixtures.mdx',
  'docs/examples/services/services/email.ts': 'docs/services.mdx',
  'docs/examples/services/e2e.config.ts': 'docs/services.mdx',
  'docs/examples/services/tests/fixtures.ts': 'docs/services.mdx',
  'docs/examples/services/tests/signup.e2e.ts': 'docs/services.mdx',
  'docs/examples/services/emulate/resend/services/resend.ts': 'docs/integrations/emulate.mdx',
  'docs/examples/services/emulate/resend/e2e.config.ts': 'docs/integrations/emulate.mdx',
  'docs/examples/services/emulate/resend/tests/fixtures.ts': 'docs/integrations/emulate.mdx',
  'docs/examples/services/emulate/resend/tests/signup.e2e.ts': 'docs/integrations/emulate.mdx',
  'docs/examples/services/emulate/github/services/github.ts': 'docs/integrations/emulate.mdx',
  'docs/examples/services/emulate/github/e2e.config.ts': 'docs/integrations/emulate.mdx',
  'docs/examples/services/emulate/github/tests/fixtures.ts': 'docs/integrations/emulate.mdx',
  'docs/examples/services/emulate/github/tests/report-bug.e2e.ts': 'docs/integrations/emulate.mdx',
  'docs/examples/services/emulate/stripe/services/stripe.ts': 'docs/integrations/emulate.mdx',
  'docs/examples/services/emulate/stripe/e2e.config.ts': 'docs/integrations/emulate.mdx',
  'docs/examples/services/emulate/stripe/tests/fixtures.ts': 'docs/integrations/emulate.mdx',
  'docs/examples/services/emulate/stripe/tests/subscribe.e2e.ts': 'docs/integrations/emulate.mdx',
  'docs/examples/services/emulate/google/services/google.ts': 'docs/integrations/emulate.mdx',
  'docs/examples/services/emulate/google/e2e.config.ts': 'docs/integrations/emulate.mdx',
  'docs/examples/services/emulate/google/tests/fixtures.ts': 'docs/integrations/emulate.mdx',
  'docs/examples/services/emulate/google/tests/sign-in.e2e.ts': 'docs/integrations/emulate.mdx',
  'docs/examples/services/emulate/twilio/services/twilio.ts': 'docs/integrations/emulate.mdx',
  'docs/examples/services/emulate/twilio/e2e.config.ts': 'docs/integrations/emulate.mdx',
  'docs/examples/services/emulate/twilio/tests/fixtures.ts': 'docs/integrations/emulate.mdx',
  'docs/examples/services/emulate/twilio/tests/verify-phone.e2e.ts': 'docs/integrations/emulate.mdx',
  'docs/examples/services/emulate/slack/services/slack.ts': 'docs/integrations/emulate.mdx',
  'docs/examples/services/emulate/slack/e2e.config.ts': 'docs/integrations/emulate.mdx',
  'docs/examples/services/emulate/slack/tests/fixtures.ts': 'docs/integrations/emulate.mdx',
  'docs/examples/services/emulate/slack/tests/send-feedback.e2e.ts': 'docs/integrations/emulate.mdx',
  'docs/examples/services/emulate/ai/services/ai.ts': 'docs/integrations/emulate.mdx',
  'docs/examples/services/emulate/ai/e2e.config.ts': 'docs/integrations/emulate.mdx',
  'docs/examples/services/emulate/ai/tests/fixtures.ts': 'docs/integrations/emulate.mdx',
  'docs/examples/services/emulate/ai/tests/summarize.e2e.ts': 'docs/integrations/emulate.mdx',
  'docs/examples/models/e2e.decision.config.ts': 'docs/decision-models.mdx',
  'docs/examples/models/tests/decision.e2e.ts': 'docs/decision-models.mdx',
  'docs/examples/page-objects/tests/pages/sign-in-page.ts': 'docs/page-object-model.mdx',
  'docs/examples/page-objects/tests/fixtures.ts': 'docs/page-object-model.mdx',
  'docs/examples/page-objects/tests/sign-in.e2e.ts': 'docs/page-object-model.mdx',
  'docs/examples/filters/e2e.config.ts': 'docs/filters.mdx',
  'docs/examples/filters/areas-filter.ts': 'docs/filters.mdx',
  'docs/examples/filters/e2e.areas.config.ts': 'docs/filters.mdx',
  'docs/examples/filters/tuned-filter.ts': 'docs/filters.mdx',
  'docs/examples/api-testing/without-browser/e2e.config.ts': 'docs/api-testing.mdx',
  'docs/examples/api-testing/tests/users-api.e2e.ts': 'docs/api-testing.mdx',
  'docs/examples/api-testing/tests/orders-api.e2e.ts': 'docs/api-testing.mdx',
  'docs/examples/skill/e2e.setup.config.ts': 'skills/e2e/references/setup.md',
  'docs/examples/skill/todos.e2e.ts': 'skills/e2e/references/writing-tests.md',
  'docs/examples/skill/project-settings.e2e.ts': 'skills/e2e/references/writing-tests.md',
  'docs/examples/skill/shop.e2e.ts': 'docs/coding-agents.mdx',
};

function read(path: string): string {
  return readFileSync(join(ROOT, path), 'utf8');
}

/** The bodies of every fenced code block on the page, with the fence's indentation removed. */
function codeBlocks(text: string): string[] {
  return [...text.matchAll(/^( *)```[^\n]*\n([\s\S]*?)^\1```$/gm)].map(([, indent, body]) =>
    body!
      .split('\n')
      .map((line) => (line.startsWith(indent!) ? line.slice(indent!.length) : line))
      .join('\n')
      .trimEnd(),
  );
}

function main(): number {
  const problems: string[] = [];
  // Every example file must be shown somewhere; the map is only trusted for
  // where, never for whether one exists at all.
  for (const file of unmappedExamples(Object.keys(EXAMPLES))) {
    problems.push(`${file}: no page shows this example; add it to EXAMPLES and show it on the appropriate page`);
  }
  const blocks = new Map<string, string[]>();
  for (const [example, page] of Object.entries(EXAMPLES)) {
    const pageBlocks = blocks.get(page) ?? codeBlocks(read(page));
    blocks.set(page, pageBlocks);
    if (!pageBlocks.includes(read(example).trimEnd())) problems.push(`${page}: no code block matches ${example}`);
  }
  if (problems.length > 0) {
    process.stderr.write(`${problems.join('\n')}\n`);
    return 1;
  }
  const pages = new Set(Object.values(EXAMPLES));
  process.stdout.write(
    `docs examples: ${Object.keys(EXAMPLES).length} files shown verbatim in ${[...pages].join(', ')}\n`,
  );
  return 0;
}

process.exitCode = main();
