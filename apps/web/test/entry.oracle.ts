/**
 * Entry canonicalizes a room, retains preload intent and admits one launch.
 * This oracle owns src/home/entry.ts at helper return and src/home/landing.ts
 * at Story initialization and after every message.
 *
 * ```ts
 * normalizeCode(" abCd\t") // → "ABCD"
 * warmEntry("host","join") // → "host"
 * validateJoin({code:"ping", name:"!", joining:true}) // → Invalid for code
 * validateJoin({code:"abcd", name:" 李 ", joining:true}) // → Ready with ABCD and 李
 * Story.start(Landing,{code:""}).send(HomeMsg.Host()).send(HomeMsg.Host()) // → one Host
 * ```
 *
 * Why recheck the room on the nickname screen? A supplied room can skip
 * the first screen. Even two bad fields must point to the room error,
 * not ask the player to fix a name for the health actor.
 *
 * For every room input remove outer whitespace and uppercase without
 * repairing interior characters. For every pair of intents the stronger
 * wins: cold < join < host. For every submission the room gate admits
 * four ASCII letters except PING (README room entry and health endpoint).
 * Only after requesting a name may it accept a trimmed protocol Nickname:
 * 1–16 Unicode code points, first a letter or number, then letters, numbers,
 * ASCII spaces, underscores or hyphens. A supplementary letter costs one.
 *
 * For every Landing history the first Host or ready Join launches once;
 * further submits cannot launch while connecting. Before launch Help flips
 * on each press, Back returns to empty code entry, and Back or editing
 * either field clears Invalid feedback.
 *
 * Character membership and intent rank predict from inputs alone. Forced
 * retries and double clicks mix with generated edits. Compare Story model
 * fields and outstanding parent events at every prefix: a connecting flag
 * alone cannot distinguish two launches from one.
 *
 * HtmlScene checks the host button gives way to Connecting. Selected
 * streams are drained once per key, not tested for network delivery. Feedback is
 * distinguished by field, not exact copy. Back may clear or retain the draft;
 * after launch, further draft edits are outside the form's contract.
 * Join intent selects room and link; host adds invitation. Story reports
 * these keys; the driver starts their imports separately. At launch feedback must be empty:
 * Host discards the draft and Ready commits its canonical room and name.
 */
import { differs, oracleProperty, pass } from "@tanstack/oracles";
import type { Observation } from "@tanstack/oracles";
import { Effect, Predicate, Schema, Stream } from "effect";
import { HtmlLocator, HtmlScene } from "effect/ui/html/testing";
import { Locator, Story } from "effect/ui/testing";
import * as fc from "fast-check";

import { loadSubject } from "./load-subject.ts";

const entryModule = await loadSubject(import("#home/entry"));
const landingModule = await loadSubject(import("#home/landing"));

// A failed call is a missing public result. Keep the preceding checkpoints
// so the law reports the first difference. Invalid oracle data is a test bug.
type Observe = (checkpoint: string, value: Observation["value"]) => void;

const drive =
  <Plan>(run: (plan: Plan, observe: Observe) => void) =>
  (plan: Plan, observe: Observe) => {
    try {
      run(plan, observe);
    } catch (error) {
      if (Predicate.isError(error) && error.name === "OracleDataError") {
        throw error;
      }

      observe("driver exception", { error: String(error) });
    }
  };

const decision =
  "Decision by Ryan Callahan (GitHub RyanCallahan312), 2026-12-15: ";

const campaign = { fixedSeeds: [2909], runs: 100 };
const text = fc.string({ unit: "binary", maxLength: 32 });

const codeInput = fc.oneof(
  text,
  fc.constantFrom(
    "",
    "abcd",
    " AbCd\t",
    "ping",
    "AB1D",
    "ßab",
    "ABC",
    "ABCDE",
    "A BC"
  )
);

const nameInput = fc.oneof(
  text,
  fc.constantFrom(
    "",
    "June",
    " 李 ",
    "𐐀".repeat(16),
    "A".repeat(17),
    "A_ 2-三",
    "!"
  )
);

const verdict = (
  law: string,
  trace: readonly Observation[],
  expected: Observation["value"]
) => differs("return", law, trace[0]?.value, expected) ?? pass;

const chars = (value: string) => Array.from(value, (char) => char);

const when = (condition: boolean, label: string) => (condition ? [label] : []);

const canonical = (raw: string) =>
  raw.replaceAll(/^\s+|\s+$/gu, "").toUpperCase();

// A case expansion can change eligibility. Count letters only afterwards.
oracleProperty({
  id: "entry-canonical",
  owns: ["src/home/entry.ts#normalizeCode"],
  law: {
    statement: "For every room input uppercase without outer whitespace.",
    authority: `${decision}trim outer whitespace and uppercase the room code.`,
    limits: "Up to 32 Unicode scalars; locale-independent casing.",
  },
  histories: {
    ...campaign,
    arbitrary: codeInput,
    states: ["padded", "internal"],
    measured: ["expansion"],
    constructed: [
      {
        name: "both margins",
        enters: ["padded"],
        build: (raw) => ` ${chars(raw).slice(0, 12).join("")}a\t`,
      },
      {
        name: "middle space",
        enters: ["internal"],
        build: (raw) => `a bc${chars(raw).slice(0, 28).join("")}`,
      },
    ],
  },
  reached: (raw) => [
    ...when(/^\s|\s$/u.test(raw), "padded"),
    ...when(/\S\s+\S/u.test(raw), "internal"),
    ...when(raw.toUpperCase().length > raw.length, "expansion"),
  ],
  model: canonical,
  driver: drive<string>((raw, observe) => {
    const { normalizeCode } = entryModule();
    observe("return", normalizeCode(raw));
  }),
  check: (_, trace, expected) => verdict("canonical", trace, expected),
  calibrations: [
    {
      name: "leave margins",
      law: "canonical",
      history: { constructed: "both margins" },
      corrupt: (_, raw) => [{ checkpoint: "return", value: raw.toUpperCase() }],
    },
  ],
});

const intents = [null, "join", "host"] as const;

// The entire two-step intent domain fits in six rows.
const edges = intents.flatMap((current) =>
  (["join", "host"] as const).map((next) => ({ current, next }))
);

type Draw<A> = A extends fc.Arbitrary<infer T> ? T : never;

type Pair = (typeof edges)[number];

const strongest = ({ current, next }: Pair) =>
  intents[Math.max(intents.indexOf(current), intents.indexOf(next))] ?? null;

const edge = ({ current, next }: Pair) => `${current ?? "cold"} to ${next}`;

// Last-write-wins and first-write-wins fail on opposite edges.
oracleProperty({
  id: "entry-intent",
  owns: ["src/home/entry.ts#warmEntry"],
  law: {
    statement:
      "For every intent pair retain the maximum under cold < join < host.",
    authority: `${decision}host intent outranks join, which outranks cold.`,
    limits: "Intent, not delivery of lazy modules.",
  },
  histories: {
    enumerated: edges,
    states: edges.map(edge),
    measured: ["repeat"],
  },
  label: edge,
  reached: (p) => [edge(p), ...when(p.current === p.next, "repeat")],
  model: strongest,
  driver: drive<Pair>(({ current, next }, observe) => {
    const { warmEntry } = entryModule();
    observe("return", warmEntry(current, next));
  }),
  check: (_, trace, expected) => verdict("intent", trace, expected),
  calibrations: [
    {
      name: "last intent wins",
      law: "intent",
      history: { enumerated: "host to join" },
      corrupt: (_, p) => [{ checkpoint: "return", value: p.next }],
    },
  ],
});

const submission = fc.record({
  code: codeInput,
  name: nameInput,
  joining: fc.boolean(),
});

type Submission = Draw<typeof submission>;

// Separate cardinality from membership; no runtime wire schema in the model.
const room = (code: string) =>
  code.length === 4 &&
  code !== "PING" &&
  chars(code).every((c) => c >= "A" && c <= "Z");

const nickname = (name: string) => {
  const points = chars(name);

  return (
    points.length >= 1 &&
    points.length <= 16 &&
    points.every(
      (c, i) => /[\p{L}\p{N}]/u.test(c) || (i > 0 && " _-".includes(c))
    )
  );
};

const gate = ({ code: raw, name: draft, joining }: Submission) => {
  const code = canonical(raw);
  const name = draft.trim();

  if (!room(code)) {
    return { kind: "Invalid", feedback: "code" };
  }

  if (!joining) {
    return { kind: "NeedName", code };
  }

  return nickname(name)
    ? { kind: "Ready", code, name }
    : { kind: "Invalid", feedback: "name" };
};

const field = (message: string) => {
  if (message === "") {
    return "";
  }

  if (/four letters|room code/iu.test(message)) {
    return "code";
  }

  return /nickname|letters or numbers/iu.test(message) ? "name" : "unknown";
};

// A legal payload must survive its public codec, not only a direct JS call.
// Decode plain data so a field missing from a schema cannot silently disappear.
const strict = { onExcessProperty: "error" } as const;

const withDecoded = <T extends object>(raw: T, decoded: T = raw) => ({
  ...raw,
  decoded,
});

// Leave the irrelevant field generated to vary competing errors.
const boundaries = [
  { state: "reserved before request", code: "PING", joining: false },
  {
    state: "reserved with valid name",
    code: "PING",
    joining: true,
    name: "June",
  },
  { state: "expanded room", code: "ßab", joining: true, name: "June" },
  { state: "leading hyphen", name: "-June" },
  { state: "combining mark", name: "e\u0301" },
  { state: "reserved before name", code: " ping ", name: "!", joining: true },
  { state: "short room", code: "abc", joining: false },
  { state: "long room", code: "abcde", joining: true },
  { state: "nonletter", code: "ab1d", joining: true },
  { state: "ask first", code: " abcd ", joining: false },
  { state: "empty", name: "\t " },
  { state: "one", name: "\n李 " },
  { state: "sixteen", name: ` ${"𐐀".repeat(16)}\t` },
  { state: "seventeen", name: "１".repeat(17) },
  { state: "separators", name: "Ⅲ_ 三-2" },
  { state: "bad first", name: "_a" },
  { state: "internal tab", name: "a\tb" },
  { state: "symbol", name: "a🙂" },
];

const boundaryInput = (b: (typeof boundaries)[number], base: Submission) => ({
  code: b.code ?? (room(canonical(base.code)) ? base.code : "ABCD"),
  joining: b.joining ?? true,
  name: b.name ?? base.name,
});

oracleProperty({
  id: "entry-gates",
  owns: ["src/home/entry.ts"],
  law: {
    statement:
      "For every submission reject malformed or reserved rooms first, then request a name or admit exactly trimmed protocol nicknames with canonical code.",
    authority: `README.md room entry and /health; core protocol/wire Code and Nickname; ${decision}validate code before nickname.`,
    limits: "32 Unicode scalars per field; feedback classified by field.",
  },
  histories: {
    ...campaign,
    arbitrary: submission,
    states: boundaries.map((b) => b.state),
    measured: ["ready"],
    constructed: boundaries.map((b) => ({
      name: b.state,
      enters: [b.state],
      build: (base: Submission) => boundaryInput(b, base),
    })),
  },
  reached: (plan, _, expected) => {
    const code = canonical(plan.code);
    const name = plan.name.trim();
    const naming = room(code) && plan.joining;
    const reserved = code === "PING";

    return [
      ...when(reserved && !plan.joining, "reserved before request"),
      ...when(
        reserved && plan.joining && nickname(name),
        "reserved with valid name"
      ),
      ...when(
        reserved && plan.joining && !nickname(name),
        "reserved before name"
      ),
      ...when(
        room(code) && code.length > plan.code.trim().length,
        "expanded room"
      ),
      ...when(code.length < 4, "short room"),
      ...when(code.length > 4, "long room"),
      ...when(code.length === 4 && /[^A-Z]/u.test(code), "nonletter"),
      ...when(expected.kind === "NeedName", "ask first"),
      ...when(naming && name.startsWith("-"), "leading hyphen"),
      ...when(naming && /\p{M}/u.test(name), "combining mark"),
      ...when(naming && !name, "empty"),
      ...when(naming && chars(name).length === 1, "one"),
      ...when(naming && chars(name).length === 16, "sixteen"),
      ...when(naming && chars(name).length === 17, "seventeen"),
      ...when(
        naming && [" ", "-", "_"].every((c) => name.includes(c)),
        "separators"
      ),
      ...when(naming && name.startsWith("_"), "bad first"),
      ...when(naming && name.includes("\t"), "internal tab"),
      ...when(naming && /\p{S}/u.test(name), "symbol"),
      ...when(expected.kind === "Ready", "ready"),
    ];
  },
  model: gate,
  driver: drive<Submission>((plan, observe) => {
    const { JoinCheck, validateJoin } = entryModule();

    const admissionResult = (result: typeof JoinCheck.Type) =>
      JoinCheck.match(result, {
        Invalid: ({ feedback }) => ({
          kind: "Invalid",
          feedback: field(feedback),
        }),
        NeedName: ({ code }) => ({ kind: "NeedName", code }),
        Ready: ({ code, name }) => ({ kind: "Ready", code, name }),
      });

    const result = validateJoin(plan);
    const decoded = Schema.decodeSync(JoinCheck, strict)({ ...result });
    observe(
      "return",
      withDecoded(admissionResult(result), admissionResult(decoded))
    );
  }),
  check: (_, trace, expected) => verdict("gates", trace, withDecoded(expected)),
  calibrations: [
    {
      name: "nickname hides reserved room",
      law: "gates",
      history: { constructed: "reserved before name" },
      corrupt: () => [
        {
          checkpoint: "return",
          value: withDecoded({ kind: "Invalid", feedback: "name" }),
        },
      ],
    },
  ],
});

// The same edited values can be resubmitted after an error. Fixed gestures
// select the sequence, not the verdict: the gate still decides admission.
const gesture = fc.constantFrom(
  "Code",
  "Name",
  "Join",
  "Back",
  "Host",
  "Help",
  "WarmHost",
  "WarmJoin",
  "ClearName",
  "ClearCode"
);

const history = fc.record({
  initial: codeInput,
  code: codeInput,
  name: nameInput,
  actions: fc.array(gesture, { maxLength: 18 }),
});

type History = Draw<typeof history>;

type Action = History["actions"][number];

const scripts: readonly (readonly [string, Partial<History>, Action[]])[] = [
  [
    "host discards draft",
    { initial: "ABCD", name: "!" },
    ["Name", "Join", "Host", "Join"],
  ],
  [
    "commit trimmed invitation",
    { initial: " abcd ", name: " June " },
    ["Name", "Join", "Join"],
  ],
  ["host twice", { initial: "" }, ["Host", "Host", "Join"]],
  [
    "join twice",
    { initial: "ABCD", name: " June " },
    ["Name", "Join", "Join", "Host"],
  ],
  [
    "clear room error",
    { initial: "", code: " abcd " },
    ["Join", "Code", "Join"],
  ],
  [
    "clear nickname error",
    { initial: "ABCD", name: " 李 " },
    ["Join", "Name", "Join"],
  ],
  ["back after invalid", { initial: "ABCD" }, ["Join", "Back", "Join"]],
  ["toggle twice", { initial: "" }, ["Help", "Help"]],
  [
    "retain host",
    { initial: "", code: " abcd ", name: "June" },
    ["WarmJoin", "WarmHost", "WarmJoin", "Code", "Join", "Name", "Join"],
  ],
  [
    "host after invalid",
    { initial: "", code: "ping" },
    ["Code", "Name", "Join", "Host"],
  ],
  ["reserved invitation", { initial: "PING" }, ["Join", "Back"]],
];

const initialIntent = (invited: boolean): Pair["current"] =>
  invited ? "join" : null;

// The preload set follows the intent order, independent of declaration order.
// Querying Story's selected keys distinguishes a recorded intent from a
// component that never actually asks for the corresponding subscriptions.
const preloadKeys = (intent: Pair["current"]) => {
  const shared = ["landing-link", "landing-room"];

  if (intent === null) {
    return [];
  }

  return intent === "host" ? ["landing-invitation", ...shared] : shared;
};

// Outstanding events are the launch ledger. There is no independent latch
// in the model: whether a new submit is legal follows from that ledger.
const predictLanding = (plan: History, clearOnBack: boolean) => {
  let code = plan.initial;
  let name = "";
  let joining = Boolean(code);
  let help = false;
  let feedback = "";
  let intent = initialIntent(joining);
  const events: { kind: string; code?: string; name?: string }[] = [];

  const frame = (alreadyLaunched: boolean) => {
    const launch = {
      connecting: events.length > 0,
      events: [...events],
      warmEntry: intent,
      subscriptions: preloadKeys(intent),
    };

    return alreadyLaunched
      ? launch
      : { ...launch, code, name, joining, help, feedback };
  };

  const frames = [frame(false)];

  for (const action of plan.actions) {
    const alreadyLaunched = events.length > 0;

    switch (action) {
      case "Help": {
        help = !help;
        break;
      }

      case "WarmJoin": {
        intent = strongest({ current: intent, next: "join" });
        break;
      }

      case "WarmHost": {
        intent = "host";
        break;
      }

      case "Back": {
        if (clearOnBack) {
          name = "";
        }

        joining = false;
        code = "";
        feedback = "";
        break;
      }

      case "Code":
      case "ClearCode": {
        code = action === "Code" ? canonical(plan.code) : "";
        feedback = "";
        break;
      }

      case "Name":
      case "ClearName": {
        name = action === "Name" ? plan.name : "";
        feedback = "";
        break;
      }

      case "Host": {
        if (!events.length) {
          events.push({ kind: "Host" });
          intent = "host";
          code = "";
          name = "";
          feedback = "";
        }

        break;
      }

      case "Join": {
        if (events.length) {
          break;
        }

        const admission = gate({ code, name, joining });
        feedback = admission.feedback ?? "";

        if (admission.code !== undefined) {
          joining = true;
          ({ code } = admission);
          intent = strongest({ current: intent, next: "join" });

          if (admission.name !== undefined) {
            ({ name } = admission);
            events.push({ kind: "Join", code, name });
          }
        }

        break;
      }

      default: {
        action satisfies never;
      }
    }

    frames.push(frame(alreadyLaunched));
  }

  return frames;
};

const draftStates = (
  action: Action,
  initial: string,
  before: {
    feedback: string;
    name: string;
    code: string;
    help: boolean;
    joining: boolean;
    warmEntry: Pair["current"];
  },
  launch: string | undefined
) => [
  ...when(action === "Host" && Boolean(before.feedback), "host after invalid"),
  ...when(action === "Host" && Boolean(before.name), "host discards draft"),
  ...when(
    action === "Join" &&
      initial !== "" &&
      before.code === initial &&
      launch === "Join" &&
      before.name !== before.name.trim(),
    "commit trimmed invitation"
  ),
  ...when(action === "Code" && before.feedback === "code", "clear room error"),
  ...when(
    action === "Name" && before.feedback === "name",
    "clear nickname error"
  ),
  ...when(action === "Back" && Boolean(before.feedback), "back after invalid"),
  ...when(action === "Help" && before.help, "toggle twice"),
  ...when(action === "WarmJoin" && before.warmEntry === "host", "retain host"),
  ...when(
    action === "Join" && before.joining && canonical(before.code) === "PING",
    "reserved invitation"
  ),
];

// Only send actual public messages; snapshot the event list before another
// click can change it. Story.start owns no running subscription fibers.
oracleProperty({
  id: "entry-landing",
  owns: ["src/home/landing.ts"],
  law: {
    statement:
      "For every Landing message prefix, edits or Back clear errors, Back resets code entry, Help toggles, and the first Host or Ready submission alone emits Launch and enters connecting with clear feedback, a discarded Host or canonical Join draft, and preload keys for the strongest intent.",
    authority: `${decision}Landing clears errors on edits and Back, toggles Help, retains the strongest preload intent and launches only once into Connecting.`,
    limits:
      "Up to 18 messages per Story. No browser or network delivery assertions. No post-launch draft edits or Back draft policy. Subscription order is free.",
  },
  histories: {
    ...campaign,
    arbitrary: history,
    states: scripts.map(([label]) => label),
    measured: ["connecting"],
    constructed: scripts.map(([label, fields, actions]) => ({
      name: label,
      enters: [label],
      build: (base: History) => ({
        ...base,
        ...fields,
        actions: [...actions, ...base.actions].slice(0, 18),
      }),
    })),
  },
  reached: (plan, _, [frames]) =>
    new Set(
      plan.actions.flatMap((action, i) => {
        const before = frames?.[i];
        const after = frames?.[i + 1];

        if (!before || !after) {
          return [];
        }

        const first = before.events[0]?.kind;

        const launches = [
          ...when(after.connecting, "connecting"),
          ...when(first === "Host" && action === "Host", "host twice"),
          ...when(first === "Join" && action === "Join", "join twice"),
        ];

        if (!("feedback" in before)) {
          return launches;
        }

        return [
          ...launches,
          ...draftStates(action, plan.initial, before, after.events[0]?.kind),
        ];
      })
    ),
  // Back promises a reset of the room, not a nickname retention policy.
  // Require a consistent history under either draft policy.
  model: (plan: History) => [
    predictLanding(plan, false),
    predictLanding(plan, true),
  ],
  driver: async (plan, observe) => {
    try {
      const { HomeMsg, Launch } = entryModule();
      const { Landing } = landingModule();
      const props = { code: plan.initial };
      const raw = Story.start(Landing, props);

      const decoded = Story.start(
        Landing,
        Schema.decodeSync(Landing.props, strict)({ ...props })
      );

      const messages = {
        Code: HomeMsg.Code({ value: plan.code }),
        Name: HomeMsg.Name({ value: plan.name }),
        ClearName: HomeMsg.Name({ value: "" }),
        ClearCode: HomeMsg.Code({ value: "" }),
        Join: HomeMsg.Join(),
        Host: HomeMsg.Host(),
        Back: HomeMsg.Back(),
        Help: HomeMsg.Help(),
        WarmJoin: HomeMsg.WarmEntry({ intent: "join" }),
        WarmHost: HomeMsg.WarmEntry({ intent: "host" }),
      };

      const frames = (story: typeof raw, decode: boolean) => {
        const events: { kind: string; code?: string; name?: string }[] = [];

        return () => {
          // Acknowledgement consumes pending events; retain the original batch.
          const alreadyLaunched = events.length > 0;
          const pending = [...story.current.emitted];

          for (const event of pending) {
            events.push(
              Launch.match(
                decode
                  ? Schema.decodeSync(Landing.events, strict)({ ...event })
                  : event,
                {
                  Host: () => ({ kind: "Host" }),
                  Join: ({ code, name }) => ({ kind: "Join", code, name }),
                }
              )
            );
            story.emitted(event);
          }

          const model = decode
            ? Schema.decodeSync(Landing.model, strict)({ ...story.model })
            : story.model;

          const launch = {
            connecting: model.connecting,
            events: [...events],
            warmEntry: model.warmEntry,
            subscriptions: story.subscriptions.toSorted(),
          };

          return alreadyLaunched
            ? launch
            : { ...model, ...launch, feedback: field(model.feedback) };
        };
      };

      const directFrame = frames(raw, false);
      const decodedFrame = frames(decoded, true);

      const selected = new Map<string, Effect.Effect<void>>();

      const snapshot = (checkpoint: string) => {
        observe(checkpoint, withDecoded(directFrame(), decodedFrame()));

        for (const sub of Landing.subscriptions?.(raw.model, props) ?? []) {
          selected.set(sub.key, Stream.runDrain(sub.stream));
        }
      };

      snapshot("init");

      for (const action of plan.actions) {
        raw.send(messages[action]);
        decoded.send(
          Schema.decodeSync(Landing.message, strict)({ ...messages[action] })
        );
        snapshot(action);
      }

      await Effect.runPromise(
        Effect.all([...selected.values()], { concurrency: "unbounded" })
      );

      const view = await Effect.runPromise(
        Effect.scoped(
          Effect.gen(function* renderHost() {
            const scene = yield* HtmlScene.make(Landing, { code: "" });
            const host = HtmlLocator.role("button", { name: /Host a game/u });
            const home = Boolean(scene.query(host));
            scene.click(host).emitted(Launch.Host());

            return {
              home,
              connecting: Boolean(scene.query(Locator.text("Connecting…"))),
              retained: Boolean(scene.query(host)),
            };
          })
        )
      );

      observe("host view", view);
    } catch (error) {
      if (Predicate.isError(error) && error.name === "OracleDataError") {
        throw error;
      }

      observe("driver exception", { error: String(error) });
    }
  },
  check: (_, trace, runs) => {
    const view = differs("host view", "landing", trace.at(-1)?.value, {
      home: true,
      connecting: true,
      retained: false,
    });

    if (view) {
      return view;
    }

    const incomplete = differs(
      "Story checkpoints",
      "landing",
      trace.length - 1,
      runs[0]?.length
    );

    if (incomplete) {
      return incomplete;
    }

    let allowed = runs.map((frames) =>
      frames.map((frame) => withDecoded(frame))
    );

    for (const [i, actual] of trace.slice(0, -1).entries()) {
      const point = `${i} ${actual.checkpoint}`;

      const remaining = allowed.filter(
        (frames) => !differs(point, "landing", actual.value, frames[i])
      );

      if (remaining.length === 0) {
        return (
          differs(
            point,
            "landing",
            actual.value,
            allowed.map((frames) => frames[i]),
            "no consistent draft policy predicts this frame"
          ) ?? pass
        );
      }

      allowed = remaining;
    }

    return pass;
  },
  calibrations: [
    {
      name: "host loses invitation while connecting",
      law: "landing",
      history: { constructed: "host twice" },
      corrupt: (trace) =>
        trace.map((item, i) =>
          i === 1 && Schema.is(Schema.ObjectKeyword)(item.value)
            ? {
                ...item,
                value: {
                  ...item.value,
                  subscriptions: ["landing-link", "landing-room"],
                },
              }
            : item
        ),
    },
    {
      name: "invalid nickname survives Host",
      law: "landing",
      history: { constructed: "host discards draft" },
      corrupt: (trace) =>
        trace.map((item, i) =>
          i === 3 && Schema.is(Schema.ObjectKeyword)(item.value)
            ? { ...item, value: { ...item.value, feedback: "name" } }
            : item
        ),
    },
    {
      name: "second Host escapes",
      law: "landing",
      history: { constructed: "host twice" },
      corrupt: (trace) =>
        trace.map((item, i) =>
          i === 2 && Schema.is(Schema.ObjectKeyword)(item.value)
            ? {
                ...item,
                value: {
                  ...item.value,
                  events: [{ kind: "Host" }, { kind: "Host" }],
                },
              }
            : item
        ),
    },
  ],
});
