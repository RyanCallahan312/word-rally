import { BunRuntime, BunServices } from "@effect/platform-bun";
import {
  Array as Arr,
  Effect,
  FileSystem,
  Option,
  Path,
  Record,
  Schema,
  Struct,
  pipe,
} from "effect";
import { Base64 } from "effect/encoding";

import { hasDepth, numberedThemes } from "./theme/styles.ts";

class BuildError extends Schema.TaggedError<
  BuildError,
  { readonly brand: unique symbol }
>()("BuildError", { message: Schema.String }) {}

const artwork = "artwork/experiments";

const assets = [
  `${artwork}/themes.webp`,
  "src/index.html",
  "src/app.css",
  "src/assets/brand/favicon.svg",
  "src/assets/brand/word-rally.svg",
  "src/assets/scenes/speedway.svg",
  "node_modules/@fontsource/lilita-one/files/lilita-one-latin-400-normal.woff2",
  "node_modules/@fontsource-variable/nunito/files/nunito-latin-wght-normal.woff2",
];

const Artwork = Schema.String.check(
  Schema.isPattern(
    /^\/(?:art\/[a-z0-9-]+\.(?:svg|webp)|assets\/[a-z-]+\/[a-z-]+\.svg)$/u
  )
);

// Why: Each theme loads independently without publishing the artwork trees.
const stylesheets = Effect.gen(function* stylesheets() {
  const fs = yield* FileSystem.FileSystem;
  const solid = yield* fs.readFileString(`${artwork}/solid.css`);

  // Safety: Only prune generated theme sheets. Release checks still reject unrelated files.
  const published = Schema.is(
    Schema.TemplateLiteral(["theme-", Schema.Literals(numberedThemes), ".css"])
  );

  for (const file of yield* fs.readDirectory("dist")) {
    if (/^theme-\d{2}\.css$/u.test(file) && !published(file)) {
      yield* fs.remove(`dist/${file}`);
    }
  }

  const imports = yield* Effect.forEach(
    ["pit", "kinetic", "dream", "objects", "museum", "anime"],
    (name) =>
      fs
        .readFileString(`${artwork}/${name}.css`)
        .pipe(
          Effect.map(
            (sheet) => [`@import url("/art/${name}.css");`, sheet] as const
          )
        ),
    { concurrency: 4 }
  );

  yield* Effect.forEach(
    numberedThemes,
    Effect.fn("Build.stylesheet")(function* stylesheet(
      id: (typeof numberedThemes)[number]
    ) {
      let css = yield* fs.readFileString(`${artwork}/${id}.css`);

      for (const [statement, sheet] of imports) {
        css = css.replace(statement, () => sheet);
      }

      if (css.includes("@import")) {
        return yield* new BuildError({
          message: `Unresolved import in theme ${id}`,
        });
      }

      if (hasDepth(id)) {
        css = `${solid}\n${css}`;
      }

      for (const [ref, value] of css.matchAll(/url\((?<value>[^)]*)\)/giu)) {
        const url = value?.trim().replaceAll(/^["']|["']$/gu, "");

        if (url === "/word-rally.svg") {
          continue;
        }

        if (!Schema.is(Artwork)(url)) {
          return yield* new BuildError({
            message: `Invalid URL in theme ${id}: ${ref}`,
          });
        }

        const file = url.startsWith("/art/")
          ? url.replace("/art/", `${artwork}/`)
          : `src${url}`;

        const image = Base64.encode(yield* fs.readFile(file));
        const media = url.endsWith(".webp") ? "image/webp" : "image/svg+xml";
        css = css.replaceAll(ref, `url("data:${media};base64,${image}")`);
      }

      yield* fs.writeFileString(`dist/theme-${id}.css`, css);
    }),
    { concurrency: 4, discard: true }
  );
});

const build = Effect.gen(function* build() {
  const fs = yield* FileSystem.FileSystem;
  const paths = yield* Path.Path;
  yield* fs.makeDirectory("dist", { recursive: true });
  yield* Effect.forEach(
    assets,
    (asset) => fs.copyFile(asset, paths.join("dist", paths.basename(asset))),
    { concurrency: 4, discard: true }
  );
  yield* stylesheets;

  const mit = yield* fs.readFileString("node_modules/effect/LICENSE");

  const notices = [
    "Effect",
    mit,
    "Effect Machine",
    yield* fs.readFileString("node_modules/@typeonce/effect-machine/LICENSE"),
    "Three.js",
    yield* fs.readFileString("node_modules/three/LICENSE"),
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
        entrypoints: ["src/app.ts", "src/theme/sculpture.ts"],
        naming: "[name].[ext]",
        format: "esm",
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

  const leak = Arr.findFirst(
    Record.keys(result.metafile?.inputs ?? {}),
    (path) => forbidden.test(path.replaceAll("\\", "/"))
  );

  if (Option.isSome(leak)) {
    return yield* new BuildError({
      message: `Server module in browser graph: ${leak.value}`,
    });
  }

  if (!result.success || result.logs.length) {
    return yield* new BuildError({
      message: pipe(
        result.logs,
        Arr.map(Struct.get("message")),
        Arr.join("\n")
      ),
    });
  }
});

BunRuntime.runMain(build.pipe(Effect.provide(BunServices.layer)));
