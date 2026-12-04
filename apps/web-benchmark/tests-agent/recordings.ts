/**
 * The reason an agentic test added without a keyed run stays skipped. CI
 * replays committed recordings read-only and calls the model for a step with
 * none, so an unrecorded hard scenario would call the model live on every pull
 * request, and fail the gate whenever the pinned model fails it. To enable
 * one: remove its skip, run it with a keyed `test:agent` run until it passes,
 * and commit the recordings that run writes in the same pull request. Only
 * `agent.act` steps are recorded: a test of locator steps and judgments
 * (`agent.assert`) writes none, and its judgments call the model on every
 * run, as the other bug-book tests' judgments do.
 */
export const UNRECORDED =
  'not run with a model yet: remove this skip, pass it in a keyed test:agent run, and commit the recordings of its act steps, if it has any';

/**
 * The tag of a test whose `agent.act` cannot replay whole: it types a value
 * it read off the page, which records as a gap, or the check after it fails
 * on purpose, so nothing confirms a recording. `--strict-cache` fails such a
 * step, so CI runs the suite twice: strict without this tag, then these
 * tests alone with the model.
 */
export const LIVE = 'live';
