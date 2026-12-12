import { Effect, Redacted } from "effect";
import { Digest } from "effect/crypto";

export const hash = Effect.fnUntraced(function* hash(text: string) {
  const digest = yield* Digest.Digest;

  return yield* digest.digestHex(Digest.sha256, new TextEncoder().encode(text));
});

// Safety: Domain separate the broker proof from Alchemy's per-cluster credential.
export const proof = (token: Redacted.Redacted<string>) =>
  hash(`word-rally/admission/v1/${Redacted.value(token)}`);
