import { Effect } from "effect";
import { Digest } from "effect/crypto";

export const hash = Effect.fnUntraced(function* hash(text: string) {
  const digest = yield* Digest.Digest;

  return yield* digest.digestHex(Digest.sha256, new TextEncoder().encode(text));
});
