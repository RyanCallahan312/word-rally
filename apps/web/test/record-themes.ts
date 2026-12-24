import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import { parseArgs } from "node:util";

import { catalog } from "@word-rally/core/catalog";
import {
  decide,
  lobby,
  advance,
  receipt,
  snapshot,
} from "@word-rally/core/game";
import {
  Admit,
  Connection,
  Code,
  Command,
  commandJson,
  messageJson,
} from "@word-rally/core/protocol";
import type { MessageData, CommandData } from "@word-rally/core/protocol";
import { make } from "@word-rally/core/puzzle";
import { Queue, Effect, Schema, DateTime } from "effect";
import { chromium } from "playwright-core";
import type { Browser, Frame, Page, WebSocketRoute } from "playwright-core";

import {
  isAnime,
  dimensional,
  hasSculpture,
  hasStory,
  numberedThemes,
} from "../src/theme/styles.ts";
import type { Numbered } from "../src/theme/surface.ts";
import { playwright } from "./browser.ts";

// Run after building core and web. Paths are web-relative or absolute; apps/web/ is also accepted.
const started = performance.now();

const elapsed = (start: number) =>
  `${((performance.now() - start) / 1000).toFixed(1)}s`;

const { values: opts } = parseArgs({
  options: {
    themes: { type: "string", default: "changed" },
    out: { type: "string" },
    workers: { type: "string", default: "6" },
    fast: { type: "boolean" },
    retained: { type: "string" },
    theater: { type: "string" },
    notes: { type: "string" },
    round: { type: "string" },
    approved: { type: "string" },
  },
});

const positive = Schema.decodeSync(
  Schema.NumberFromString.check(Schema.isInt(), Schema.isGreaterThan(0))
);

const workers = positive(opts.workers);

assert.ok(
  opts.out !== undefined && opts.out.length > 0,
  "--out <dir> is required"
);

const web = path.resolve(import.meta.dirname, "..");

const resolveDir = (dir: string) =>
  path.resolve(web, dir.replace(/^apps[\\/]web[\\/]/u, ""));

const out = resolveDir(opts.out);
const theme = Schema.Literals(numberedThemes);

const list = (ids: string) => [
  ...new Set(
    ids.split(",").map((id) => Schema.decodeUnknownSync(theme)(id.trim()))
  ),
];

const git = (...args: string[]) =>
  execFileSync("git", args, { cwd: web, encoding: "utf-8" });

const changed = () => {
  const files = [
    git("diff", "--relative", "--name-only", "origin/main...HEAD"),
    git("diff", "--relative", "--name-only", "HEAD"),
    git("ls-files", "--others", "--exclude-standard"),
  ]
    .join("\n")
    .split(/\r?\n/u);

  const ids = new Set<string>();

  for (const name of files.filter((f) =>
    /^(?:artwork\/experiments|src\/theme)\//u.test(f)
  )) {
    const match = /^(?:v|shader|cat|theme-)?\d{2}(?=[.-])/u.exec(
      path.basename(name)
    );

    if (!match) {
      return numberedThemes;
    }

    ids.add(match[0].slice(-2));
  }

  return numberedThemes.filter((id) => ids.has(id));
};

const select = (value: string) => {
  if (value === "all") {
    return numberedThemes;
  }

  return value === "changed" ? changed() : list(value);
};

const selected = select(opts.themes);
const frames = opts.fast === true ? 240 : 384;

// Map every scripted input onto draft time, rather than dropping taps between samples.
const sample = (i: number) => Math.round(((i - 48) * frames) / 384);
const inputs = new Map<number, string>();

for (const [when, word] of [
  [158, "STAR"],
  [225, "TEAM"],
  [282, "STEAM"],
  [341, "STREAM"],
] as const) {
  for (const [k, l] of word.split("").entries()) {
    inputs.set(sample(when + k * 5), l);
  }

  inputs.set(sample(when + word.length * 5), "send");
}

const bots = new Map([
  [sample(194), "ART"],
  [sample(216), "RAM"],
  [sample(236), "SEA"],
  [sample(266), "RAT"],
  [sample(286), "MAT"],
  [sample(330), "ARM"],
  [sample(350), "SET"],
]);

const times = new Map(
  [104, 124, 144, 168, 192, 216, 240, 264, 288, 312, 336, 360].map((i) => [
    sample(i),
    i < 144 ? 50 * (i - 84) : 3000 + (1000 * (i - 144)) / 24,
  ])
);

const demo = Schema.Struct({
  id: theme,
  name: Schema.NonEmptyString,
  tags: Schema.Array(Schema.String),
});

const names = new Map(
  [
    ...fs
      .readFileSync(path.join(web, "src/theme/picker.ts"), "utf-8")
      .matchAll(/"(?<id>\d{2})": "(?<name>[^"]+)"/gu),
  ].map(([, id, name]) => [id, name])
);

const read = (id: Numbered) =>
  demo.make({
    id,
    name: Schema.decodeUnknownSync(Schema.NonEmptyString)(names.get(id)),
    tags: [
      dimensional(id) && "3D",
      hasSculpture(id) && "Three.js",
      hasStory(id) && "Story",
      isAnime(id) && "Anime",
      "Polished",
    ].filter((t) => t !== false),
  });

const players = ["Mia", "Kai", "Zoe"].map((name) => ({
  name,
  points: 0,
  finds: 0,
  online: true,
}));

const first = make(
  1,
  "STREAM",
  "",
  [],
  "ART ARM MAT RAM RAT SEA SET STAR TEAM STEAM STREAM"
);

const deck = [
  {
    ...first,
    tiles: [4, 3, 1, 5, 0, 2].map((i) => {
      const tile = first.tiles[i];
      assert.ok(tile);

      return tile;
    }),
  },
  ...catalog.slice(1, 5),
];

const studio = ({
  name,
  id,
  tags,
}: typeof demo.Type) => `<!doctype html><html lang="en"><meta charset="utf-8"><style>
@font-face{font-family:Nunito;src:url('/nunito-latin-wght-normal.woff2')}
*{box-sizing:border-box}body{margin:0;background:radial-gradient(ellipse at 5% 0,#272645,transparent 55%),#0c0c16;color:white;font:800 17px Nunito;display:flex;align-items:center;height:100vh;justify-content:center;gap:38px}
iframe{display:block;border:none;outline:2px solid #ffffff25;box-shadow:0 16px 34px #0005}
header{height:60px;display:flex;align-items:center;gap:18px;padding:0 0 18px;font-weight:1000;font-size:31px;letter-spacing:-1px}
b{font-size:17px;background:#d5ff5c;color:#151529;border-radius:10px;padding:7px 12px;letter-spacing:.02em}
em{font-style:normal;font-size:16px;font-weight:900;letter-spacing:.02em;border:1px solid #ffffff38;color:#efefff;background:#ffffff0a;border-radius:20px;padding:6px 14px}span{font-size:15px;margin-left:auto;color:#d9dbe9;letter-spacing:.13em;text-transform:uppercase}
#ph{border-radius:36px;outline:7px solid #393844;box-shadow:0 0 0 10px #05050c,0 16px 38px #0008}
</style>
<div><header><b>${id}</b>${name}<span>Word Rally</span>${tags.map((t) => `<em>${t}</em>`).join("")}
</header><iframe title="Host" name="host" src="/?host" width="1280" height="720"></iframe></div>
<iframe title="Player" id="ph" name="phone" src="/?room=ZOOM" width="390" height="844"></iframe></html>`;

const tick = async (page: Page, time: number) => {
  await page.evaluate((at) => {
    for (const f of document.querySelectorAll("iframe")) {
      const doc = f.contentDocument;

      if (!doc) {
        throw new Error("Missing document");
      }

      const x = Number(f.width) * (0.55 + 0.35 * Math.sin(at * 0.0018));
      const y = Number(f.height) * (0.55 + 0.34 * Math.cos(at * 0.0023));
      (doc.elementFromPoint(x, y) ?? doc).dispatchEvent(
        new PointerEvent("pointermove", {
          clientX: x,
          clientY: y,
          bubbles: true,
        })
      );

      const state: HTMLIFrameElement & { starts?: WeakMap<Animation, number> } =
        f;

      state.starts ??= new WeakMap();
      const registry = state.starts;

      for (const anim of doc.getAnimations()) {
        const start = registry.get(anim) ?? at;
        registry.set(anim, start);
        anim.pause();
        anim.currentTime = at - start;
      }
    }
  }, time);
};

const wait = async (frame: Frame, selector: string) => {
  await frame.locator(selector).first().waitFor({ state: "attached" });
};

const tap = async (frame: Frame, selector: string) => {
  await frame
    .locator(selector)
    .first()
    .evaluate((el) => {
      if ("disabled" in el && el.disabled === true) {
        throw new Error(`disabled ${el.textContent}`);
      }

      const { x, y, width, height } = el.getBoundingClientRect();

      const pulse = document.createElement("span");
      pulse.style.cssText = `position:fixed;z-index:10000;pointer-events:none;border:3px solid white;border-radius:50%;box-shadow:0 0 0 2px #20164677;background:#ffffff44;width:48px;height:48px;left:${x + width / 2 - 24}px;top:${y + height / 2 - 24}px`;
      document.documentElement.append(pulse);
      pulse.animate(
        [
          { transform: "scale(.5)", opacity: 1 },
          { transform: "scale(1.45)", opacity: 0 },
        ],
        { duration: 340, fill: "forwards", easing: "ease-out" }
      );

      for (const type of ["pointerdown", "pointerup"]) {
        el.dispatchEvent(
          new PointerEvent(type, {
            clientX: x + width / 2,
            clientY: y + height / 2,
            bubbles: true,
            pointerType: "mouse",
          })
        );
      }

      if ("click" in el) {
        el.click();
      }
    });
};

const verifyGL = async (frame: Frame, id: Numbered) => {
  const selector =
    id === "49"
      ? "[data-shader] > canvas"
      : "html[data-gl] canvas:not([hidden])";

  await wait(frame, selector);
  assert.ok(
    await frame
      .locator(selector)
      .first()
      .evaluate((el: HTMLCanvasElement) => {
        const gl = el.getContext("webgl2");

        return (
          gl !== null &&
          !gl.isContextLost() &&
          gl.getError() === gl.NO_ERROR &&
          gl.drawingBufferWidth > 0
        );
      }),
    `${id} ${frame.name()} WebGL2`
  );
};

const encode = (target: string) =>
  Bun.spawn(
    [
      "ffmpeg",
      "-hide_banner",
      "-loglevel",
      "error",
      "-y",
      "-f",
      "image2pipe",
      "-framerate",
      "24",
      "-vcodec",
      "mjpeg",
      "-i",
      "-",
      "-an",
      "-c:v",
      "libx264",
      "-threads",
      "4",
      "-preset",
      opts.fast === true ? "ultrafast" : "veryfast",
      "-crf",
      opts.fast === true ? "21" : "17",
      "-pix_fmt",
      "yuv420p",
      "-movflags",
      "+faststart",
      target,
    ],
    { stdin: "pipe", stderr: "inherit" }
  );

const send = (socket: WebSocketRoute, msg: MessageData) => {
  socket.send(Schema.encodeSync(messageJson)(msg));
};

const simulate = async (
  page: Page,
  id: Numbered,
  origin: string,
  dir: string
) => {
  const issues: string[] = [];
  page.setDefaultTimeout(30_000);
  // Freeze the FLIP synchronously, even if a compositor stalls before the first sample.
  await page.addInitScript(() => {
    const descriptor = Object.getOwnPropertyDescriptor(
      Element.prototype,
      "animate"
    );

    if (descriptor === undefined) {
      return;
    }

    interface SavedAnimate {
      animate?: typeof Element.prototype.animate;
    }

    const saved: SavedAnimate = {};
    Object.defineProperty(saved, "animate", descriptor);
    Element.prototype.animate = function animate(...args) {
      if (saved.animate === undefined) {
        throw new Error("Missing Element.prototype.animate");
      }

      const animation = saved.animate.apply(this, args);
      const { effect } = animation;

      if (
        effect &&
        "composite" in effect &&
        effect.composite === "add" &&
        effect.getTiming().duration === 460
      ) {
        animation.pause();
        animation.currentTime = 0;
      }

      return animation;
    };
  });
  page.on("console", (m) => {
    if (["warning", "error"].includes(m.type())) {
      issues.push(m.text());
    }
  });
  page.on("pageerror", (e) => issues.push(e.message));
  let now = 0;
  let rev = 0;
  let game = lobby("rally", players);
  let seq = 0;
  const time = () => DateTime.fromEpochSeconds(now / 1000);
  const sockets: WebSocketRoute[] = [];

  interface Action {
    player: string | null;
    cmd: CommandData;
    socket: WebSocketRoute;
  }

  const input = Effect.runSync(Queue.unbounded<Action>());

  const update = () => {
    rev += 1;
    const snap = snapshot(game, rev, time());

    for (const sock of sockets) {
      send(sock, snap);
    }
  };

  const command = async (
    player: string | null,
    cmd: CommandData,
    socket?: WebSocketRoute
  ) => {
    const plan = await Effect.runPromise(
      decide(game, player, cmd, time(), deck)
    );

    game = plan.state;

    if (socket) {
      send(socket, receipt(cmd.id, rev + 1, plan));
    }

    update();
    assert.equal(
      plan.outcome,
      player !== null && player.length > 0 ? "Scored" : "OK"
    );
  };

  const pop = async (role: string | null) => {
    const item = await Effect.runPromise(
      Queue.take(input).pipe(Effect.timeout("10 seconds"))
    );

    assert.equal(item.player, role);
    await command(role, item.cmd, item.socket);
  };

  await page.route("**/api/**", async (route) => {
    const player =
      Schema.decodeUnknownSync(
        Schema.Struct({ name: Schema.optional(Schema.String) })
      )(route.request().postDataJSON()).name ?? null;

    const ticket = player !== null && player.length > 0 ? player : "host";

    await route.fulfill({
      json: Connection.make({
        code: Code.make("ZOOM"),
        player,
        credential: "rally",
        ticket,
        url: `/ws/${ticket}`,
        protocols: ["game"],
      }),
    });
  });
  await page.routeWebSocket("**/ws/*", (socket) => {
    const player = socket.url().endsWith("host") ? null : "Mia";
    socket.onMessage((data) => {
      const raw = Schema.decodeUnknownSync(Schema.String)(data);

      if (Schema.is(Admit)(JSON.parse(raw))) {
        sockets.push(socket);
        rev += 1;
        send(socket, snapshot(game, rev, time()));
      } else {
        Queue.offerUnsafe(input, {
          player,
          cmd: Schema.decodeSync(commandJson)(raw),
          socket,
        });
      }
    });
  });
  await page.clock.setFixedTime(new Date("2026-12-13T18:30:00.000Z"));
  await page.goto(`${origin}/studio/${id}`);
  const host = page.frame({ name: "host" });
  const phone = page.frame({ name: "phone" });
  assert.ok(host && phone);
  await Promise.all([
    host.locator(".host-action").waitFor(),
    phone.locator("#entry").fill("Mia"),
  ]);
  await Promise.all(
    page
      .frames()
      .map(
        async (f) => await f.evaluate(async () => await document.fonts.ready)
      )
  );
  await Promise.all([
    host.locator(".host-action .primary").click(),
    phone.locator(".secondary").click(),
  ]);
  await Promise.all([wait(host, ".team .member"), wait(phone, ".ready")]);
  await command(
    null,
    Command.cases.SetTheme.make({
      campaign: "rally",
      id: `theme-${id}`,
      theme: id,
    })
  );

  const both = async <T>(fn: (frame: Frame) => Promise<T>) =>
    await Promise.all([host, phone].map(fn));

  await both(async (f) => {
    await wait(f, `.room[data-theme="${id}"]`);
    await f.waitForFunction(
      (key) =>
        [...document.styleSheets].some(
          (s) => s.href?.endsWith(`/theme-${key}.css`) === true
        ),
      id
    );
    await f.evaluate(async () => await document.fonts.ready);
  });
  await page.mouse.move(0, 0);
  const cdp = await page.context().newCDPSession(page);
  const webgl = hasSculpture(id) || id === "49";
  await tick(page, 0);

  const play = async (i: number) => {
    if (i === sample(84)) {
      await tap(host, ".team .primary");
      await pop(null);
      await both(async (f) => {
        await wait(f, ".countdown");
      });
    }

    const timeMs = times.get(i);

    if (timeMs !== undefined) {
      now = timeMs;
      game = await Effect.runPromise(advance(game, time()));
      update();

      await (now === 3000
        ? Promise.all([wait(host, ".slot"), wait(phone, ".phone")])
        : wait(
            host,
            now < 3000
              ? `.countdown strong:text-is("${3 - now / 1000}")`
              : `.timer:text-is("1:${String(33 - now / 1000).padStart(2, "0")}")`
          ));
    }

    const action = inputs.get(i);

    if (action === "send") {
      await tap(phone, ".compose .primary");
      await phone.waitForFunction(
        () =>
          document.querySelector<HTMLInputElement>(".compose input")?.value ===
          ""
      );
      await pop("Mia");
    } else if (action !== undefined && action.length > 0) {
      const tile = `.tile[aria-label^="${action} "]`;
      await tap(phone, tile);
      await wait(phone, `${tile}:disabled`);
    }

    const word = bots.get(i);

    if (word !== undefined && word.length > 0) {
      seq += 1;
      await command(
        seq % 2 ? "Kai" : "Zoe",
        Command.cases.SubmitGuess.make({
          campaign: "rally",
          round: "rally.1",
          word,
          id: `bot${seq}`,
        })
      );
    }

    if ((word !== undefined && word.length > 0) || action === "send") {
      assert.ok("finds" in game);
      await wait(host, `:nth-match(.found, ${game.finds.length})`);
    }
  };

  const encoder = encode(path.join(dir, `${id}.mp4`));

  const capture = async (i: number) => {
    await play(i);

    if (i === sample(371)) {
      await Promise.all([
        wait(host, ".board.done .results"),
        wait(phone, ".controller .card h2"),
      ]);
    }

    if (webgl && [sample(144), sample(263), sample(362)].includes(i)) {
      await both(async (f) => {
        await verifyGL(f, id);
      });
    }

    await tick(page, (1000 * (i + 12)) / 24);

    if (i === sample(263)) {
      const clip = await page.locator("[name=host]").boundingBox();
      assert.ok(clip);
      await page.screenshot({
        clip,
        path: path.join(dir, `${id}.jpg`),
        quality: 93,
        type: "jpeg",
      });
    }

    const { data } = await cdp.send("Page.captureScreenshot", {
      format: "jpeg",
      quality: opts.fast === true ? 85 : 93,
      optimizeForSpeed: true,
    });

    await encoder.stdin.write(Buffer.from(data, "base64"));
    await encoder.stdin.flush();
  };

  try {
    await Effect.runPromise(
      Effect.forEach(
        Array.from({ length: frames }, (_, i) => i),
        (i) =>
          playwright(async () => {
            await capture(i);
          }),
        { concurrency: 1, discard: true }
      )
    );
    assert.equal(game.phase, "Results");
    assert.deepEqual(
      game.players.map((p) => p.finds),
      [4, 4, 3]
    );
    assert.deepEqual(issues, []);
  } finally {
    try {
      await encoder.stdin.end();
    } finally {
      assert.equal(await encoder.exited, 0, `${id} ffmpeg`);
    }
  }
};

const size = (name: string) => {
  const { size: bytes } = fs.statSync(name);
  assert.ok(bytes > 0, `Empty ${name}`);

  return bytes;
};

const record = async (
  browser: Browser,
  id: Numbered,
  origin: string,
  dir: string
) => {
  const start = performance.now();

  const page = await browser.newPage({
    viewport: { width: 1800, height: 920 },
    deviceScaleFactor: 1,
  });

  try {
    await simulate(page, id, origin, dir);
  } finally {
    await page.close();
  }

  const sizes = ["mp4", "jpg"].map((ext) =>
    size(path.join(dir, `${id}.${ext}`))
  );

  console.log(`${id} ${elapsed(start)} MP4/JPG ${sizes.join("/")} bytes`);
};

const render = async (dir: string) => {
  const server = Bun.serve({
    hostname: "127.0.0.1",
    port: 0,
    fetch(req) {
      const { pathname } = new URL(req.url);

      if (pathname.startsWith("/studio/")) {
        return new Response(
          studio(read(Schema.decodeUnknownSync(theme)(pathname.slice(8)))),
          { headers: { "Content-Type": "text/html; charset=utf-8" } }
        );
      }

      return new Response(
        Bun.file(
          path.join(web, "dist", pathname === "/" ? "index.html" : pathname)
        )
      );
    },
  });

  try {
    const browser = await chromium.launch({
      channel: "msedge",
      headless: true,
      args: ["--enable-gpu", "--disable-backgrounding-occluded-windows"],
    });

    try {
      const queue = [...selected];

      const worker = async (): Promise<void> => {
        const id = queue.shift();

        if (id) {
          await record(browser, id, server.url.origin, dir);
          await worker();
        }
      };

      const results = await Promise.allSettled(
        Array.from({ length: Math.min(workers, queue.length) }, worker)
      );

      const failures = results.filter((r) => r.status === "rejected");

      if (failures.length) {
        throw new AggregateError(
          failures.map((r) => {
            const reason: unknown = r.reason;

            return reason;
          }),
          "Recording failed"
        );
      }
    } finally {
      await browser.close();
    }
  } finally {
    await server.stop(true);
  }
};

// --notes JSON: {"49":{"description":"...","fixes":["..."],"caption":"..."}}
// --approved replaces the previous list. Omit it to carry untouched approvals forward.
const note = Schema.Struct({
  description: Schema.NonEmptyString,
  fixes: Schema.Array(Schema.NonEmptyString),
  caption: Schema.optional(Schema.String),
});

const entry = Schema.StructWithRest(
  Schema.Struct({ id: theme, approvedRound: Schema.optional(Schema.Int) }),
  [Schema.Record(Schema.String, Schema.Unknown)]
);

const refresh = (root: string, round: number) => {
  const load = (file: string) =>
    fs.readFileSync(path.join(root, file), "utf-8");

  const source = load("catalog.js");
  const marker = "window.reviewCatalog = ";
  const [prefix, json] = source.split(marker);
  assert.ok(
    json !== undefined && json.length > 0,
    "Missing window.reviewCatalog"
  );

  const entries = Schema.decodeUnknownSync(Schema.Array(entry))(
    JSON.parse(json.trim().replace(/;$/u, ""))
  );

  assert.deepEqual(new Set(entries.map((e) => e.id)), new Set(numberedThemes));

  const approved =
    opts.approved === undefined
      ? undefined
      : new Set(opts.approved ? list(opts.approved) : []);

  const notes = Schema.decodeUnknownSync(Schema.Record(Schema.String, note))(
    opts.notes !== undefined && opts.notes.length > 0
      ? JSON.parse(fs.readFileSync(resolveDir(opts.notes), "utf-8"))
      : {},
    { onExcessProperty: "error" }
  );

  for (const id of Object.keys(notes)) {
    assert.ok(Schema.is(theme)(id), `Unknown note: ${id}`);
  }

  const next = entries.map(({ id, approvedRound, ...rest }) => {
    const keep =
      approved?.has(id) ??
      (approvedRound !== undefined && !selected.includes(id));

    const prior = approvedRound ?? round - 1;
    assert.ok(!keep || prior > 0, "No previous approval round");

    const reference = {
      approvedRound: prior,
      description: `Approved in Round ${prior} · Untouched in Round ${round}.`,
      fixes: [
        `The Round ${prior} simulation and poster are preserved for reference.`,
      ],
    };

    const recorded =
      selected.includes(id) || approvedRound !== undefined
        ? { description: `Round ${round} simulation.`, fixes: [] }
        : {};

    const defaults = keep ? reference : recorded;

    return { id, ...rest, ...defaults, ...notes[id] };
  });

  const header = (s: string) => s.replaceAll(/Round \d+/gu, `Round ${round}`);
  const review = load("review.js");
  assert.match(review, /word-rally-review-r\d+/u);

  const script = header(
    review.replace(
      /notes: approvedRound === 1[^]*?Round \d+\)",/u,
      'notes: "Approved in earlier rounds",'
    )
  )
    .replace(/word-rally-review-r\d+/u, `word-rally-review-r${round}`)
    .replace(
      /word-rally-round-\d+-feedback/u,
      `word-rally-round-${round}-feedback`
    );

  const html = header(load("index.html"));

  return () => {
    fs.writeFileSync(
      path.join(root, "catalog.js"),
      `${prefix}${marker}${JSON.stringify(next, null, 2)};\n`
    );
    fs.writeFileSync(path.join(root, "review.js"), script);
    fs.writeFileSync(path.join(root, "index.html"), html);
  };
};

const hasText = (value: string | undefined): value is string =>
  value !== undefined && value.length > 0;

const publish = async () => {
  const root = hasText(opts.theater) ? resolveDir(opts.theater) : undefined;
  assert.ok(
    root !== undefined ||
      !(hasText(opts.round) || hasText(opts.approved) || hasText(opts.notes)),
    "Round options require --theater"
  );

  const update =
    root === undefined ? undefined : refresh(root, positive(opts.round ?? ""));

  const retained = hasText(opts.retained)
    ? resolveDir(opts.retained)
    : undefined;

  const files = selected.flatMap((id) => [`${id}.mp4`, `${id}.jpg`]);

  const stills = selected.flatMap((id) => [
    `${id}-board.png`,
    `${id}-phone.png`,
  ]);

  if (retained !== undefined) {
    for (const name of stills) {
      size(path.join(retained, name));
    }
  }

  fs.mkdirSync(out, { recursive: true });
  const dir = fs.mkdtempSync(path.join(out, ".record-"));

  try {
    if (selected.length) {
      await render(dir);
    }

    if (retained !== undefined) {
      for (const name of stills) {
        fs.copyFileSync(path.join(retained, name), path.join(dir, name));
      }

      files.push(...stills);
    }

    for (const name of files) {
      fs.renameSync(path.join(dir, name), path.join(out, name));
    }

    if (root !== undefined) {
      const media = path.join(root, "media");
      fs.mkdirSync(media, { recursive: true });

      if (media !== out) {
        for (const name of files) {
          fs.copyFileSync(path.join(out, name), path.join(media, name));
        }
      }
    }

    update?.();
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
};

await publish();

console.log(`${selected.length} themes in ${elapsed(started)}`);
