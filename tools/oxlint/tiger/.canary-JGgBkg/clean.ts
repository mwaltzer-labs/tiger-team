import { Effect } from 'effect';

export const run = Effect.try({ try: () => 1, catch: (cause) => cause });
