/** Compile-time assertions for the handle `electron()` returns. */
import { electron } from '../../src/index.ts';

// A literal platform keeps a config-typed `test` narrowing on `platform`: a
// `string` one would widen every target's `platform` to `string`.
void (electron().platform satisfies 'electron' | undefined);
void (electron().isolation satisfies 'attempt' | undefined);
