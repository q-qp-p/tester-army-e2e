import { enableVideoReview } from '../expect/video-opt-in.ts';
import type { VideoExpectation, VideoWindow } from '../types/video-review.ts';

export type { VideoAssertionOptions, VideoExpectation, VideoWindow } from '../types/video-review.ts';

type NotAny<T> = 0 extends 1 & T ? never : T;

declare module '../types/expect.ts' {
  interface ExpectCall {
    <V extends VideoWindow>(actual: NotAny<V>, message?: string): VideoExpectation<V>;
  }
  interface SoftExpectCall {
    <V extends VideoWindow>(actual: NotAny<V>, message?: string): VideoExpectation<V, SoftValueExpectation<V>, undefined>;
  }
}

enableVideoReview();
