import type { JsonValue } from '@e2e-dev/core/lib/types';

export const POSTHOG_HOST = 'https://eu.i.posthog.com';

export const POSTHOG_PROJECT_KEY = 'phc_rT8hpREuSj5bRGPHP6KLKNuf4kfwhP4FEf6ahHHV2ZgH';

export interface PostHogEvent {
  readonly event: string;
  readonly uuid?: string;
  readonly timestamp: string;
  readonly properties: Readonly<Record<string, JsonValue>> & { readonly distinct_id: string };
}

export interface PostBatchOptions {
  readonly signal: AbortSignal;
  readonly fetch: typeof fetch;
  readonly endpoint?: string;
}

export async function postBatch(events: readonly PostHogEvent[], options: PostBatchOptions): Promise<boolean> {
  try {
    const response = await options.fetch(options.endpoint ?? `${POSTHOG_HOST}/batch/`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ api_key: POSTHOG_PROJECT_KEY, batch: events }),
      signal: options.signal,
    });
    return response.ok;
  } catch {
    return false;
  }
}
