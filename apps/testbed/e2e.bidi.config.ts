import type { E2EConfig } from 'e2e';
import { bidi } from '@e2e-dev/bidi';
import base from './e2e.config.ts';

/**
 * The part of the local suite the experimental WebDriver BiDi engine covers,
 * on Chromium (through the chromium-bidi mapper) or, with
 * `E2E_BIDI_BROWSER=firefox`, on Firefox:
 *
 *   pnpm --filter @e2e-dev/testbed test:bidi
 *   E2E_BIDI_BROWSER=firefox pnpm --filter @e2e-dev/testbed test:bidi
 *
 * The tests stay `@e2e-dev/web`'s: the `browser` fixture of `bidi()` is a
 * subset of `web()`'s with the same names, so the files run unchanged.
 */
const browser = process.env.E2E_BIDI_BROWSER === 'firefox' ? 'firefox' : 'chromium';

export default {
  projectId: base.projectId,
  credentials: base.credentials,
  tests: [
    'tests/auth.setup.e2e.ts',
    'tests/smoke.e2e.ts',
    'tests/todos.e2e.ts',
    'tests/forms.e2e.ts',
    'tests/board.e2e.ts',
    'tests/dashboard.e2e.ts',
    'tests/wizard.e2e.ts',
    'tests/step.e2e.ts',
    'tests/hooks.e2e.ts',
    'tests/controls.e2e.ts',
    'tests/selectors-text.e2e.ts',
    'tests/selectors-role.e2e.ts',
    'tests/selectors-get-by.e2e.ts',
    'tests/locator-list.e2e.ts',
    'tests/locator-is-visible.e2e.ts',
    'tests/locator-convenience.e2e.ts',
    'tests/check.e2e.ts',
    'tests/fill.e2e.ts',
    'tests/dialog.e2e.ts',
    'tests/wait-for-url.e2e.ts',
    'tests/select-option.e2e.ts',
    'tests/keyboard.e2e.ts',
    'tests/click.e2e.ts',
    'tests/locator-frame.e2e.ts',
    'tests/selectors-frame.e2e.ts',
    'tests/frame-hierarchy.e2e.ts',
    'tests/click-scroll.e2e.ts',
    'tests/scroll.e2e.ts',
    'tests/pointer.e2e.ts',
    'tests/elementhandle-scroll-into-view.e2e.ts',
    'tests/locator-misc-2.e2e.ts',
    'tests/locator-query.e2e.ts',
    'tests/wait-for-navigation.e2e.ts',
    'tests/parallel.e2e.ts',
    'tests/screenshot.e2e.ts',
  ],
  // The target keeps the name `web`: tests/screenshot.e2e.ts writes the stored screenshots it compares against under `-web-`.
  targets: base.targets.map((target) => ({ ...target, engine: bidi({ browser }) })),
} satisfies E2EConfig;
