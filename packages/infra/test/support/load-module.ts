import { Effect } from "effect";

// Why: Module initialization can fail before an oracle registers. Resolve it
// once outside the timed histories, then deliver the result inside the driver.
export const loadModule = async <A>(
  source: Promise<A>
): Promise<Effect.Effect<A, string>> => {
  try {
    return Effect.succeed(await source);
  } catch (error) {
    return Effect.fail(String(error));
  }
};
