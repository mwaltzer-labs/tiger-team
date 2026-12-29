import { Effect } from 'effect';

// prose comment
export const run = Effect.try(() => 1);

export const badAny = (x: any) => x!;
