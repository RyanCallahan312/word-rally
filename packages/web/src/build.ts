import { BunRuntime, BunServices } from "@effect/platform-bun";
import { Effect, FileSystem, Schema } from "effect";

class BuildError extends Schema.TaggedError<
  BuildError,
  { readonly brand: unique symbol }
>()("BuildError", { message: Schema.String }) {}

const build = Effect.gen(function* build() {
  const fs = yield* FileSystem.FileSystem;
  yield* fs.makeDirectory("dist", { recursive: true });

  for (const path of [
    "src/index.html",
    "src/app.css",
    "src/assets/brand/favicon.svg",
    "src/assets/brand/word-rally.svg",
    "src/assets/scenes/speedway.svg",
    "node_modules/@fontsource/lilita-one/files/lilita-one-latin-400-normal.woff2",
    "node_modules/@fontsource-variable/nunito/files/nunito-latin-wght-normal.woff2",
  ]) {
    yield* fs.copyFile(path, `dist/${path.slice(path.lastIndexOf("/") + 1)}`);
  }

  const mit = yield* fs.readFileString("node_modules/effect/LICENSE");

  const notices = [
    "Effect",
    mit,
    "QR Code Generator for JavaScript",
    mit.replace("2023 Effectful Technologies Inc", "2009 Kazuhiko Arase"),
    "Lilita One",
    yield* fs.readFileString("node_modules/@fontsource/lilita-one/LICENSE"),
    "Nunito",
    yield* fs.readFileString(
      "node_modules/@fontsource-variable/nunito/LICENSE"
    ),
  ];

  yield* fs.writeFileString("dist/licenses.txt", notices.join("\n\n"));

  const result = yield* Effect.tryPromise({
    try: () =>
      Bun.build({
        entrypoints: ["src/app.ts"],
        target: "browser",
        minify: true,
        metafile: true,
        outdir: "dist",
        throw: false,
        plugins: [
          {
            name: "protocol-only",
            setup(builder) {
              builder.onResolve(
                { filter: /^@starter\/core(?:\/|$)/u },
                ({ path }) => {
                  if (path !== "@starter/core/protocol") {
                    throw new BuildError({ message: `Server import ${path}` });
                  }
                }
              );
            },
          },
        ],
      }),
    catch: (cause) => new BuildError({ message: String(cause) }),
  });

  const forbidden =
    /(?:^|\/)(?:infra\/src|core\/(?:src|dist)\/(?:game|puzzle|scoring))\//u;

  for (const path of Object.keys(result.metafile?.inputs ?? {})) {
    if (forbidden.test(path.replaceAll("\\", "/"))) {
      return yield* new BuildError({
        message: `Server module in browser graph: ${path}`,
      });
    }
  }

  if (!result.success || result.logs.length) {
    return yield* new BuildError({
      message: result.logs.map((log) => log.message).join("\n"),
    });
  }
});

BunRuntime.runMain(build.pipe(Effect.provide(BunServices.layer)));
