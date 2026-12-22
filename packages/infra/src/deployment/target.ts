import { Effect, Redacted, Schema } from "effect";

export const stackName = "word-rally";
export const zoneName = "devryan.io";

export class Target extends Schema.Class<
  Target,
  { readonly brand: unique symbol }
>("@word-rally/infra/Target")({
  stage: Schema.Literal("production"),
  hostname: Schema.Literal(`wordrally.${zoneName}`),
  worker: Schema.Literal("wordrally-production"),
}) {
  get url() {
    return `https://${this.hostname}`;
  }
}

export class InvalidStage extends Schema.TaggedError<
  InvalidStage,
  { readonly brand: unique symbol }
>()("InvalidStage", { cause: Schema.Redacted(Schema.Unknown) }) {
  override readonly message = "Only the production cloud stage is supported.";
}

export const targetFor = Effect.fn("Deployment.targetFor")(function* targetFor(
  input: string
) {
  const stage = yield* Schema.decodeUnknownEffect(Target.fields.stage)(
    input
  ).pipe(
    Effect.mapError(
      (cause) => new InvalidStage({ cause: Redacted.make(cause) })
    )
  );

  return Target.make({
    stage,
    hostname: Target.fields.hostname.literal,
    worker: Target.fields.worker.literal,
  });
});
