import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import paths from "node:path";
import { parseArgs } from "node:util";

import { catalog } from "@word-rally/core/catalog";
import {
  Code,
  Connection,
  Snapshot,
  Theme,
  messageJson,
} from "@word-rally/core/protocol";
import type { ThemeData } from "@word-rally/core/protocol";
import { points, target } from "@word-rally/core/scoring";
import { Deferred, Effect, MutableList, Predicate, Schema } from "effect";
import type { Browser, Page, WebSocketRoute } from "playwright-core";
import { PNG } from "pngjs";

import { hasDepth, hasStory, hasSculpture } from "../src/theme/styles.ts";
import { browser, click, diagnostics, playwright, waitFor } from "./browser.ts";

const State = Schema.Literals([
  "lobby",
  "countdown",
  "play",
  "hit",
  "results4",
  "results8",
  "playMax",
  "resultsMax8",
]);

const Viewport = Schema.Struct({
  width: Schema.Int.check(Schema.isGreaterThan(0)),
  height: Schema.Int.check(Schema.isGreaterThan(0)),
});

const { values } = parseArgs({
  options: {
    themes: { type: "string", default: "all" },
    states: {
      type: "string",
      default: "lobby,countdown,play,results4,playMax,resultsMax8",
    },
    viewports: { type: "string", default: "1280x720,360x640" },
    workers: { type: "string", default: "6" },
    strict: { type: "boolean" },
    screenshots: { type: "boolean" },
    out: { type: "string", default: ".cache/theme-qa" },
    json: { type: "string" },
  },
});

const workers = Schema.decodeSync(Schema.Int.check(Schema.isGreaterThan(0)))(
  Number(values.workers)
);

const states = new Set(
  values.states.split(",").map((s) => Schema.decodeUnknownSync(State)(s))
);

const viewports = values.viewports.split(",").map((size) => {
  assert.match(size, /^\d+x\d+$/u);
  const [width, height] = size.split("x").map(Number);

  return Schema.decodeUnknownSync(Viewport)({ width, height });
});

const diff = (ref: string) =>
  execFileSync("git", ["diff", "--name-only", ref, "--", "src", "artwork"], {
    cwd: paths.join(import.meta.dir, ".."),
    encoding: "utf-8",
  }).split(/\r?\n/u);

const changed = () => {
  const selected = new Set<ThemeData>();

  for (const path of [...diff("HEAD"), ...diff("origin/main")]) {
    if (!/\.(?:css|ts)$/u.test(path)) {
      continue;
    }

    const id = /(?:\/experiments\/|\/shader)(?<id>\d+)\.(?:css|ts)$/u.exec(path)
      ?.groups?.["id"];

    if (!Schema.is(Theme)(id)) {
      return Theme.literals;
    }

    selected.add(id);
  }

  return [...selected];
};

const themes = () => {
  switch (values.themes) {
    case "all": {
      return Theme.literals;
    }

    case "changed": {
      return changed();
    }

    default: {
      return [
        ...new Set(
          values.themes
            .split(",")
            .map((id) => Schema.decodeUnknownSync(Theme)(id))
        ),
      ];
    }
  }
};

const dist = paths.join(import.meta.dir, "../dist");

const assets = new Map(
  [...new Bun.Glob("*").scanSync({ cwd: dist })].map((name) => [
    name,
    Bun.file(paths.join(dist, name)),
  ])
);

assert.ok(assets.has("index.html"), "Run bun run --cwd apps/web build first");

const serve = () =>
  Bun.serve({
    hostname: "127.0.0.1",
    port: 0,
    fetch(request) {
      const asset = assets.get(
        new URL(request.url).pathname.slice(1) || "index.html"
      );

      return asset ? new Response(asset) : new Response(null, { status: 404 });
    },
  });

const server = Effect.acquireRelease(Effect.sync(serve), (s) =>
  playwright(async () => {
    await s.stop(true);
  }).pipe(Effect.orDie)
);

const connect = Effect.fn("ThemeQA.connect")(function* connect(
  page: Page,
  origin: string,
  phone: boolean
) {
  const grant = Connection.make({
    code: Code.make("ABCD"),
    player: phone ? "Ada" : null,
    credential: "demo",
    ticket: "sample",
    url: "/api/rooms/ABCD/socket",
    protocols: ["game"],
  });

  const admitted = yield* Deferred.make<WebSocketRoute>();
  yield* playwright(
    async () =>
      await page.route(
        phone ? "**/api/rooms/ABCD/admissions" : "**/api/rooms",
        async (route) => {
          await route.fulfill({ json: grant });
        }
      )
  );
  yield* playwright(async () => {
    await page.routeWebSocket("**/ABCD/socket", (socket) => {
      socket.onMessage(() =>
        Deferred.doneUnsafe(admitted, Effect.succeed(socket))
      );
    });
  });
  yield* playwright(async () => {
    await page.clock.setFixedTime(0);
  });
  yield* playwright(
    async () => await page.goto(phone ? `${origin}/?room=ABCD` : origin)
  );

  if (phone) {
    yield* playwright(async () => {
      await page.getByLabel("Nickname").fill("Ada");
    });
  }

  yield* click(page, phone ? "Join game" : "Host a game");

  const socket = yield* Deferred.await(admitted).pipe(
    Effect.timeout("10 seconds")
  );

  yield* waitFor(page.getByText("Connecting…", { exact: true }));

  return socket;
});

// One admission per theme/viewport; rising revisions drive the real room update path.
const frames = [
  { state: "lobby", size: 0, count: 0 },
  ...[3, 2, 1].map((count) => ({
    state: "countdown" as const,
    size: 0,
    count,
  })),
  ...[6, 9].flatMap((size) =>
    (["play", "hit", "results4", "results8"] as const).map((state) => ({
      state,
      size,
      count: 0,
    }))
  ),
  { state: "playMax", size: 9, count: 0 },
  { state: "resultsMax8", size: 9, count: 0 },
] as const;

type Frame = (typeof frames)[number];

// Exercise the largest catalog footprint with two nine-letter stress words
// and three missed answers, including the reveal on the results board.
const maxBoard = (done: boolean) => {
  const rack = catalog.find(
    (p) => p.tiles.map((t) => t.face).join("") === "SOFTWAREQ"
  );

  assert.ok(rack?.extras);
  const answers = [...rack.answers, "SOFTWAREQ"];
  const bonuses = ["HOSPITALS", ...rack.extras.slice(-273)];
  assert.equal(answers.length, 15);
  assert.equal(bonuses.length, 274);

  const players = [
    "Amelia",
    "Benjamin",
    "Camila",
    "Dominic",
    "Eleanor",
    "Felix",
    "Gabriel",
    "Harper",
  ].map((name) => ({ name, online: true, points: 0, finds: 0 }));

  const slots = [...answers, ...bonuses].map((word, i) => {
    const player = [2, 5, 11].includes(i)
      ? undefined
      : players[i % players.length];

    if (player) {
      player.points += points(word);
      player.finds += 1;
    }

    const shown = done || player !== undefined;

    return {
      word: shown ? word : null,
      length: word.length,
      finder: player?.name ?? null,
      points: shown ? points(word) : 0,
    };
  });

  const score = players.reduce((n, p) => n + p.points, 0);

  return {
    players,
    slots,
    score,
    total: score,
    target: target(answers, rack.percent),
    decoys: 1,
    tiles: rack.tiles.map(({ face, decoy }, id) => ({
      face,
      id,
      value: points(face),
      decoy: done && decoy,
    })),
  };
};

const project = (
  theme: ThemeData,
  { state, size, count }: Frame,
  revision: number
) => {
  const done = state.startsWith("results");
  const scored = state === "hit" || done;
  const level = size === 9 ? 4 : 1;

  const words =
    size === 9
      ? "CUT CUP PIE PET TIE PIT TIP CURE RICE TRIP PRICE PICTURE"
      : "CAT CAR ART RAT CART STAR";

  const waiting = count ? "Countdown" : "Lobby";
  const active = size ? "Playing" : waiting;

  const common = {
    version: 1,
    revision,
    theme,
    now: 0,
    campaign: "demo",
    round: `demo.${level}`,
    level: state === "lobby" ? 0 : level,
    phase: done ? "Results" : active,
    start: count * 1000,
    end: 90_000,
  } as const;

  if (state.includes("Max")) {
    return Snapshot.make({ ...common, ...maxBoard(done) });
  }

  return Snapshot.make({
    ...common,
    decoys: size === 9 ? 2 : 0,
    target: size ? 5 : 0,
    score: scored ? 5 : 0,
    total: scored ? 5 : 0,
    players: ["Ada", "Ben", "Cam", "Dan", "Eve", "Finn", "Gus", "Hana"]
      .slice(0, state === "results8" ? 8 : 4)
      .map((name, i) => ({
        name,
        online: true,
        points: scored && i === 0 ? 5 : 0,
        finds: scored && i === 0 ? 1 : 0,
      })),
    tiles: (size === 9 ? "PICTUREXZ" : "CARTES")
      .split("")
      .slice(0, size)
      .map((face, id) => ({ face, id, value: 1, decoy: scored && id >= 7 })),
    slots: size
      ? words.split(" ").map((word, i) => ({
          word: done || (scored && i === 0) ? word : null,
          length: word.length,
          finder: scored && i === 0 ? "Ada" : null,
          points: scored && i === 0 ? 5 : 0,
        }))
      : [],
  });
};

// Poll on animation frames: WebGL's drawing buffer can be discarded after compositing.
const liveCanvas = () => {
  const canvas = document.querySelector<HTMLCanvasElement>(
    "[data-gl] canvas:not([hidden]),[data-shader] canvas"
  );

  if (
    !canvas ||
    !canvas.getContext("webgl2") ||
    !canvas.clientWidth ||
    !canvas.clientHeight
  ) {
    return false;
  }

  const sample = document.createElement("canvas");
  sample.width = 96;
  sample.height = 64;
  const ctx = sample.getContext("2d");

  if (!ctx) {
    return false;
  }

  ctx.drawImage(canvas, 0, 0, 96, 64);

  return (
    new Set(new Uint32Array(ctx.getImageData(0, 0, 96, 64).data.buffer)).size >
    1
  );
};

const inspect = ({ state, size, count }: Frame) => {
  const doc = document;

  const all = (selector: string) => [
    ...doc.querySelectorAll<HTMLElement>(selector),
  ];

  const box = (node: Element) => {
    const { x, y, width, height } = node.getBoundingClientRect();
    const { scrollX = 0, scrollY = 0 } = doc.defaultView ?? {};

    return { x: x + scrollX, y: y + scrollY, width, height };
  };

  const one = (selector: string) => {
    const node = doc.querySelector(selector);

    if (!node) {
      throw new Error(`Missing ${selector}`);
    }

    return node;
  };

  const text = (node: Element) => {
    const style = getComputedStyle(node);

    return { ...box(node), color: style.color };
  };

  const controls = all(
    ".room :is(button:enabled,a[href],input:enabled)"
  ).filter((node) => node.getClientRects().length);

  const blocked = controls
    .filter((node) => {
      const { x, y, width, height } = box(node);
      const cx = x + width / 2;
      const cy = y + height / 2;

      const initial = scrollY;

      if (cy >= innerHeight || cy < 0) {
        node.scrollIntoView({ block: "center", behavior: "instant" });
      }

      const covered = !node.contains(doc.elementFromPoint(cx, cy - scrollY));

      if (scrollY !== initial) {
        scrollTo({ top: initial, behavior: "instant" });
      }

      return covered;
    })
    .map((node) => node.textContent);

  const root = document.documentElement;

  const phone = Boolean(doc.querySelector(".room.small"));

  const avatars = all(":is(.lobby,.ready) .member .avatar").map((node) => {
    const row = box(node.closest(".member") ?? node);
    const rect = box(node);

    return {
      ...text(node),
      letter: node.textContent,
      diameter: Math.min(node.offsetWidth, node.offsetHeight),
      illustration: getComputedStyle(node).backgroundImage.startsWith("url(")
        ? getComputedStyle(node).backgroundPosition
        : undefined,
      paddingTop: rect.y - row.y,
      paddingBottom: row.y + row.height - rect.y - rect.height,
    };
  });

  const qr = () => {
    const card = box(one(".invitation"));
    const image = box(one(".invitation img"));

    return image.x + image.width / 2 - card.x - card.width / 2;
  };

  const countdown = () => {
    const digit = one(".countdown strong");
    const style = getComputedStyle(digit);
    const rect = box(digit);

    const overlaps = all(".countdown,.countdown strong,.countdown h2").flatMap(
      (node) =>
        ["::before", "::after"].filter((pseudo) => {
          const p = getComputedStyle(node, pseudo);

          if (
            p.content === "none" ||
            p.display === "none" ||
            p.position !== "absolute"
          ) {
            return false;
          }

          const parent = box(node);
          const x = parent.x + Number(p.left.replace("px", ""));
          const y = parent.y + Number(p.top.replace("px", ""));

          return (
            x < rect.x + rect.width &&
            x + Number(p.width.replace("px", "")) > rect.x &&
            y < rect.y + rect.height &&
            y + Number(p.height.replace("px", "")) > rect.y
          );
        })
    );

    return {
      count,
      font: style.fontFamily,
      stroke: Number(style.webkitTextStrokeWidth.replace("px", "")),
      paintOrder: style.paintOrder,
      overlaps,
    };
  };

  const results = () => {
    const node = one(".results .primary");
    const rect = box(node);
    const panel = box(one(".results"));
    const shadow = getComputedStyle(node).boxShadow;

    const depth = Math.max(
      0,
      ...shadow
        .replaceAll(/rgba?\([^)]+\)/gu, "")
        .split(",")
        .map((layer) => {
          const [, y = 0, blur = 0, spread = 0] = (
            layer.match(/-?[\d.]+px/gu) ?? []
          ).map(Number.parseFloat);

          return y + blur + spread;
        })
    );

    return {
      ...rect,
      shadow,
      clearance: panel.y + panel.height - rect.y - rect.height - depth,
    };
  };

  const grid = () => {
    const slots = one(".slots");
    const board = one(".board");
    const cards = all(".slots .slot");
    const words = all(".slot b");
    const clue = one(".clue");
    const bonus = doc.querySelector(".clue .bonus");

    // Story layouts place the board's children directly on the room grid.
    const panel =
      getComputedStyle(board).display === "contents" ? one(".room") : board;

    const bounds = [
      slots.getBoundingClientRect(),
      panel.getBoundingClientRect(),
      new DOMRect(0, 0, innerWidth, innerHeight),
    ];

    const protrusion = (node: Element, parents = bounds) => {
      const r = node.getBoundingClientRect();

      return Math.max(
        0,
        ...parents.flatMap((p) => [
          p.left - r.left,
          p.top - r.top,
          r.right - p.right,
          r.bottom - p.bottom,
        ])
      );
    };

    return {
      words: words.map((word) => word.textContent),
      count: cards.length,
      scrollX: slots.scrollWidth - slots.clientWidth,
      scrollY: slots.scrollHeight - slots.clientHeight,
      clipped: Math.max(...cards.map((card) => protrusion(card))),
      textOverflow: Math.max(
        ...words.flatMap((word) => [
          word.scrollWidth - word.clientWidth,
          protrusion(word, [
            (word.closest(".slot") ?? slots).getBoundingClientRect(),
          ]),
        ])
      ),
      minFont: Math.min(
        ...words.map((word) =>
          Number(getComputedStyle(word).fontSize.replace("px", ""))
        )
      ),
      clue: clue.textContent,
      bonus: bonus?.textContent,
      summaryOverflow: clue.scrollWidth - clue.clientWidth,
      singleLine: Boolean(
        bonus &&
        bonus.clientWidth &&
        bonus.clientHeight &&
        getComputedStyle(bonus).whiteSpace === "nowrap" &&
        bonus.scrollHeight <= bonus.clientHeight + 1
      ),
      captionOverflow: Math.max(
        ...all(".slot small").map(
          (caption) => caption.scrollWidth - caption.clientWidth
        )
      ),
      solved: getComputedStyle(board).getPropertyValue("--solved"),
      total: getComputedStyle(board).getPropertyValue("--total"),
    };
  };

  const art = document.querySelector(".story-art");

  const captions = all(
    ".story-art,.story-art *, .room,.board,.countdown"
  ).flatMap((node) =>
    ["::before", "::after"].flatMap((p) => {
      const value = getComputedStyle(node, p).content;

      return /^".*[a-z]{2}/iu.test(value) ? [value] : [];
    })
  );

  const geometryKeys = ["stats", "rack", "tile", phone ? "compose" : "slots"];

  if (art) {
    geometryKeys.push("story-art");
  }

  const phoneDecoy = () => {
    if (!phone) {
      return null;
    }

    const decoyNode = doc.querySelector(".phone .tile.decoy");

    if (!decoyNode) {
      return null;
    }

    const paint = (node: Element | null) => {
      if (!node || !doc.defaultView) {
        return null;
      }

      const style = doc.defaultView.getComputedStyle(node);
      const before = doc.defaultView.getComputedStyle(node, "::before");

      return JSON.stringify([
        style.backgroundColor,
        style.backgroundImage,
        style.color,
        style.getPropertyValue("--glass").trim(),
        style.getPropertyValue("--cover").trim(),
        before.content === "none" ? "" : before.backgroundColor,
        before.content === "none" ? "" : before.backgroundImage,
      ]);
    };

    const gl = Object.hasOwn(root.dataset, "gl");
    const normalNode = doc.querySelector(".phone .tile:enabled");
    const pickedNode = doc.querySelector(".phone .tile:disabled:not(.decoy)");
    const decoyPaint = paint(decoyNode);

    return {
      ...text(decoyNode),
      gl,
      opacity: Number(getComputedStyle(decoyNode).opacity),
      distinctFromNormal: gl || decoyPaint !== paint(normalNode),
      distinctFromPicked: gl || decoyPaint !== paint(pickedNode),
    };
  };

  return {
    horizontalPx: Math.max(0, root.scrollWidth - root.clientWidth),
    verticalPx: Math.max(0, root.scrollHeight - root.clientHeight),
    blocked,
    avatars,
    decoy: phoneDecoy(),
    grid: state.includes("Max") ? grid() : null,
    qrDx: state === "lobby" && !phone ? qr() : null,
    headers: all(".room header button").map(text),
    countdown: count ? countdown() : null,
    results: !phone && state.startsWith("results") ? results() : null,
    geometry:
      size && !(phone && state.startsWith("results"))
        ? Object.fromEntries(
            geometryKeys.map((key) => [key, box(one(`.${key}`))])
          )
        : null,

    hit: Object.hasOwn(root.dataset, "hit"),
    captions: [
      ...captions,
      ...all(".caption,.narration,.story-caption").map(
        (node) => node.textContent
      ),
    ],
  };
};

type Metrics = ReturnType<typeof inspect>;

type Rect = Metrics["headers"][number];

const linear = (v: number) =>
  v <= 10 ? v / 3294.6 : ((v / 255 + 0.055) / 1.055) ** 2.4;

const luminance = ([r = 0, g = 0, b = 0]: number[]) =>
  linear(r) * 0.2126 + linear(g) * 0.7152 + linear(b) * 0.0722;

const optical = (image: PNG, rect: Rect | Metrics["avatars"][number]) => {
  const { x, y, width, height, color } = rect;
  const avatar = "diameter" in rect;
  const fg = (color.match(/\d+/gu) ?? []).map(Number);

  const pixel = (i: number, j: number) => {
    const offset = 4 * (Math.floor(y + j) * image.width + Math.floor(x + i));

    return [...image.data.subarray(offset, offset + 3)];
  };

  // Sample the interior: a rotated border can enter the bounding box,
  // and a narrow button can have text at a single background sample point.
  const samples: number[] = [];
  let left = width;
  let right = 0;
  let top = height;
  let bottom = 0;

  for (let j = 0; j < height; j += 1) {
    for (let i = 0; i < width; i += 1) {
      if (
        Math.hypot(i - width / 2, j - height / 2) >
        (avatar ? rect.diameter : Math.min(width, height)) * 0.39
      ) {
        continue;
      }

      const rgb = pixel(i, j);

      if (rgb.length !== 3) {
        continue;
      }

      samples.push(luminance(rgb));

      if (rgb.every((v, k) => Math.abs(v - (fg[k] ?? 0)) < 65)) {
        left = Math.min(left, i);
        right = Math.max(right, i);
        top = Math.min(top, j);
        bottom = Math.max(bottom, j);
      }
    }
  }

  const sorted = samples.toSorted((x1, x2) => x1 - x2);

  // Vans and racers replace the initial with a centered illustration.
  // Measure the rendered art's light and dark regions instead of transparent ink.
  if (
    avatar &&
    rect.illustration !== undefined &&
    rect.illustration.length > 0 &&
    fg[3] === 0
  ) {
    const dark = sorted[Math.floor(sorted.length * 0.05)] ?? 0;
    const light = sorted[Math.floor(sorted.length * 0.95)] ?? 0;

    return {
      contrast: (light + 0.05) / (dark + 0.05),
      ink: light > dark && rect.illustration === "50% 50%",
      dx: null,
      dy: null,
    };
  }

  const median = sorted[Math.floor(samples.length / 2)];

  const a = luminance(fg) + 0.05;
  const b = (median ?? luminance(pixel(5, height / 2))) + 0.05;

  return {
    contrast: Math.max(a / b, b / a),
    dx: (left + right + 1 - width) / 2,
    dy: (top + bottom + 1 - height) / 2,
    ink: right >= left,
  };
};

const pulses = (id: ThemeData) =>
  hasDepth(id) ||
  hasSculpture(id) ||
  hasStory(id) ||
  id === "32" ||
  id === "33";

const glThemes = new Set(["37", "40", "49"]);

const clipHeight = (m: Metrics) => {
  const rects: { readonly y: number; readonly height: number }[] = [
    ...m.headers,
    ...m.avatars,
  ];

  if (m.decoy && !m.decoy.gl) {
    rects.push(m.decoy);
  }

  return Math.ceil(Math.max(...rects.map((r) => r.y + r.height), 1));
};

type MeasuredDecoy =
  | NonNullable<Metrics["decoy"]>
  | (NonNullable<Metrics["decoy"]> & { readonly contrast: number })
  | null;

const badDecoy = (decoy: MeasuredDecoy) =>
  decoy !== null &&
  (decoy.opacity < 1 ||
    !decoy.distinctFromNormal ||
    !decoy.distinctFromPicked ||
    ("contrast" in decoy && decoy.contrast < 4.5));

const badAvatar = (
  r: ReturnType<typeof optical> & Metrics["avatars"][number]
) =>
  !r.ink ||
  (r.dx !== null && Math.abs(r.dx) > 2) ||
  (r.dy !== null && Math.abs(r.dy) > 2);

const gridFailures = (g: Metrics["grid"], state: Frame["state"]) => {
  const failures: string[] = [];

  if (!g) {
    return failures;
  }

  if (
    g.count !== 16 ||
    g.minFont < 16 ||
    g.words.length !== 16 ||
    g.words[14] !== "SOFTWAREQ" ||
    g.words[15] !== "HOSPITALS"
  ) {
    failures.push("slot count, size or order");
  }

  if (g.scrollX > 1 || g.scrollY > 1) {
    failures.push("grid scroll");
  }

  if (g.clipped > 0 || g.textOverflow > 1 || g.captionOverflow > 1) {
    failures.push("slot clipping");
  }

  if (
    !g.singleLine ||
    g.summaryOverflow > 1 ||
    g.bonus !== "+273 bonus · WAFTERS +13 · TWOFERS +13" ||
    !g.clue.includes(
      state === "playMax" ? "3 words left" : "286 of 289 found"
    ) ||
    g.solved !== "286" ||
    g.total !== "289"
  ) {
    failures.push("bonus summary");
  }

  return failures;
};

const frameFailures = (input: {
  readonly m: Metrics;
  readonly theme: ThemeData;
  readonly state: Frame["state"];
  readonly phone: boolean;
  readonly pulse: boolean;
  readonly observed: boolean;
  readonly live: boolean | null;
  readonly headers: readonly { readonly contrast: number }[];
  readonly avatars: readonly (ReturnType<typeof optical> &
    Metrics["avatars"][number])[];
  readonly decoy: MeasuredDecoy;
}) => {
  const { m, theme, state, phone, pulse, observed, live, headers, avatars } =
    input;

  const checks: readonly (readonly [boolean, string])[] = [
    [Boolean(m.horizontalPx || m.verticalPx), "overflow"],
    [m.blocked.length > 0, "blocked"],
    [pulse && !observed && !m.hit, "pulse"],
    [
      headers.length < (phone ? 1 : 2) ||
        (state === "lobby" && avatars.length !== 4),
      "missing controls or avatars",
    ],
    [live === false, "WebGL"],
    [avatars.some(badAvatar), "ink"],
    [[...headers, ...avatars].some((r) => r.contrast < 4.5), "contrast"],
    [badDecoy(input.decoy), "decoy"],
    [
      m.countdown !== null &&
        m.countdown.stroke > 0 &&
        m.countdown.paintOrder === "normal" &&
        /^["']?Nunito\b/iu.test(m.countdown.font),
      "stroke",
    ],
    [theme >= "61" && theme <= "65" && m.captions.length > 0, "captions"],
  ];

  return [
    ...gridFailures(m.grid, state),
    ...checks.flatMap(([failed, label]) => (failed ? [label] : [])),
  ];
};

const sampleScreenshot = (
  page: Page,
  state: Frame["state"],
  m: Metrics,
  screenshot: string | undefined
) =>
  playwright(async () => {
    if (screenshot !== undefined && screenshot.length > 0) {
      return await page.screenshot({ path: screenshot, fullPage: true });
    }

    return await page.screenshot(
      state === "lobby"
        ? { fullPage: true }
        : {
            clip: {
              x: 0,
              y: 0,
              width: page.viewportSize()?.width ?? 1280,
              height: clipHeight(m),
            },
          }
    );
  });

const settleAnimations = (page: Page, duringHit: boolean) =>
  playwright(async () => {
    await page.evaluate(async (hitActive) => {
      await document.fonts.ready;
      await document.documentElement.animate([], 1).finished;

      for (const anim of document.getAnimations()) {
        if (
          (!hitActive || "transitionProperty" in anim) &&
          Number.isFinite(anim.effect?.getComputedTiming().endTime)
        ) {
          anim.finish();
        }
      }
    }, duringHit);
  });

const pickFirstTile = (
  page: Page,
  state: Frame["state"],
  phone: boolean,
  size: number
) =>
  state === "hit" && phone && size === 9
    ? waitFor(page.locator(".phone .tile.decoy").first()).pipe(
        Effect.andThen(
          playwright(async () => {
            await page.locator(".phone .tile:enabled").first().click();
          })
        )
      )
    : Effect.void;

const measure = Effect.fn("ThemeQA.measure")(function* measure(
  page: Page,
  theme: ThemeData,
  frame: Frame,
  name: string,
  phone: boolean
) {
  const { state, count, size } = frame;

  const selector = () => {
    if (count) {
      return `.countdown strong:text-is("${count}")`;
    }

    if (!size) {
      return phone ? ".room.small .ready" : ".invitation img";
    }

    if (state.startsWith("results")) {
      if (phone) {
        return ".room.small .controller h2";
      }

      return `.done .member:nth-child(${state.slice(-1)}):last-child`;
    }

    if (state === "playMax") {
      return '.board:not(.done) .slot b:text-is("HOSPITALS")';
    }

    const panel = phone
      ? ".room.small .controller .phone"
      : ".board:not(.done)";

    return `${panel} .tile:nth-child(${size}):last-child`;
  };

  yield* waitFor(page.locator(selector()));

  if (state === "hit") {
    yield* waitFor(
      page
        .locator(phone ? '.personal b:text-is("Ada · 5 pts")' : ".slot.found")
        .first()
    );
  }

  if (theme !== "classic") {
    yield* playwright(
      async () =>
        await page.waitForFunction(
          (id) =>
            [...document.styleSheets].some(
              (sheet) => sheet.href?.endsWith(`/theme-${id}.css`) === true
            ),
          theme
        )
    );
  }

  const pulse = state === "hit" && pulses(theme);

  const probe = (predicate: () => boolean) =>
    playwright(async () => {
      try {
        const result = await page.waitForFunction(predicate, undefined, {
          timeout: 1800,
        });

        await result.dispose();

        return true;
      } catch (error) {
        if (Predicate.isError(error) && error.name === "TimeoutError") {
          return false;
        }

        throw error;
      }
    });

  const observed = pulse
    ? yield* probe(() => Object.hasOwn(document.documentElement.dataset, "hit"))
    : false;

  // Side sculptures need the phone's personal panel to position them.
  const sidePropsHidden = phone && !size && (theme === "37" || theme === "40");

  const live =
    glThemes.has(theme) && !sidePropsHidden ? yield* probe(liveCanvas) : null;

  yield* pickFirstTile(page, state, phone, size);

  yield* settleAnimations(page, state === "hit");
  const m = yield* playwright(async () => await page.evaluate(inspect, frame));

  const screenshot =
    values.screenshots === true && states.has(state)
      ? `${values.out}/${name}-${state}-${count || size || "room"}.png`
      : undefined;

  const buffer = yield* sampleScreenshot(page, state, m, screenshot);

  const image = PNG.sync.read(buffer);
  const avatars = m.avatars.map((r) => ({ ...r, ...optical(image, r) }));

  const headers = m.headers.map((r) => ({
    ...r,
    contrast: optical(image, r).contrast,
  }));

  const decoy =
    m.decoy && !m.decoy.gl
      ? { ...m.decoy, contrast: optical(image, m.decoy).contrast }
      : m.decoy;

  const failures = frameFailures({
    m,
    theme,
    state,
    phone,
    pulse,
    observed,
    live,
    headers,
    avatars,
    decoy,
  });

  return {
    ...frame,
    ...m,
    hit: observed || m.hit,
    live,
    headers,
    avatars,
    decoy,
    failures,
    screenshot,
  };
});

const batch = Effect.fn("ThemeQA.batch")(function* batch(
  edge: Browser,
  origin: string,
  theme: ThemeData,
  viewport: typeof Viewport.Type
) {
  const phone = viewport.width <= 480;

  const page = yield* Effect.acquireRelease(
    playwright(async () => await edge.newPage({ viewport, hasTouch: phone })),
    (p) =>
      playwright(async () => {
        await p.close();
      }).pipe(Effect.orDie)
  );

  page.setDefaultTimeout(5000);
  const issues = MutableList.make<string>();
  yield* diagnostics(page, issues);
  const socket = yield* connect(page, origin, phone);
  const name = `${theme}-${viewport.width}x${viewport.height}`;
  const rows = [];
  let baseline: Metrics["geometry"] = null;
  let revision = 0;

  for (const frame of frames) {
    if (phone && frame.state.includes("Max")) {
      continue;
    }

    if (
      !states.has(frame.state) &&
      !(frame.state === "playMax" && states.has("resultsMax8")) &&
      !(
        frame.state === "play" &&
        (states.has("hit") || states.has("results4") || states.has("results8"))
      )
    ) {
      continue;
    }

    revision += 1;

    const data = yield* Schema.encodeEffect(messageJson)(
      project(theme, frame, revision)
    );

    socket.send(data);
    const result = yield* measure(page, theme, frame, name, phone);

    if (frame.state === "play" || frame.state === "playMax") {
      baseline = result.geometry;
    }

    const previous = baseline;

    const deltas = result.results
      ? Object.fromEntries(
          Object.entries(result.geometry ?? {}).map(([key, r]) => {
            const before = previous?.[key];

            return [
              key,
              before
                ? {
                    x: r.x - before.x,
                    y: r.y - before.y,
                    width: r.width - before.width,
                    height: r.height - before.height,
                  }
                : null,
            ];
          })
        )
      : null;

    if (states.has(frame.state)) {
      rows.push({ ...result, deltas, issues: MutableList.toArray(issues) });
      MutableList.clear(issues);
    }
  }

  return { name, rows };
}, Effect.scoped);

const main = Effect.gen(function* main() {
  const host = yield* server;
  const edge = yield* browser;

  return yield* Effect.forEach(
    themes().flatMap((theme) =>
      viewports.map((viewport) => ({ theme, viewport }))
    ),
    ({ theme, viewport }) => batch(edge, host.url.origin, theme, viewport),
    { concurrency: workers }
  );
});

const report = await Effect.runPromise(
  Effect.scoped(main).pipe(Effect.mapError((e) => ("cause" in e ? e.cause : e)))
);

const summary = report.map(({ name, rows }) => ({
  name,
  frames: rows.length,
  maxOverflow: `${Math.max(...rows.map((r) => r.horizontalPx))}x${Math.max(...rows.map((r) => r.verticalPx))}`,
  issues: rows.flatMap((r) => r.issues).length,
  failures: [...new Set(rows.flatMap((r) => r.failures))].join(","),
}));

process.stderr.write(
  `Theme / viewport   Frames  Issues  Max XY px   Failures\n${summary.map((s) => `${s.name.padEnd(19)}${String(s.frames).padEnd(8)}${String(s.issues).padEnd(8)}${s.maxOverflow.padEnd(12)}${s.failures || "OK"}`).join("\n")}\n`
);

const json = JSON.stringify(report);

if (values.json !== undefined && values.json.length > 0) {
  await Bun.write(values.json, json);
} else {
  process.stdout.write(`${json}\n`);
}

if (
  values.strict === true &&
  summary.some((s) => s.issues > 0 || s.failures.length > 0)
) {
  process.exitCode = 1;
}
