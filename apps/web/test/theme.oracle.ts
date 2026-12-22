/**
 * Room themes predict what to fetch, what a click selects and what stays
 * mounted until interruption. We check returns, rendered settings and screen
 * events in src/theme/{preload,styles,scene,picker,surface}.ts and the
 * rendered room in src/room/app.ts.
 *
 * ```ts
 * preloadHead(room) // → one sheet per inactive numbered candidate plus eligible artwork
 * warmSubscriptions(room) // → link, invitation, preview and shader on respective demand
 * Theme.literals.filter(hasStory) // → Lantern Express, Vertigo and the five Anime themes
 * scene({score:15,target:10}) // → beat 4, charge 1, story 1
 * settings(h,"classic",["classic"],false) // → Anime in row five; a click adds and activates
 * present("37",screen) // → sheet first, renderer second, releases in reverse
 * ```
 *
 * Why can a seventh theme suppress art for another? The budget counts the
 * entire pool, not just Anime. For every board the head covers warmed and
 * pooled IDs minus Classic and active once per asset; Anime gets three layers
 * through six selections or on explicit warming. No board means no head.
 * For every intent the link follows entry warming, invitation follows host
 * intent or hosting, the preview sheet loads on host settings interest with a board,
 * and inactive 49 needs a shader when pooled or warmed.
 *
 * For every catalog the artwork guide's five Anime, seven Story and ten 3D
 * designs need the right identities, not just totals. Each scoring round
 * crosses first score, half, goal and bonus in order even on a jump.
 * Restored hosts and phones draw that score on their very first board,
 * including five extra faces per depth tile and decorative Story layers.
 * For every selection a host toggles one member in catalog order, activates
 * additions and falls back to the first survivor on active removal, never
 * emptying the pool. Every preview occupies its own five-column sheet slot.
 *
 * A host sees the active name and shuffle count, with Now only in a pool.
 * Focus or pointer entry warms inactive Vertigo. Pending choices stay focusable
 * but disabled; Done and cancel close settings even before acknowledgment.
 * For every numbered theme the presentation scope owns its sheet and any
 * motion or canvas. Interrupted imports must never mount; unavailable ones
 * fall back to motion. A deferred screen records acquisition and teardown.
 * Catalog sets predict links and badges; HtmlScene supplies actual inline
 * styles and outgoing commands rather than a private picker message.
 * Decision by Ryan Callahan (GitHub RyanCallahan312), 2026-12-15: use the
 * six-selection budget and the screen and intent contracts above.
 * Hints don't establish transfers; a shared active renderer may be cached.
 * Negative points have no documented gameplay meaning. Browser layout,
 * WebGL and real network delivery are outside these seams.
 */
import { differs, oracleProperty, pass } from "@tanstack/oracles";
import type { Observation } from "@tanstack/oracles";
import { lobby, snapshot } from "@word-rally/core/game";
import {
  Code,
  Command,
  Snapshot,
  Theme,
  ThemePool,
} from "@word-rally/core/protocol";
import type { ThemeData } from "@word-rally/core/protocol";
import {
  DateTime,
  Deferred,
  Effect,
  Exit,
  Fiber,
  Predicate,
  Schema,
  Stream,
} from "effect";
import { HtmlImages } from "effect/ui/html";
import { HtmlLocator, HtmlScene, TestImages } from "effect/ui/html/testing";
import { Locator } from "effect/ui/testing";
import * as fc from "fast-check";

import { Entry } from "#room/admission";
import type * as Room from "#room/app";
import { initial } from "#room/model";
import { Send, Signal, Sent } from "#room/session";
import type * as Surface from "#theme/surface";

import { loadSubject } from "./load-subject.ts";

const preload = await loadSubject(import("#theme/preload"));
const milestones = await loadSubject(import("#theme/scene"));
const surface = await loadSubject(import("#theme/surface"));
const styles = await loadSubject(import("#theme/styles"));
const app = await loadSubject(import("#room/app"));

const decision =
  "Decision by Ryan Callahan (GitHub RyanCallahan312), 2026-12-15: ";

const guide = "artwork/experiments/README.md";
const fixedSeeds = [37_149];

// Each law compares a single public checkpoint. A calibration substitutes
// a bad payload, never changing the plan used to judge it.
type Sample<T> = T extends fc.Arbitrary<infer A> ? A : never;

const comparison = <W>(
  law: string,
  history: string | { enumerated: string },
  name: string,
  wrong: W
) => ({
  check: (
    _plan: Observation["value"],
    trace: readonly Observation[],
    expected: Observation["value"]
  ) => differs(law, law, trace[0]?.value, expected) ?? pass,
  calibrations: [
    {
      law,
      name,
      history: Predicate.isString(history) ? { constructed: history } : history,
      corrupt: () => [{ checkpoint: law, value: wrong }],
    },
  ],
});

const inventory = () => ({
  ...styles(),
  themeSubscription: surface().themeSubscription,
});

const capture = async <M, R>(
  observe: (point: string, value: R | { error: string }) => void,
  point: string,
  load: () => M,
  run: (module: M) => R | Promise<R>
) => {
  let value: R;

  try {
    value = await run(load());
  } catch (error) {
    observe(point, { error: String(error) });

    return;
  }

  observe(point, value);
};

// Each edge is a partial assignment to a shrinkable record. Count it only
// when the generated inputs really supply those distinguishing conditions.
const histories = <A extends object>(
  arbitrary: fc.Arbitrary<A>,
  edges: Record<string, Partial<A> | ((base: A) => Partial<A>)>,
  runs = 100
) => ({
  fixedSeeds,
  runs,
  arbitrary,
  states: Object.keys(edges),
  measured: ["mixed"],
  constructed: Object.entries(edges).map(([name, values]) => ({
    name,
    enters: [name],
    build: (base: A) => {
      const patch = Predicate.isFunction(values) ? values(base) : values;

      return { ...base, ...patch };
    },
  })),
});

const parseStyle = (raw: string | undefined) => {
  const result = new Map<string, string>();

  for (const declaration of (raw ?? "").split(";")) {
    const [name, value] = declaration.split(":");

    if (name !== undefined && value !== undefined) {
      result.set(name.trim(), value.trim());
    }
  }

  return result;
};

const reach = (conditions: Record<string, boolean>) => {
  const hits = Object.keys(conditions).filter(
    (key) => conditions[key] === true
  );

  return hits.length ? hits : ["mixed"];
};

// The artwork guide and protocol order give a finite independent inventory.
const plain = ["01", "02", "04", "05", "07", "14", "17", "18", "20"] as const;
const solid = ["22", "26", "27"] as const;
const flat = ["32", "33"] as const;
const sculpture = ["37", "40"] as const;
const returning = ["41", "49"] as const;
const anime = ["61", "62", "63", "64", "65"] as const;

const numbered = [
  ...plain,
  ...solid,
  ...flat,
  ...sculpture,
  ...returning,
  ...anime,
] as const;

const catalog = ["classic", ...numbered] as const;
const depth: readonly ThemeData[] = [...solid, ...returning, "61", "62", "65"];

const three: readonly ThemeData[] = [
  ...solid,
  ...sculpture,
  ...returning,
  "61",
  "62",
  "65",
];

const story = [...returning, ...anime];
const canvases = new Set<ThemeData>(sculpture);
const illustrated = new Set<ThemeData>(anime);

const props = {
  origin: "https://game.test",
  code: "ABCD",
  restore: true,
  tab: "test",
};

const board = snapshot(lobby("day"), 1, DateTime.fromEpochSeconds(0));
const id = fc.constantFrom(...catalog);
const selection = { active: id, pool: fc.shuffledSubarray([...catalog]) };

const warm = fc.record({
  ...selection,
  warmed: fc.array(id, { maxLength: 24 }),
  connected: fc.boolean(),
  intent: fc.constantFrom(null, "host", "join"),
  hosting: fc.boolean(),
  guest: fc.boolean(),
  settings: fc.boolean(),
  restore: fc.boolean(),
});

type Warm = Sample<typeof warm>;

type Selection = Pick<Warm, "active" | "pool">;

// A pool always contains its active theme; the wire omits a singleton.
const members = ({ active, pool }: Selection) => new Set([active, ...pool]);

const room = (plan: Selection) => {
  const pool = members(plan);
  const current = { ...board, theme: plan.active };

  return pool.size > 1
    ? { ...current, themes: Schema.decodeUnknownSync(ThemePool)([...pool]) }
    : current;
};

const entryFor = (p: Warm) => {
  if (p.hosting) {
    return Entry.cases.Host.make({ index: 1 });
  }

  return p.restore ? Entry.cases.Restore.make({}) : null;
};

const state = (p: Warm) => ({
  ...initial(props),
  board: p.connected ? room(p) : null,
  player: p.guest ? "June" : null,
  warmEntry: p.intent,
  entry: entryFor(p),
  warmSettings: p.settings,
  warmedThemes: p.warmed,
});

// Enumerate the catalog, not the input list. Sorting keeps duplicate hints
// visible without imposing an order on independent fetches.
const head = (p: Warm) => {
  const pool = members(p);

  const candidates = numbered.filter(
    (t) =>
      p.connected && t !== p.active && (pool.has(t) || p.warmed.includes(t))
  );

  const art = candidates.filter(
    (t) => illustrated.has(t) && (pool.size <= 6 || p.warmed.includes(t))
  );

  const script = candidates.some((t) => canvases.has(t))
    ? ["prefetch script /sculpture.js"]
    : [];

  return [
    ...candidates.map((t) => `prefetch style /theme-${t}.css`),
    ...art.flatMap((t) =>
      ["bg", "fg1", "fg2"].map(
        (layer) => `prefetch image /theme-${t}-${layer}.webp`
      )
    ),
    ...script,
  ].toSorted();
};

const six = {
  connected: true,
  active: "classic",
  pool: ["01", "02", "37", "40", "61"],
  warmed: [],
} satisfies Partial<Warm>;

const seven = { ...six, pool: [...six.pool, "62"] } satisfies Partial<Warm>;

const heads = {
  offline: { connected: false, warmed: ["61"] },
  six,
  seven,
  warmedOnly: {
    connected: true,
    active: "classic",
    pool: [],
    warmed: ["64", "37", "64"],
  },
  full: { connected: true, active: "classic", pool: [...catalog], warmed: [] },
  explicit: { ...seven, warmed: ["61", "61"] },
  active: {
    connected: true,
    active: "61",
    pool: [],
    warmed: ["classic", "61"],
  },
  shared: { connected: true, active: "37", pool: ["40"], warmed: [] },
  solo: { connected: true, active: "37", pool: [], warmed: ["37"] },
} satisfies Record<string, Partial<Warm>>;

oracleProperty({
  id: "theme-head",
  owns: ["src/theme/preload.ts#preloadHead"],
  law: {
    statement:
      "For every board prefetch each inactive numbered candidate sheet once, one shared sculpture script and three layers per warmed or small-pool Anime; without a board prefetch nothing.",
    authority: `${decision}six selections including active; explicit warmth overrides the budget.`,
    limits:
      "Up to 24 warm requests. Hint order and actual fetches are free. With another sculpture active the shared script may be omitted or prefetched once.",
  },
  histories: histories(warm, heads),
  reached: (p) => {
    const pool = members(p);
    const candidates = [...pool].filter((x) => x !== p.active);

    const budgeted = candidates.some(
      (x) => illustrated.has(x) && !p.warmed.includes(x)
    );

    const sculpted = candidates.some((x) => canvases.has(x));

    return reach({
      offline: !p.connected,
      six: p.connected && pool.size === 6 && budgeted,
      seven: p.connected && pool.size === 7 && budgeted,
      warmedOnly:
        p.connected && pool.size === 1 && p.warmed.some((x) => !pool.has(x)),
      full: p.connected && pool.size === catalog.length,
      explicit:
        p.connected &&
        pool.size > 6 &&
        candidates.some((x) => illustrated.has(x) && p.warmed.includes(x)),
      active:
        p.connected && illustrated.has(p.active) && p.warmed.includes(p.active),
      shared: p.connected && canvases.has(p.active) && sculpted,
      solo:
        p.connected &&
        canvases.has(p.active) &&
        pool.size === 1 &&
        p.warmed.every((x) => x === p.active),
    });
  },
  model: head,
  driver: async (p, observe) => {
    await capture(observe, "head", preload, ({ preloadHead }) =>
      preloadHead(state(p))
        .map(({ attributes: a }) => `${a.rel} ${a.as} ${a.href}`)
        .toSorted()
    );
  },
  ...comparison(
    "head",
    "six",
    "omitted eligible art",
    head({
      ...six,
      settings: false,
      guest: false,
      restore: false,
      hosting: false,
      intent: null,
    }).filter((hint) => !hint.includes("image"))
  ),
  check: (p, trace, expected) => {
    const actual = trace[0]?.value;

    if (
      canvases.has(p.active) &&
      !differs(
        "head",
        "head",
        actual,
        expected.filter((x) => x !== "prefetch script /sculpture.js")
      )
    ) {
      return pass;
    }

    return differs("head", "head", actual, expected) ?? pass;
  },
});

// Treat each subscription as an independent admission predicate, including
// the host who entered directly without hovering a link.
const entryStates = (p: Warm) => ({
  direct: p.hosting && p.intent === null,
  join: !p.hosting && p.intent === "join",
  restore: !p.hosting && p.restore && p.intent === "join",
  noEntry: !p.hosting && !p.restore && p.intent === "join",
  host: !p.hosting && p.intent === "host",
});

const intents = {
  direct: { hosting: true, intent: null },
  join: { hosting: false, intent: "join" },
  restore: { hosting: false, restore: true, intent: "join" },
  noEntry: { hosting: false, restore: false, intent: "join" },
  host: { hosting: false, intent: "host" },
  preview: { settings: true, guest: false, connected: true },
  guest: { settings: true, guest: true, connected: true },
  absent: { settings: true, guest: false, connected: false },
  shader: { active: "01", pool: ["49"], warmed: [], connected: true },
  current: { active: "49", warmed: ["49"], connected: true },
  hover: { active: "classic", pool: [], warmed: ["49"], connected: true },
  cold: {
    intent: null,
    hosting: false,
    settings: false,
    warmed: [],
    connected: false,
  },
} satisfies Record<string, Partial<Warm>>;

oracleProperty({
  id: "theme-warm",
  work: { ratio: 1.04 },
  owns: ["src/theme/preload.ts#warmSubscriptions"],
  law: {
    statement:
      "For every state warm the link on intent, invitation on hosting or host intent, preview on host settings interest with board, and shader on inactive 49 demand.",
    authority: `${decision}admit only the requested subscriptions.`,
    limits:
      "Observe loader calls per subscription and preview image requests, not network delivery.",
  },
  histories: histories(warm, intents),
  reached: (p) =>
    reach({
      ...entryStates(p),
      preview: p.settings && !p.guest && p.connected,
      guest: p.settings && p.guest && p.connected,
      absent: p.settings && !p.guest && !p.connected,
      shader: p.connected && p.active !== "49" && p.pool.includes("49"),
      current: p.connected && p.active === "49" && p.warmed.includes("49"),
      hover: p.connected && !members(p).has("49") && p.warmed.includes("49"),
      cold:
        !p.intent &&
        !p.hosting &&
        !p.settings &&
        !p.connected &&
        !p.warmed.length,
    }),
  model: (p: Warm) => {
    const keys = Object.entries({
      "warm-link": Boolean(p.intent),
      "warm-invitation": p.hosting || p.intent === "host",
      "warm-preview": p.connected && !p.guest && p.settings,
      "warm-shader49":
        !(p.connected && p.active === "49") &&
        (p.warmed.includes("49") || (p.connected && p.pool.includes("49"))),
    })
      .filter(([, on]) => on)
      .map(([key]) => key)
      .toSorted();

    return {
      keys,
      loads: keys
        .filter((key) => key !== "warm-preview")
        .map((key) => `${key}:${key}`),
      previews: p.connected && !p.guest && p.settings ? ["/themes.webp"] : [],
    };
  },
  driver: async (p, observe) => {
    await capture(
      observe,
      "warm",
      preload,
      async ({ warmSubscriptions, Preloads }) => {
        const loads: string[] = [];
        const keys: string[] = [];
        const previews: (string | undefined)[] = [];

        await Promise.all(
          warmSubscriptions(state(p)).map(async (sub) => {
            if (sub === false) {
              return;
            }

            await Effect.runPromise(
              sub.key === "warm-preview"
                ? Effect.gen(function* preview() {
                    const loading = yield* Stream.runDrain(sub.stream).pipe(
                      Effect.updateService(HtmlImages.Images, (images) => ({
                        load: (source) => {
                          previews.push(source.src);

                          return images.load(source);
                        },
                      })),
                      Effect.forkChild({ startImmediately: true })
                    );

                    const source = { src: "/themes.webp" };

                    yield* p.hosting
                      ? TestImages.load(source)
                      : TestImages.fail(source);
                    yield* Fiber.join(loading);
                  }).pipe(Effect.provide(TestImages.layer))
                : Stream.runDrain(sub.stream).pipe(
                    Effect.updateService(Preloads, (loaders) => {
                      const track =
                        (name: keyof typeof loaders) => async () => {
                          loads.push(`${sub.key}:${name}`);
                          await loaders[name]();
                        };

                      return {
                        "warm-link": track("warm-link"),
                        "warm-invitation": track("warm-invitation"),
                        "warm-shader49": track("warm-shader49"),
                      };
                    })
                  )
            );

            // Why: a key on a broken stream cannot warm anything.
            keys.push(sub.key);
          })
        );

        return { keys: keys.toSorted(), loads: loads.toSorted(), previews };
      }
    );
  },
  ...comparison("warm", "direct", "missing direct invitation", {
    keys: [],
    loads: [],
    previews: [],
  }),
});

// Membership is finite: cover every subscription identity once.
const classes = catalog.map((theme) => ({ theme }));

oracleProperty({
  id: "theme-inventory",
  owns: ["src/theme/styles.ts", "src/theme/surface.ts#themeSubscription"],
  law: {
    statement:
      "For every catalog ID the five Anime, seven Story, eight depth and two sculpture designs give exactly ten dimensional themes; only numbered designs subscribe, each separately.",
    authority: `README.md opening and ${guide} design tables; ${decision}distinct lifecycle keys per numbered theme.`,
    limits:
      "Checks membership and identity, not loaded CSS or running streams.",
  },
  histories: { enumerated: classes, states: catalog },
  label: (p) => p.theme,
  reached: (p) => [p.theme],
  model: (p: (typeof classes)[number]) => ({
    numbered,
    anime,
    depth,
    story,
    sculpture,
    three,
    distinct: numbered.length,
    classic: false,
    absent: false,
    subscribed: p.theme !== "classic",
  }),
  driver: async (p, observe) => {
    await capture(
      observe,
      "inventory",
      inventory,
      ({
        dimensional,
        hasDepth,
        hasSculpture,
        hasStory,
        isAnime,
        numberedThemes,
        themeSubscription,
      }) => ({
        numbered: numberedThemes,
        anime: Theme.literals.filter(isAnime),
        depth: Theme.literals.filter(hasDepth),
        story: Theme.literals.filter(hasStory),
        sculpture: Theme.literals.filter(hasSculpture),
        three: Theme.literals.filter(dimensional),
        distinct: new Set(
          Theme.literals.flatMap((t) => {
            const s = themeSubscription(t);

            return s === false ? [] : [s.key];
          })
        ).size,
        classic: Boolean(themeSubscription("classic")),
        absent: Boolean(themeSubscription(undefined)),
        subscribed: Boolean(themeSubscription(p.theme)),
      })
    );
  },
  ...comparison("inventory", { enumerated: "61" }, "missing Anime row", {
    numbered,
    depth,
    story,
    sculpture,
    three,
    distinct: numbered.length,
    classic: false,
    absent: false,
    subscribed: true,
    anime: [],
  }),
});

// Build both neighbors of every milestone, plus an arbitrary jump. Count
// crossed score gates in integer units; no ratio is used to decide a beat.
const round = fc.record({
  target: fc.integer({ min: 0, max: 10_000 }),
  jump: fc.integer({ min: 0, max: 30_000 }),
});

const rounds = {
  opening: { target: 0 },
  single: { target: 1 },
  exact: { target: 10 },
  odd: { target: 19 },
};

const scores = ({ target, jump }: Sample<typeof round>) =>
  [
    ...new Set([
      0,
      1,
      jump,
      ...[1, 2, 3].flatMap((n) => {
        const at = Math.ceil((n * target) / 2);

        return [Math.max(0, at - 1), at, at + 1];
      }),
    ]),
  ].toSorted((a, b) => a - b);

// Only the final floating operation differs between the two formulations.
const precision = (x: number) => Number(x.toFixed(12));

oracleProperty({
  id: "theme-milestones",
  owns: ["src/theme/scene.ts#scene"],
  law: {
    statement:
      "For every nonnegative score sequence sorted by score, beat, charge and story never decrease: first score, 50%, 100%, 150% each advance beat, charge fills at goal and story at bonus; zero target stays opening.",
    authority: `${guide} Anime; README.md opening, Story score thresholds; ${decision}charge fills at goal and story at bonus.`,
    limits:
      "Targets 0–10000 and scores 0–30000 with 12 decimal places for fractions. Negative score progress is not specified.",
  },
  histories: histories(round, rounds),
  reached: ({ target }) =>
    reach({
      opening: target === 0,
      single: target === 1,
      exact: target > 0 && target % 2 === 0,
      odd: target > 1 && target % 2 === 1,
    }),
  model: (p: Sample<typeof round>) =>
    scores(p).map((x) =>
      p.target
        ? {
            beat: [2, p.target, 2 * p.target, 3 * p.target].filter(
              (gate) => 2 * x >= gate
            ).length,
            charge: precision(Math.min(x, p.target) / p.target),
            story: precision(Math.min(2 * x, 3 * p.target) / (3 * p.target)),
          }
        : { beat: 0, charge: 0, story: 0 }
    ),
  driver: async (p, observe) => {
    await capture(observe, "milestones", milestones, ({ scene, Scene }) =>
      scores(p).map((score) => {
        const f = Schema.decodeSync(Scene, {
          onExcessProperty: "error",
        })(scene({ score, target: p.target }));

        return {
          beat: f.beat,
          charge: precision(f.charge),
          story: precision(f.story),
        };
      })
    );
  },
  ...comparison("milestones", "exact", "bonus never advances", [
    { beat: 3, charge: 1, story: 1 },
  ]),
});

// HtmlScene exercises actual host admission and the room's singleton wire
// normalization. Read the command before resolving it to settle the scene.
const pick = fc.record({
  ...selection,
  click: fc.constantFrom(...catalog, "all", "clear"),
});

type PickPlan = Sample<typeof pick>;

const alternatives = (p: PickPlan) => [
  ...new Set([...p.pool, ...catalog].filter((theme) => theme !== p.active)),
];

const picks = {
  last: ({ active }) => ({ pool: [], click: active }),
  add: (p) => ({ pool: [], click: alternatives(p)[0] ?? "classic" }),
  remove: (p) => {
    const pool = alternatives(p).slice(0, 2);

    return { pool, click: pool[0] ?? "classic" };
  },
  fallback: (p) => ({ pool: alternatives(p).slice(0, 2), click: p.active }),
  singleton: (p) => ({ pool: alternatives(p).slice(0, 1), click: p.active }),
  all: { pool: [], click: "all" },
  clear: { pool: [...catalog], click: "clear" },
} satisfies Record<
  string,
  Partial<PickPlan> | ((p: PickPlan) => Partial<PickPlan>)
>;

const pickLabel = (
  click: PickPlan["click"],
  labels: readonly Locator.Node[]
) => {
  if (click === "all") {
    return "Select all";
  }

  if (click === "clear") {
    return "Clear";
  }

  return labels[catalog.indexOf(click)]?.attrs?.["aria-label"];
};

const button = (name: string) => HtmlLocator.role("button", { name });

const open = Effect.fnUntraced(function* openPicker(
  p: Selection,
  Game: typeof Room.Game
) {
  const host = yield* HtmlScene.make(Game, props);
  host
    .loaded(
      "room",
      Signal.Board({
        code: Code.make("ABCD"),
        board: room(p),
        player: null,
        time: 0,
      })
    )
    .click(button("Settings"));

  return host;
});

const SentTheme = Schema.Struct({ action: Command.cases.SetTheme });

const choose = (p: PickPlan) => {
  const before = members(p);

  if (p.click === "all") {
    return [...catalog];
  }

  if (p.click === "clear") {
    return [p.active];
  }

  const after = catalog.filter((t) => before.has(t) !== (p.click === t));

  return after.length ? after : [p.active];
};

const toggle = (p: PickPlan) => {
  const after = choose(p);
  const before = members(p);
  const added = after.find((t) => !before.has(t));
  const remaining = after.includes(p.active) ? p.active : after[0];
  const theme = p.click !== "all" && added ? added : remaining;

  if (before.size === after.length) {
    return [];
  }

  return [{ theme, themes: after.length > 1 ? after : undefined }];
};

oracleProperty({
  id: "theme-toggle",
  work: { ratio: 1 },
  owns: ["src/theme/picker.ts"],
  law: {
    statement:
      "For every host choice toggle membership in catalog order, activate additions, replace removed active with first survivor, preserve the last member, select all or clear to active.",
    authority: `${guide} Playing a theme; ${decision}toggle membership without removing the last theme.`,
    limits:
      "One press from an arbitrary board, not command delivery or server acceptance. Unavailable bulk actions are checked for absence.",
  },
  histories: histories(pick, picks, 30),
  reached: (p) => {
    const pool = members(p);
    const { click } = p;

    if (click === "all" || click === "clear") {
      return [click];
    }

    return reach({
      last: pool.size === 1 && click === p.active,
      add: !pool.has(click),
      remove: pool.has(click) && click !== p.active,
      fallback: click === p.active && pool.size > 2,
      singleton: click === p.active && pool.size === 2,
    });
  },
  model: toggle,
  driver: async (p, observe) => {
    await capture(
      observe,
      "toggle",
      app,
      async ({ Game }) =>
        await Effect.runPromise(
          Effect.scoped(
            Effect.gen(function* press() {
              const host = yield* open(p, Game);
              const labels = Locator.className("swatch").all(host.root);
              const label = pickLabel(p.click, labels);

              if (label === undefined || label === "") {
                return "missing label";
              }

              const target = button(label);

              if (!target.all(host.root).length) {
                return p.click === "all" || p.click === "clear"
                  ? []
                  : "missing swatch";
              }

              host.click(target);

              const actions = host.pending.map(
                ({ command }) =>
                  Schema.decodeUnknownSync(SentTheme)(command.args).action
              );

              for (const action of actions) {
                host.resolve(Send, Sent.Sent({ id: action.id, ok: true }));
              }

              return actions.map(({ theme, themes }) => ({ theme, themes }));
            })
          )
        )
    );
  },
  ...comparison("toggle", "fallback", "omitted fallback command", []),
});

// The blank cell belongs at the end of row four, not after Anime. The
// coordinate table describes sheet layout independently of index arithmetic.
const titles = [
  "Classic",
  "Grand Prix",
  "Synthwave",
  "Night Circuit",
  "Pixel Roadtrip",
  "Desert Highway",
  "Parlor Table",
  "Grand Tour",
  "Cosmic Drift",
  "Beat Machine",
  "Vault Heist",
  "Cloud Citadel",
  "Arcane Library",
  "Punk Zine",
  "Desktop '95",
  "Mochi Kittens",
  "Jolly Kraken",
  "Lantern Express",
  "Vertigo",
  "Kaiju Siege",
  "Subway Exorcist",
  "Kitsune Shrine",
  "Beam Clash",
  "Starfighter",
] as const;

const title = (t: ThemeData) => titles[catalog.indexOf(t)];

const sprite = [
  ["classic", "01", "02", "04", "05"],
  ["07", "14", "17", "18", "20"],
  ["22", "26", "27", "32", "33"],
  ["37", "40", "41", "49"],
  anime,
] as const;

const offsets = ["0%", "25%", "50%", "75%", "100%"];

const layout = (p: Selection) => ({
  heading: "Room theme",
  labelled: true,
  summary:
    members(p).size === 1
      ? `${title(p.active)} · Pick more to shuffle each round`
      : `${members(p).size} themes · Shuffles each round · Now: ${title(p.active)}`,
  selectAll: members(p).size < catalog.length,
  clear: members(p).size > 1,
  swatches: sprite.flatMap((row, y) =>
    row.map((t, x) => ({
      name: title(t),
      label: title(t),
      now: members(p).size > 1 && t === p.active ? "Now" : "",
      position: `${offsets[x]} ${offsets[y]}`,
      size: "500% 500%",
      pressed: String(members(p).has(t)),
      active: String(members(p).size > 1 && t === p.active),
      depth: three.includes(t),
    }))
  ),
});

const grids = {
  solo: { pool: [] },
  full: { pool: [...catalog] },
} satisfies Record<string, Partial<Selection>>;

oracleProperty({
  id: "theme-grid",
  owns: ["src/theme/picker.ts"],
  law: {
    statement:
      "For every host board name the active theme and explain the shuffle, show named selected, current (Now) and dimensional swatches on a 5×5 sheet with Anime occupying row five and Classic first.",
    authority: `${guide} Playing a theme; ${decision}five-column sheet positions and active badges.`,
    limits: "Inline styles and accessibility state, not pixels.",
  },
  histories: histories(fc.record(selection), grids, 25),
  reached: (p) =>
    reach({
      solo: members(p).size === 1,
      full: members(p).size === catalog.length,
    }),
  model: layout,
  driver: async (p, observe) => {
    await capture(
      observe,
      "grid",
      app,
      async ({ Game }) =>
        await Effect.runPromise(
          Effect.scoped(
            Effect.gen(function* inspect() {
              const host = yield* open(p, Game);

              return {
                heading: Locator.textOf(
                  host.get(Locator.attr("id", "settings-title"))
                ),
                labelled:
                  host.get(Locator.tag("dialog")).attrs?.["aria-labelledby"] ===
                  "settings-title",
                summary: Locator.textOf(
                  Locator.query(
                    host.get(Locator.tag("dialog")),
                    Locator.attr("aria-live", "polite")
                  ) ?? {}
                ),
                selectAll: Boolean(button("Select all").all(host.root).length),
                clear: Boolean(button("Clear").all(host.root).length),
                swatches: Locator.className("swatch")
                  .all(host.root)
                  .map((node) => {
                    const sample = Locator.query(
                      node,
                      Locator.className("sample")
                    );

                    const css = parseStyle(sample?.attrs?.["style"]);

                    return {
                      name: Locator.textOf(
                        Locator.query(node, Locator.className("theme-name")) ??
                          {}
                      ),
                      label: node.attrs?.["aria-label"],
                      now: Locator.textOf(
                        Locator.query(node, Locator.className("now-badge")) ??
                          {}
                      ),
                      position: css.get("background-position"),
                      size: css.get("background-size"),
                      pressed: node.attrs?.["aria-pressed"],
                      active: node.attrs?.["data-active"],
                      depth: Boolean(
                        Locator.query(node, Locator.className("depth-badge"))
                      ),
                    };
                  }),
              };
            })
          )
        )
    );
  },
  ...comparison("grid", "solo", "empty preview sheet", {
    selectAll: true,
    clear: false,
    swatches: [],
  }),
});

// The screen owns the recorded effects; present owns release until its fiber
// is interrupted. Starting immediately runs synchronous acquisition up to
// the deferred import or Effect.never. Interrupt before resolving to expose
// stale mounts, or after resolution to expose wrong release order.
// The renderer, interruption point and availability are all finite.
const screens = numbered.flatMap((theme) =>
  [false, true].flatMap((early) =>
    [false, true].map((available) => ({ theme, early, available }))
  )
);

type Show = (typeof screens)[number];

const screenLabel = ({ theme, early, available }: Show) => {
  if (!canvases.has(theme)) {
    return `${theme}: early ${early}, available ${available}`;
  }

  const phase = early ? ["late null", "late"] : ["fallback", "canvas"];

  return `${phase[Number(available)]} ${theme}`;
};

const motion = new Set<ThemeData>([...solid, ...flat, ...story]);

const lifecycle = ({ theme, early, available }: Show) => {
  const sheet = `sheet ${theme}`;
  const loading = canvases.has(theme);
  const attached = motion.has(theme) ? [sheet, "motion"] : [sheet];
  const start = loading ? [sheet, "load"] : attached;
  const renderer = available ? `canvas ${Number(theme)}` : "motion";
  const mounted = loading && !early ? [...start, renderer] : start;

  const releases = mounted
    .filter((x) => x !== "load")
    .toReversed()
    .map((x) => `end ${x}`);

  return {
    start,
    mounted,
    closed: [...mounted, ...releases],
    interrupted: true,
  };
};

const screenRun = Effect.fnUntraced(function* mount(
  p: Show,
  { Screen, themeSubscription }: typeof Surface
) {
  const events: string[] = [];

  const record = (event: string) => {
    events.push(event);

    return () => {
      events.push(`end ${event}`);
    };
  };

  const gate = yield* Deferred.make<undefined>();

  const screen = {
    attach: (t: string) => record(`sheet ${t}`),
    animate: () => record("motion"),
    load: Effect.gen(function* load() {
      events.push("load");
      yield* Deferred.await(gate);

      return p.available ? (n: number) => record(`canvas ${n}`) : null;
    }),
  };

  const subscription = themeSubscription(p.theme);

  if (subscription === false) {
    return { missing: p.theme };
  }

  const fiber = yield* Stream.runDrain(subscription.stream).pipe(
    Effect.provideService(Screen, screen),
    Effect.forkChild({ startImmediately: true })
  );

  const start = [...events];

  if (!p.early) {
    yield* Deferred.succeed(gate, undefined);
    yield* Effect.yieldNow;
  }

  const mounted = [...events];
  yield* Fiber.interrupt(fiber);
  yield* Deferred.succeed(gate, undefined);
  const exit = yield* Fiber.await(fiber);

  return {
    start,
    mounted,
    closed: events,
    interrupted: Exit.hasInterrupts(exit),
  };
});

oracleProperty({
  id: "theme-presentation",
  owns: ["src/theme/surface.ts"],
  law: {
    statement:
      "For every numbered theme hold the sheet until interruption; plain needs no renderer, flat interactive, solid and Story need motion, sculptures await canvas or fall back to motion on null. Never mount after interruption; release once in reverse order.",
    authority: `${guide} Playing a theme and 21-40; ${decision}never mount after interruption; plain versus animated matrix and null fallback.`,
    limits:
      "Deferred import before or after cancellation; no browser event handling, network or GPU execution.",
  },
  histories: {
    enumerated: screens,
    states: screens.map(screenLabel),
  },
  label: screenLabel,
  reached: (p) => [screenLabel(p)],
  model: lifecycle,
  driver: async (p, observe) => {
    await capture(
      observe,
      "screen",
      surface,
      async (api) => await Effect.runPromise(screenRun(p, api))
    );
  },
  ...comparison(
    "screen",
    { enumerated: "canvas 37" },
    "sheet released before canvas",
    {
      ...lifecycle({ theme: "37", early: false, available: true }),
      closed: [
        "sheet 37",
        "load",
        "canvas 37",
        "end sheet 37",
        "end canvas 37",
      ],
    }
  ),
});

// Vertigo makes both pointer and focus intent visible at the public
// subscription boundary. A queued host action must leave every choice
// focusable but disabled, without disabling escape from the dialog.
const interaction = fc.record({
  ...selection,
  event: fc.constantFrom("pointerenter", "focus"),
  cancel: fc.boolean(),
});

type Interaction = Sample<typeof interaction>;

const withoutShader = (base: Interaction) => ({
  active: base.active === "49" ? "classic" : base.active,
  pool: base.pool.filter((theme) => theme !== "49"),
});

const interactions = {
  pointer: (p) => ({
    ...withoutShader(p),
    event: "pointerenter",
    cancel: false,
  }),
  keyboard: (p) => ({ ...withoutShader(p), event: "focus", cancel: true }),
  alreadyWarm: { active: "61", pool: ["49"], event: "focus" },
  activeShader: { active: "49", pool: [], event: "pointerenter" },
  everything: { pool: [...catalog], cancel: false },
} satisfies Record<
  string,
  Partial<Interaction> | ((p: Interaction) => Partial<Interaction>)
>;

const access = (pending: boolean) => ({ focusable: true, disabled: pending });

const controls = (p: Selection, pending: boolean) => ({
  swatches: catalog.map(() => access(pending)),
  all: members(p).size < catalog.length ? access(pending) : null,
  clear: members(p).size > 1 ? access(pending) : null,
  done: access(false),
});

const availability = (node: Locator.Node | undefined) => {
  if (!node) {
    return null;
  }

  return {
    focusable:
      node.attrs?.["disabled"] === undefined &&
      node.attrs?.["tabindex"] !== "-1",
    disabled: node.attrs?.["aria-disabled"] === "true",
  };
};

const buttons = (root: Locator.Node) => ({
  swatches: Locator.className("swatch").all(root).map(availability),
  all: availability(Locator.query(root, button("Select all"))),
  clear: availability(Locator.query(root, button("Clear"))),
  done: availability(Locator.query(root, button("Done"))),
});

const interactionModel = (p: Interaction) => ({
  before: p.active !== "49" && members(p).has("49"),
  after: p.active !== "49",
  ready: controls(p, false),
  pending: controls(p, true),
  closed: true,
});

oracleProperty({
  id: "theme-controls",
  owns: ["src/theme/picker.ts"],
  law: {
    statement:
      "For every host selection, focus or pointer entry warms inactive Vertigo. During a pending change, choices remain focusable but disabled; Done and dialog cancellation close settings.",
    authority: `README.md Settings and Done; ${decision}observe keyboard and pointer warming and pending picker controls.`,
    limits:
      "Checks warm intent via shader subscription, not actual import. Dialog cancellation is the host event, not a browser key simulation.",
  },
  histories: histories(interaction, interactions, 25),
  reached: (p) =>
    reach({
      pointer: p.event === "pointerenter" && !p.cancel && !members(p).has("49"),
      keyboard: p.event === "focus" && p.cancel && !members(p).has("49"),
      alreadyWarm: p.active !== "49" && members(p).has("49"),
      activeShader: p.active === "49",
      everything: members(p).size === catalog.length,
    }),
  model: interactionModel,
  driver: async (p, observe) => {
    await capture(
      observe,
      "controls",
      app,
      async ({ Game }) =>
        await Effect.runPromise(
          Effect.scoped(
            Effect.gen(function* interact() {
              const host = yield* open(p, Game);
              const before = host.subscriptions.includes("warm-shader49");
              host.fire(button("Vertigo"), p.event);
              const after = host.subscriptions.includes("warm-shader49");
              const ready = buttons(host.root);
              // A different ID always changes the pool, even with every theme selected.
              host.click(
                button(p.active === "classic" ? "Grand Prix" : "Classic")
              );
              const pending = buttons(host.root);

              if (p.cancel) {
                host.fire(Locator.tag("dialog"), "cancel");
              } else {
                host.click(button("Done"));
              }

              const closed = !host.query(Locator.tag("dialog"));

              for (const { command } of host.pending) {
                const { action } = yield* Schema.decodeUnknownEffect(SentTheme)(
                  command.args
                );

                host.resolve(Send, Sent.Sent({ id: action.id, ok: true }));
              }

              return { before, after, ready, pending, closed };
            })
          )
        )
    );
  },
  ...comparison("controls", "keyboard", "cancel leaves picker open", {
    ...interactionModel({
      active: "37",
      pool: ["40"],
      event: "focus",
      cancel: true,
    }),
    closed: false,
  }),
});

// A restored phone and a host must each draw the current score from the
// first frame. Neither can depend on observing the previous score or theme.
// The CSS consumes the room attributes, slot counts and decorative layers.
const painted = fc.record({
  theme: id,
  phone: fc.boolean(),
  milestone: fc.constantFrom(0, 1, 2, 3, 4),
});

type Painted = Sample<typeof painted>;

const paintings = {
  perspective: { theme: "22", phone: true },
  flat: { theme: "33", phone: false },
  story: { theme: "41", milestone: 2 },
  illustrated: { theme: "63", phone: true },
  bonus: { theme: "65", milestone: 4 },
} satisfies Record<string, Partial<Painted>>;

const progress = [
  { score: 0, charge: 0, story: 0 },
  { score: 3, charge: 0.25, story: 1 / 6 },
  { score: 6, charge: 0.5, story: 1 / 3 },
  { score: 12, charge: 1, story: 2 / 3 },
  { score: 18, charge: 1, story: 1 },
] as const;

const drawing = ({ theme, phone, milestone }: Painted) => {
  const current = progress[milestone];
  const layered = story.some((t) => t === theme);
  const solidTile = depth.includes(theme) ? 5 : 0;

  return {
    theme,
    settings: !phone,
    phone,
    scene: String(milestone),
    total: "3",
    found: milestone ? "1" : "0",
    charge: current.charge,
    story: precision(current.story),
    score: current.score,
    tiles: [solidTile, solidTile, solidTile],
    layers: layered ? 6 : 0,
  };
};

const decoration = (element: Locator.Node | undefined) => {
  if (!element) {
    return 0;
  }

  return element.attrs?.["aria-hidden"] === "true"
    ? element.children?.filter((node) => node.tag === "i").length
    : -1;
};

const render = Effect.fnUntraced(function* paint(
  p: Painted,
  Game: typeof Room.Game
) {
  const host = yield* HtmlScene.make(Game, props);
  const { score } = progress[p.milestone];
  const hidden = { word: null, finder: null, length: 3, points: 0 };

  host.loaded(
    "room",
    Signal.Board({
      player: p.phone ? "June" : null,
      code: Code.make("ABCD"),
      time: 0,
      board: Snapshot.make({
        ...board,
        round: "day.1",
        level: 1,
        phase: "Playing",
        theme: p.theme,
        score,
        target: 12,
        end: 90_000,
        tiles: Array.from("TEA", (face, index) => ({
          id: index,
          face,
          value: 1,
          decoy: false,
        })),
        slots: [
          score
            ? { word: "TEA", finder: "June", points: score, length: 3 }
            : hidden,
          hidden,
          hidden,
        ],
      }),
    })
  );

  const root = host.get(Locator.className("room"));
  const style = parseStyle(root.attrs?.["style"]);

  return {
    theme: root.attrs?.["data-theme"],
    settings: Boolean(host.query(button("Settings"))),
    phone: Boolean(host.query(HtmlLocator.label("Your guess"))),
    scene: root.attrs?.["data-scene"],
    total: root.attrs?.["data-total"],
    found: root.attrs?.["data-found"],
    charge: Number(style.get("--charge")),
    story: precision(Number(style.get("--story"))),
    score: Number(style.get("--score")),
    tiles: Locator.className("tile")
      .all(root)
      .map((tile) =>
        decoration(Locator.query(tile, Locator.className("prism")))
      ),
    layers: decoration(Locator.query(root, Locator.className("story-art"))),
  };
});

oracleProperty({
  id: "theme-render",
  owns: [
    "src/theme/picker.ts#prism",
    "src/theme/scene.ts#stage",
    "src/room/app.ts#view",
  ],
  law: {
    statement:
      "For every restored host or phone, draw the current score milestone, slot counts and theme on the first playing frame, with five extra faces per depth tile and hidden Story artwork only on Story themes.",
    authority: `${guide} 21-40, 41-60 and Anime; artwork/experiments/anime.css Story layers.`,
    limits:
      "Three tiles, three slots, five representative scores at target twelve. View attributes, not CSS painting.",
  },
  histories: histories(painted, paintings, 25),
  reached: (p) =>
    reach({
      perspective: depth.includes(p.theme) && p.phone,
      flat: flat.some((x) => x === p.theme) && !p.phone,
      story: story.some((x) => x === p.theme) && !illustrated.has(p.theme),
      illustrated: illustrated.has(p.theme) && p.phone,
      bonus: p.milestone === 4,
    }),
  model: drawing,
  driver: async (p, observe) => {
    await capture(
      observe,
      "render",
      app,
      async ({ Game }) =>
        await Effect.runPromise(Effect.scoped(render(p, Game)))
    );
  },
  ...comparison("render", "bonus", "restored scene stuck at opening", {
    ...drawing({ ...paintings.bonus, phone: false }),
    scene: "0",
  }),
});
