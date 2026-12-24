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
import { HtmlServer } from "effect/ui/html";

import { Landing } from "#home/landing";
import { hasDepth, isAnime, numberedThemes } from "#theme/styles";

class BuildError extends Schema.TaggedError<
  BuildError,
  { readonly brand: unique symbol }
>()("BuildError", { message: Schema.String }) {}

const artwork = "artwork/experiments";
const animeLayers = ["bg", "fg1", "fg2"] as const;

const assets = [
  `${artwork}/themes.webp`,
  "node_modules/@fontsource/lilita-one/files/lilita-one-latin-400-normal.woff2",
  "node_modules/@fontsource-variable/nunito/files/nunito-latin-wght-normal.woff2",
];

const staticSvgs = [
  "src/assets/brand/favicon.svg",
  "src/assets/brand/word-rally.svg",
  "src/assets/scenes/speedway.svg",
];

const Artwork = Schema.String.check(
  Schema.isPattern(
    /^\/(?:art\/[a-z0-9-]+\.(?:svg|webp)|assets\/[a-z-]+\/[a-z-]+\.svg)$/u
  )
);

const webpLayer = /^\/art\/v(?<id>\d{2})-(?<layer>bg|fg1|fg2)\.webp$/u;
const isStaticImport = Schema.is(Schema.Literal("import-statement"));
const animeThemes = numberedThemes.filter(isAnime);

const minifySvg = (svg: string) =>
  svg
    .replaceAll(/<!--[\s\S]*?-->/gu, "")
    .replaceAll(/>\s+</gu, "><")
    .replaceAll(/\s{2,}/gu, " ")
    .trim();

// Why: Each theme loads independently without publishing the artwork trees,
// while large WebP layers ship as binary files and repeated SVGs dedupe via custom properties.
const stylesheets = Effect.gen(function* stylesheets() {
  const fs = yield* FileSystem.FileSystem;
  const paths = yield* Path.Path;
  const solid = yield* fs.readFileString(`${artwork}/solid.css`);

  // Safety: Only prune generated theme sheets and extracted layers. Release checks still reject unrelated files.
  const publishedCss = Schema.is(
    Schema.TemplateLiteral(["theme-", Schema.Literals(numberedThemes), ".css"])
  );

  const publishedWebp = Schema.is(
    Schema.TemplateLiteral([
      "theme-",
      Schema.Literals(animeThemes),
      "-",
      Schema.Literals(animeLayers),
      ".webp",
    ])
  );

  for (const file of yield* fs.readDirectory("dist")) {
    if (
      (/^theme-\d{2}\.css$/u.test(file) && !publishedCss(file)) ||
      (/^theme-\d{2}-(?:bg|fg1|fg2)\.webp$/u.test(file) && !publishedWebp(file))
    ) {
      yield* fs.remove(`dist/${file}`);
    }
  }

  const imports = yield* Effect.forEach(
    ["pit", "kinetic", "dream", "objects", "anime"],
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

  const staging = yield* fs.makeTempDirectoryScoped({
    prefix: "word-rally-css-",
  });

  const inlineSvgs = Effect.fn("Build.inlineSvgs")(function* inlineSvgs(
    source: string,
    svgFiles: ReadonlyMap<string, string>,
    svgRefs: ReadonlyMap<string, readonly string[]>
  ) {
    let css = source;
    const sharedVars: string[] = [];

    for (const [url, refs] of svgRefs) {
      const file = svgFiles.get(url);

      if (file === undefined || file === "") {
        continue;
      }

      const svg = minifySvg(yield* fs.readFileString(file));
      const encoded = Base64.encode(new TextEncoder().encode(svg));
      const dataUri = `url("data:image/svg+xml;base64,${encoded}")`;

      if (refs.length > 1) {
        const prop = `--art-${sharedVars.length}`;
        sharedVars.push(`${prop}:${dataUri}`);

        for (const ref of new Set(refs)) {
          css = css.replaceAll(ref, `var(${prop})`);
        }
      } else {
        for (const ref of new Set(refs)) {
          css = css.replaceAll(ref, dataUri);
        }
      }
    }

    return sharedVars.length ? `:root{${sharedVars.join(";")}}\n${css}` : css;
  });

  const entrypoints = yield* Effect.forEach(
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

      const svgFiles = new Map<string, string>();
      const svgRefs = new Map<string, string[]>();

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

        if (url.endsWith(".webp")) {
          const match = webpLayer.exec(url);
          const layerId = match?.groups?.["id"];
          const layer = match?.groups?.["layer"];

          if (
            layerId === undefined ||
            layerId === "" ||
            layer === undefined ||
            layer === ""
          ) {
            return yield* new BuildError({
              message: `Unexpected WebP URL in theme ${id}: ${ref}`,
            });
          }

          const out = `theme-${layerId}-${layer}.webp`;
          yield* fs.copyFile(file, paths.join("dist", out));
          css = css.replaceAll(ref, `url("/${out}")`);
          continue;
        }

        svgFiles.set(url, file);
        const list = svgRefs.get(url);

        if (list) {
          list.push(ref);
        } else {
          svgRefs.set(url, [ref]);
        }
      }

      css = yield* inlineSvgs(css, svgFiles, svgRefs);
      const target = paths.join(staging, `theme-${id}.css`);
      yield* fs.writeFileString(target, css);

      return target;
    }),
    { concurrency: 4 }
  );

  const cssResult = yield* Effect.tryPromise({
    try: (): PromiseLike<Bun.BuildOutput> =>
      Bun.build({
        entrypoints: ["src/app.css", ...entrypoints],
        naming: "[name].[ext]",
        external: ["/*"],
        minify: true,
        outdir: "dist",
        throw: false,
      }),
    catch: (cause) => new BuildError({ message: String(cause) }),
  });

  if (!cssResult.success || cssResult.logs.length) {
    return yield* new BuildError({
      message: pipe(
        cssResult.logs,
        Arr.map(Struct.get("message")),
        Arr.join("\n")
      ),
    });
  }

  return yield* Effect.void;
}).pipe(Effect.scoped);

const build = Effect.gen(function* build() {
  const fs = yield* FileSystem.FileSystem;
  const paths = yield* Path.Path;
  yield* fs.makeDirectory("dist", { recursive: true });

  // Safety: Prune stale hashed JS chunks from earlier builds before emitting new ones.
  for (const file of yield* fs.readDirectory("dist")) {
    if (/^chunk-[a-z0-9]{8}\.js$/u.test(file)) {
      yield* fs.remove(`dist/${file}`);
    }
  }

  yield* Effect.forEach(
    assets,
    (asset) => fs.copyFile(asset, paths.join("dist", paths.basename(asset))),
    { concurrency: 4, discard: true }
  );
  yield* Effect.forEach(
    staticSvgs,
    (asset) =>
      fs.readFileString(asset).pipe(
        Effect.map(minifySvg),
        Effect.flatMap((svg) =>
          fs.writeFileString(paths.join("dist", paths.basename(asset)), svg)
        )
      ),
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
    try: (): PromiseLike<Bun.BuildOutput> =>
      Bun.build({
        entrypoints: ["src/app.ts", "src/theme/sculpture.ts"],
        naming: {
          entry: "[name].[ext]",
          chunk: "chunk-[hash].[ext]",
        },
        format: "esm",
        target: "browser",
        minify: true,
        splitting: true,
        metafile: true,
        outdir: "dist",
        throw: false,
        plugins: [
          {
            name: "protocol-only",
            setup(builder) {
              builder.onResolve(
                { filter: /^@word-rally\/core(?:\/|$)/u },
                ({ path }) => {
                  if (path !== "@word-rally/core/protocol") {
                    throw new BuildError({ message: `Server import ${path}` });
                  }
                }
              );
              // Why: Keep the optional Three.js bundle at its prefetched /sculpture.js URL.
              builder.onResolve({ filter: /^#theme\/sculpture$/u }, () => ({
                path: "/sculpture.js",
                external: true,
              }));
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

  // Why: Preload app.js's static shared chunks so the browser fetches them on the first round trip.
  const entryMeta = result.metafile?.outputs["./app.js"];

  const preloads = pipe(
    entryMeta?.imports ?? [],
    Arr.filter(
      (item) =>
        isStaticImport(item.kind) &&
        /^\.\/chunk-[a-z0-9]{8}\.js$/u.test(item.path)
    ),
    Arr.map((item) => item.path.slice(2)),
    Arr.dedupe,
    (items) => items.toSorted(),
    Arr.map((chunk) => `    <link rel="modulepreload" href="/${chunk}" />`),
    Arr.join("\n")
  );

  const rendered = yield* HtmlServer.renderToHtml(
    Landing,
    { code: "" },
    { static: true }
  );

  // Why: app.ts progressively enhances the prerendered Home DOM directly, so hydration markers aren't needed.
  const bodyHtml = rendered.html.replaceAll(/<!--[[\]][^>]*-->/gu, "");
  const html = yield* fs.readFileString("src/index.html");
  const scriptTag = '    <script type="module" src="/app.js"></script>';

  if (!html.includes(scriptTag) || !html.includes("<body></body>")) {
    return yield* new BuildError({
      message: "Missing app.js script tag or empty body in src/index.html",
    });
  }

  const headInject = [preloads, scriptTag].filter(Boolean).join("\n");

  return yield* fs.writeFileString(
    "dist/index.html",
    html
      .replace(scriptTag, () => headInject)
      .replace("<body></body>", () => `<body>${bodyHtml}</body>`)
  );
});

BunRuntime.runMain(build.pipe(Effect.provide(BunServices.layer)));
