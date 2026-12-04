/** Text-mode model replies: one JSON value, optionally inside a code fence, read in linear time. */

import { describe, expect, it } from 'vitest';
import { parseValidated } from '@e2e-dev/core/lib/agent/model/adapter';

const ANY = { validate: (value: unknown) => ({ ok: true as const, value }) };

describe('parseValidated', () => {
  it('reads a bare value, a fenced one, and one fenced as json', () => {
    expect(parseValidated(ANY, ' {"total": 3} ')).toEqual({ total: 3 });
    expect(parseValidated(ANY, '```\n{"total": 3}\n```')).toEqual({ total: 3 });
    expect(parseValidated(ANY, '```json\n{"total": 3}\n```')).toEqual({ total: 3 });
  });

  it('refuses an unclosed fence before a long whitespace run without backtracking over it', () => {
    const started = performance.now();
    expect(() => parseValidated(ANY, `\`\`\`${' '.repeat(300_000)}x`)).toThrow(
      expect.objectContaining({ code: 'MODEL_OUTPUT_INVALID' }),
    );
    expect(performance.now() - started).toBeLessThan(1_000);
  });
});
