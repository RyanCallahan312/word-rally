import { Effect, Redacted, Schema } from "effect";
import { Digest } from "effect/crypto";

export const stackName = "word-rally";
export const zoneName = "devryan.io";

const suffix = /--[0-9a-f]{12}$/u;
const separators = /[^a-z0-9]+/gu;
const trailing = /-+$/u;
const leading = /^-+/u;

// Why: An empty stem starts the label with a hyphen; "xn" and the digest form xn--.
const unsafeStem = /^(?:xn)?$/u;

export const PermanentStage = Schema.Literals(["production", "staging"]);

const isProduction = Schema.is(PermanentStage.pick(["production"]));
const isStaging = Schema.is(PermanentStage.pick(["staging"]));

/**
 * The hostname suffix and Worker prefix each use 18 of 63 characters.
 * URL parsers treat a hostname label starting with xn-- as Punycode.
 */
const PreviewStage = Schema.String.check(
  Schema.isPattern(/^preview-(?!xn--)[a-z0-9](?:[a-z0-9-]{0,43}[a-z0-9])?$/u)
).pipe(Schema.brand("PreviewStage"));

const isPreviewStage = Schema.is(PreviewStage);
const StageName = Schema.Union([PermanentStage, PreviewStage]);

export class Target extends Schema.Class<
  Target,
  { readonly brand: unique symbol }
>("@word-rally/infra/Target")({
  stage: StageName,
  hostname: Schema.NonEmptyString,
  worker: Schema.NonEmptyString,
  cluster: Schema.NonEmptyString,
}) {
  get isProduction() {
    return isProduction(this.stage);
  }

  get url() {
    return `https://${this.hostname}`;
  }
}

export class InvalidStage extends Schema.TaggedError<
  InvalidStage,
  { readonly brand: unique symbol }
>()("InvalidStage", { cause: Schema.Redacted(Schema.Unknown) }) {
  override readonly message =
    "Use production, staging, or a preview stage from bun run plan:preview.";
}

// Compat: Preview stage and cluster identities depend on these exact digests.
const sha256 = (value: string) =>
  Digest.Digest.use((digest) =>
    digest.digestHex(Digest.sha256, new TextEncoder().encode(value))
  );

export const previewStage = Effect.fn("Deployment.previewStage")(
  function* previewStage(branch: string) {
    const stage = `preview-${branch}`;

    // Why: A literal branch can look like the generated slug for another branch.
    if (isPreviewStage(stage) && !suffix.test(branch)) {
      return stage;
    }

    const prefix = branch
      .toLowerCase()
      .replaceAll(separators, "-")
      .replace(leading, "")
      .slice(0, 31)
      .replace(trailing, "");

    const stem = unsafeStem.test(prefix) ? "branch" : prefix;
    const hash = yield* sha256(branch);

    return PreviewStage.make(`preview-${stem}--${hash.slice(0, 12)}`);
  }
);

export const targetFor = Effect.fn("Deployment.targetFor")(function* targetFor(
  input: string
) {
  const stage = yield* Schema.decodeEffect(StageName)(input).pipe(
    Effect.mapError(
      (cause) => new InvalidStage({ cause: Redacted.make(cause) })
    )
  );

  const target = (label: string, cluster: string) =>
    Target.make({
      stage,
      hostname: `${label}.${zoneName}`,
      worker: `wordrally-${stage}`,
      cluster,
    });

  if (isProduction(stage)) {
    return target("wordrally", "word-rally");
  }

  if (isStaging(stage)) {
    return target("staging-wordrally", "word-rally-staging");
  }

  const hash = yield* sha256(stage);

  return target(
    `${stage.slice("preview-".length)}-preview-wordrally`,
    `word-rally-pr-${hash.slice(0, 16)}`
  );
});
