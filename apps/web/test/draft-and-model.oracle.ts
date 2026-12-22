/**
 * After each edit and room message, the phone owes the player their chosen
 * tiles, this round's news and just the outstanding commands. This owns
 * src/player/draft.ts, src/room/model.ts and src/room/app.ts via Game and receive.
 *
 * ```ts
 * typeWord(tiles, draft, "eat") // → EAT retaining the chosen E if available
 * receive(state, board) // → only this round's new finds and reveals
 * canSubmit(state, board, "EAT") // → false at server expiry
 * phone.send(Msg.Sent({ id, ok: false })) // → only this outstanding request fails
 * host.send(Msg.SetTheme({ theme, themes })) // → at most one valid selection
 * ```
 *
 * Why keep an A when a mystery turns into R? The player chose a face on
 * a particular tile. A reveal is not an edit. The allocation ledger charges
 * each id once. A round bounds both the ledger and the news. A command id,
 * not a word, identifies a submission: a late failure can name yesterday's EAT.
 *
 * For every edit, retain same-position choices, then spend exact copies before
 * mysteries. Revealed decoys leave the draft immediately and cannot be tapped
 * or typed. Completing the letter picker returns focus to the guess.
 * Shuffle visits odd indices, positive even indices, then index zero,
 * preserving picks and picker (draft.property and game tests). For every board, announce phase changes or
 * new finds and reveals, never inferring reveals across rounds (model.boundaries).
 * For every clock sample, a connected unblocked player may submit a wire-sized
 * guess of at least three letters during live play (model.boundaries).
 * Lobby waits, Results and Final end play, and only Final ends the campaign.
 * For every command settle only its outstanding id; disconnecting or leaving
 * play retires guesses. A host control stays locked through successful send
 * until its receipt (controller.model). For every theme choice only a free
 * host may request a change, with the active theme in any supplied pool
 * (themes tests and protocol/wire).
 *
 * Launch props and messages must survive their codecs (model.boundaries).
 * For every fresh launch, only timed phases subscribe to the clock; End
 * retires room resources before a second launch (session and themes tests).
 * A shrinking edit tape drives a per-id ledger instead of another reducer.
 * Board pairs, skewed clocks, delivery schedules and theme choices isolate the
 * other promises. Story records commands without running transport or focus;
 * each checkpoint compares data only.
 *
 * Indexed racks stop at nine. Decoy histories include one visible X.
 * The 4+ hint describes slots, not a documented submission gate. No wording
 * is prescribed for silent round jumps. No rendering, subscription execution or network.
 */
import { differs, oracleProperty, pass } from "@tanstack/oracles";
import type { Observation } from "@tanstack/oracles";
import { Code, Receipt, Snapshot } from "@word-rally/core/protocol";
import type { SnapshotData, TileData } from "@word-rally/core/protocol";
import { Option, Predicate, Schema } from "effect";
import { HtmlCommand } from "effect/ui/html";
import { Story } from "effect/ui/testing";
import * as fc from "fast-check";

import { Entry } from "#room/admission";
import type { Game as RoomGame } from "#room/app";
import type { Msg as RoomMsg } from "#room/model";
import { Send, Sent, Signal } from "#room/session";

import { loadSubject } from "./load-subject.ts";

const appModule = await loadSubject(import("#room/app"));
const roomModule = await loadSubject(import("#room/model"));
const draftModule = await loadSubject(import("#player/draft"));

const priority = (index: number) => (index === 0 ? 3 : 2 - (index % 2));

const baseFields = {
  version: Schema.Int,
  id: Schema.String,
  campaign: Schema.String,
};

const Issued = Schema.TaggedUnion({
  Leave: baseFields,
  StartCampaign: baseFields,
  NextLevel: { ...baseFields, round: Schema.String },
  PlayAgain: baseFields,
  SubmitGuess: { ...baseFields, round: Schema.String, word: Schema.String },
  SetTheme: { ...baseFields, theme: Schema.String },
});

const props = {
  origin: "https://game.test",
  code: "ABCD",
  restore: true,
  tab: "phone",
};

const tilesOf = (rack: string): TileData[] =>
  Array.from(rack, (face, id) => ({
    face,
    id,
    value: face === "?" ? null : 1,
    decoy: false,
  }));

const board = (changes: Partial<SnapshotData> = {}) =>
  Snapshot.make({
    campaign: "day",
    round: "day.1",
    level: 1,
    phase: "Playing",
    revision: 1,
    now: 5000,
    start: 3000,
    end: 95_000,
    target: 20,
    score: 0,
    total: 0,
    decoys: 0,
    players: [{ name: "June", online: true, points: 0, finds: 0 }],
    tiles: tilesOf("STREAM"),
    slots: [],
    ...changes,
  });

const frame = (
  snapshot: SnapshotData,
  player: string | null = "June",
  time = 5000
) => Signal.Board({ board: snapshot, code: Code.make("ABCD"), time, player });

const sends = (story: Story.Steps<typeof RoomGame>) =>
  story.current.pending
    .filter(({ command }) => command.name === "web/Send")
    .map(({ command }) => command.args);

// A failed call is a missing public result. Keep the preceding checkpoints
// so the law reports the first difference. Invalid oracle data is a test bug.
type Observe = (checkpoint: string, value: Observation["value"]) => void;

const phone = () => {
  const { Game } = appModule();
  const { Msg, Model, canSubmit, remaining } = roomModule();
  const { word } = draftModule();

  return { Game, Msg, Model, canSubmit, remaining, word };
};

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

type Draw<A> = A extends fc.Arbitrary<infer T> ? T : never;

const budget = { runs: 100, fixedSeeds: [1606] };

// Name the first broken checkpoint even if the trace was cut short.
const compare =
  (law: string) =>
  (
    _: Observation["value"],
    trace: readonly Observation[],
    expected: readonly Observation["value"][]
  ) => {
    for (const [i, value] of expected.entries()) {
      const item = trace[i];

      const failure = differs(
        item?.checkpoint ?? `missing ${i}`,
        law,
        item?.value,
        value
      );

      if (failure) {
        return failure;
      }
    }

    return differs("trace length", law, trace.length, expected.length) ?? pass;
  };

const calibration = (
  law: string,
  constructed: string,
  name: string,
  patch: Record<string, Observation["value"]>
) => [
  {
    law,
    name,
    history: { constructed },
    corrupt: (trace: readonly Observation[]) =>
      trace.map((item, i) =>
        i === trace.length - 1 && Predicate.isObject(item.value)
          ? { ...item, value: { ...item.value, ...patch } }
          : item
      ),
  },
];

const edit = fc.oneof(
  fc.constantFrom("undo", "clear", "shuffle", "dismiss", "refresh", "reveal"),
  fc.record({
    id: fc.integer({ min: 0, max: 9 }),
    face: fc.constantFrom("?", "A", "T", "E", "Z", "R"),
  }),
  fc.record({
    text: fc.string({
      unit: fc.constantFrom(
        "a",
        "A",
        "e",
        "E",
        "T",
        "R",
        "Z",
        "?",
        "!",
        "3",
        "ß"
      ),
      maxLength: 24,
    }),
  })
);

const edits = fc.record({
  rack: fc.string({
    unit: fc.constantFrom("A", "E", "T", "?", "R"),
    maxLength: 9,
  }),
  steps: fc.array(edit, { maxLength: 28 }),
});

type Edits = Draw<typeof edits>;

const allocation = "tile allocation";

const middleLengths = [2, 3, 4, 5, 6, 7, 8];

const rackStates = [
  ...middleLengths.map((length) => `shuffle ${length}`),
  "empty",
  "single",
  "full",
  "copies",
  "picker reveal",
  "chosen reveal",
  "dismissed",
];

const editCase = (name: string, rack: string, steps: Edits["steps"]) => ({
  name,
  enters: [name],
  build: (base: Edits) => ({
    rack,
    steps: [...steps, ...base.steps].slice(0, 28),
  }),
});

// Spending order represents both the word and unavailable ids. Rank remaining
// candidates for each replacement letter: an earlier edit can exhaust a later
// reservation (draft.property). The displayed order never decides eligibility.
const ledger = ({ rack, steps }: Edits) => {
  const inventory = rack.split("");
  const order = inventory.map((_, id) => id);
  const spent = new Map<number, string>();
  let picker: number | null = null;

  const view = (focus = false) => ({
    focus,
    order: [...order],
    picked: Array.from(spent, ([id, face]) => ({ id, face })),
    picker,
    word: [...spent.values()].join(""),
    valid: true,
  });

  const snapshots = [view()];

  for (const step of steps) {
    let focus = false;

    if (Predicate.isString(step)) {
      switch (step) {
        case "shuffle": {
          const sorted = order
            .map((id, index) => ({ id, rank: priority(index) }))
            .toSorted((a, b) => a.rank - b.rank);

          order.splice(0, order.length, ...sorted.map(({ id }) => id));
          break;
        }

        case "clear": {
          spent.clear();
          picker = null;
          break;
        }

        case "undo": {
          const last = [...spent.keys()].at(-1);

          if (last !== undefined) {
            spent.delete(last);
          }

          break;
        }

        case "dismiss": {
          picker = null;
          break;
        }

        case "reveal": {
          for (const [i, face] of inventory.entries()) {
            if (face === "?") {
              inventory[i] = "R";
            }
          }

          picker = null;
          break;
        }

        case "refresh": {
          break;
        }

        default: {
          break;
        }
      }
    } else if ("text" in step) {
      const previous = [...spent];
      spent.clear();
      picker = null;

      for (const face of step.text.toUpperCase().match(/[A-Z]/gu) ?? []) {
        const prior = previous[spent.size];

        const candidates = inventory
          .flatMap((letter, id) => {
            if (spent.has(id)) {
              return [];
            }

            if (prior?.[0] === id && prior[1] === face) {
              return [{ id, rank: 0 }];
            }

            if (letter === face) {
              return [{ id, rank: 1 }];
            }

            return letter === "?" ? [{ id, rank: 2 }] : [];
          })
          .toSorted((a, b) => a.rank - b.rank);

        const winner = candidates.at(0);

        if (winner) {
          spent.set(winner.id, face);
        }
      }
    } else if (
      !spent.has(step.id) &&
      (inventory[step.id] === step.face || picker === step.id)
    ) {
      if (step.face === "?") {
        picker = step.id;
      } else {
        focus = picker === step.id;
        picker = null;
        spent.set(step.id, step.face);
      }
    }

    snapshots.push(view(focus));
  }

  return snapshots;
};

const open = { id: 1, face: "?" } as const;
const choose = { id: 1, face: "A" } as const;

oracleProperty({
  id: "phone-allocation",
  work: { ratio: 1 },
  owns: ["src/player/draft.ts", "src/room/model.ts", "src/room/app.ts"],
  law: {
    statement:
      "For every edit, retain available chosen copies before spending exact then mystery tiles; selecting a mystery letter returns focus to the guess; shuffle preserves picks and picker and orders zero-based positions by odd indices, positive even indices, then the first tile, each group in order.",
    authority:
      "test/draft.property.test.ts (copies, reveal, alternating shuffle); test/game.test.ts (late taps); test/mounted.model.test.ts (PickMystery returns focus to Your guess).",
    limits:
      "Indexed racks of 0–9 tiles, sampled alphabet, up to 28 edits. Decoys checked separately.",
  },
  histories: {
    ...budget,
    arbitrary: edits,
    states: rackStates,
    measured: ["undo with picker"],
    constructed: [
      editCase("empty", "", ["shuffle"]),
      editCase("single", "?", ["shuffle"]),
      ...middleLengths.map((length) =>
        editCase(`shuffle ${length}`, "T?EAAETT".slice(0, length), [
          { id: 0, face: "T" },
          open,
          "shuffle",
          "shuffle",
        ])
      ),
      editCase("full", "T?EAAETTR", [
        { id: 0, face: "T" },
        open,
        "shuffle",
        "undo",
        "shuffle",
      ]),
      editCase("copies", "?TEATE", [
        { id: 5, face: "E" },
        { id: 5, face: "E" },
        { id: 1, face: "T" },
        { text: "ETe!" },
        { text: "TTT" },
        "clear",
      ]),
      editCase("picker reveal", "T?A", [
        open,
        "refresh",
        "reveal",
        choose,
        { id: 1, face: "R" },
      ]),
      editCase("chosen reveal", "T?AA", [
        open,
        choose,
        "reveal",
        { text: "aa" },
        { text: "RA" },
      ]),
      editCase("dismissed", "A?", [open, "dismiss", choose]),
    ],
  },
  model: ledger,
  driver: drive<Edits>(({ rack, steps }, observe) => {
    const { Game, Msg, Model, word } = phone();
    const story = Story.start(Game, props);
    let tiles = tilesOf(rack);

    // A valid pick must survive the component codec with both id and face.
    // A permissive guard alone accepts fields the codec would silently drop.
    const encode = Schema.encodeOption(Game.model, {
      onExcessProperty: "error",
    });

    const record = (label: string) => {
      const { draft } = story.model;

      const focus = story.current.pending.some(
        ({ command }) => command.name === HtmlCommand.Focus.name
      );

      if (focus) {
        story.resolve(HtmlCommand.Focus, { found: true });
      }

      observe(label, {
        focus,
        ...draft,
        word: word(draft),
        valid:
          Schema.is(Model)(story.model) && Option.isSome(encode(story.model)),
      });
    };

    story.loaded("room", frame(board({ tiles })));
    record("fresh");

    for (const [i, step] of steps.entries()) {
      if (Predicate.isString(step)) {
        if (step === "reveal" || step === "refresh") {
          if (step === "reveal") {
            tiles = tilesOf(rack.replaceAll("?", "R"));
          }

          story.loaded("room", frame(board({ tiles, revision: i + 2 })));
        } else {
          story.send(
            {
              undo: Msg.Undo,
              clear: Msg.Clear,
              shuffle: Msg.Shuffle,
              dismiss: Msg.Dismiss,
            }[step]()
          );
        }
      } else {
        story.send(
          "text" in step ? Msg.Typed({ value: step.text }) : Msg.Tap(step)
        );
      }

      record(`${i} ${JSON.stringify(step)}`);
    }
  }),
  reached: ({ rack, steps }, _, expected) => {
    const states: string[] = [];

    if (steps.includes("shuffle")) {
      if (!rack) {
        states.push("empty");
      }

      if (rack.length === 1) {
        states.push("single");
      }

      if (middleLengths.includes(rack.length)) {
        states.push(`shuffle ${rack.length}`);
      }

      if (rack.length === 9) {
        states.push("full");
      }
    }

    for (const [i, step] of steps.entries()) {
      const prev = expected[i];

      if (!prev) {
        continue;
      }

      if (step === "reveal" && prev.picker !== null) {
        states.push("picker reveal");
      }

      if (step === "reveal" && prev.picked.some(({ id }) => rack[id] === "?")) {
        states.push("chosen reveal");
      }

      if (step === "dismiss" && prev.picker !== null) {
        states.push("dismissed");
      }

      if (step === "undo" && prev.picker !== null) {
        states.push("undo with picker");
      }

      if (
        !Predicate.isString(step) &&
        "text" in step &&
        prev.picked.some(
          ({ face }) => rack.indexOf(face) !== rack.lastIndexOf(face)
        )
      ) {
        states.push("copies");
      }
    }

    return states;
  },
  check: compare(allocation),
  calibrations: calibration(allocation, "full", "lost rack", { order: [] }),
});

// X is usable until the reveal. A tap queued before the update can arrive
// after it. Check disposal independently of the next typed allocation.
const decoys = fc.record({
  prefix: fc.string({ unit: fc.constantFrom("A", "T", "E"), maxLength: 8 }),
  picked: fc.boolean(),
  early: fc.boolean(),
});

const exclusion = "revealed decoy exclusion";

oracleProperty({
  id: "phone-decoys",
  owns: ["src/player/draft.ts", "src/room/model.ts", "src/room/app.ts"],
  law: {
    statement:
      "For every decoy reveal, drop existing picks of that id immediately, ignore queued taps and exclude it on retype while preserving other picks.",
    authority:
      "Decision by Ryan Callahan (GitHub RyanCallahan312), 2026-12-15: discard revealed decoys on receipt and ignore their taps; test/game.test.ts: disabled decoy tiles and typing.",
    limits: "One X at the end of a visible rack, picked first or last.",
  },
  histories: {
    ...budget,
    arbitrary: decoys,
    states: ["preselected", "queued"],
    fixed: [
      {
        name: "reveal after pick",
        history: { prefix: "EAT", picked: true, early: false },
      },
      {
        name: "late tap",
        history: { prefix: "EAT", picked: false, early: false },
      },
    ],
    constructed: [true, false].map((picked) => {
      const name = picked ? "preselected" : "queued";

      return {
        name,
        enters: [name],
        build: (base: Draw<typeof decoys>) => ({ ...base, picked }),
      };
    }),
  },
  model: ({ prefix, picked, early }) => {
    const playable = Array.from(prefix, (face, id) => ({ face, id }));
    const decoy = { id: prefix.length, face: "X" };
    const visible = early ? [decoy, ...playable] : [...playable, decoy];
    const clean = { word: prefix, picked: playable };

    return [
      picked
        ? { word: early ? `X${prefix}` : `${prefix}X`, picked: visible }
        : clean,
      clean,
      clean,
      clean,
    ];
  },
  driver: drive<Draw<typeof decoys>>(({ prefix, picked, early }, observe) => {
    const { Game, Msg, word } = phone();
    const story = Story.start(Game, props);
    const tiles = tilesOf(`${prefix}X`);
    const tap = Msg.Tap({ id: prefix.length, face: "X" });

    const record = (label: string) => {
      observe(label, {
        word: word(story.model.draft),
        picked: story.model.draft.picked,
      });
    };

    story.loaded("room", frame(board({ tiles, decoys: 1 })));

    if (picked && early) {
      story.send(tap);
    }

    for (const [id, face] of prefix.split("").entries()) {
      story.send(Msg.Tap({ id, face }));
    }

    if (picked && !early) {
      story.send(tap);
    }

    record("before reveal");
    story.loaded(
      "room",
      frame(
        board({
          revision: 2,
          decoys: 1,
          tiles: tiles.map((tile) => ({ ...tile, decoy: tile.face === "X" })),
        })
      )
    );
    record("reveal");
    story.send(tap);
    record("late tap");
    story.send(Msg.Typed({ value: `${prefix}X` }));
    record("retype");
  }),
  reached: ({ picked }) => [picked ? "preselected" : "queued"],
  check: compare(exclusion),
  calibrations: [
    ...calibration(exclusion, "preselected", "retyped decoy", { word: "X" }),
    ...["reveal", "late tap"].map((checkpoint) => ({
      law: exclusion,
      name: `decoy at ${checkpoint}`,
      history: {
        constructed: checkpoint === "reveal" ? "preselected" : "queued",
      },
      corrupt: (trace: readonly Observation[]) =>
        trace.map((item) =>
          item.checkpoint === checkpoint && Predicate.isObject(item.value)
            ? { ...item, value: { ...item.value, word: "X" } }
            : item
        ),
    })),
  ],
});

// A board pair makes the distinction between revealing a tile and replacing
// the rack explicit. With no common round there is no earlier hidden tile.
const news = fc.record({
  sparse: fc.boolean(),
  shrink: fc.boolean(),
  nextRound: fc.boolean(),
  phase: fc.constantFrom("Playing", "Results", "Final", "Expired"),
  revision: fc.integer({ min: 1, max: 3 }),
  faces: fc.string({ unit: fc.constantFrom("A", "E", "T"), maxLength: 3 }),
  previousFind: fc.boolean(),
  found: fc.boolean(),
  points: fc.integer({ min: 1, max: 30 }),
});

type News = Draw<typeof news>;

const announcements = "round news";

const newsState = (h: News) => {
  if (h.revision < 2) {
    return "stale";
  }

  if (h.phase !== "Playing") {
    return "phase";
  }

  if (h.nextRound) {
    return "round";
  }

  if (h.found) {
    return h.faces ? "both" : "found";
  }

  return h.faces ? "reveal" : "quiet";
};

const newsCases = [
  "stale",
  "phase",
  "round",
  "both",
  "found",
  "reveal",
  "quiet",
  "new positions",
  "removed mystery",
  "old find alone",
  "old and new finds",
];

oracleProperty({
  id: "phone-news",
  owns: ["src/room/model.ts"],
  law: {
    statement:
      "For every board, ignore stale revisions and announce phase changes or newly found words and revealed letters from this round only.",
    authority:
      "test/model.boundaries.test.ts: announces only new reveals; test/controller.model.test.ts: stale frames and round handoff.",
    limits:
      "One prior find, at most one new find and three reveals. On a Playing-to-Playing round jump judge only spurious reveals, not replacement wording.",
  },
  histories: {
    ...budget,
    arbitrary: news,
    states: newsCases,
    measured: ["equal revision"],
    constructed: newsCases.map((name) => ({
      name,
      enters: [name],
      build: (base: News): News => ({
        ...base,
        revision: name === "stale" ? 1 : 3,
        nextRound: name === "round",
        phase: name === "phase" ? "Results" : "Playing",
        sparse: name === "new positions",
        shrink: name === "removed mystery",
        previousFind:
          name === "old find alone" ||
          name === "old and new finds" ||
          base.previousFind,
        found: [
          "found",
          "both",
          "new positions",
          "removed mystery",
          "old and new finds",
        ].includes(name),
        faces: [
          "quiet",
          "found",
          "old find alone",
          "old and new finds",
        ].includes(name)
          ? ""
          : "AT",
      }),
    })),
  },
  model: (h) => {
    const changed = h.revision >= 2;
    const found = h.found ? `Pat found TEA for ${h.points} points.` : "";
    const reveal = h.faces ? `Revealed ${h.faces.split("").join(", ")}` : "";
    const text = [found, reveal].filter(Boolean).join(" ") || "Playing";
    let announcement: string | boolean = "Playing";

    if (changed) {
      announcement = h.phase;
    }

    if (changed && h.phase === "Playing") {
      announcement = h.nextRound ? false : text;
    }

    return [
      {
        revision: changed ? h.revision : 2,
        announcement,
      },
    ];
  },
  driver: drive<News>((h, observe) => {
    const { initial, receive } = roomModule();
    const slot = { length: 3, word: null, finder: null, points: 0 };

    const prior =
      h.previousFind && !h.sparse
        ? [{ ...slot, word: "EAT", finder: "June", points: 3 }]
        : [];

    const shrink = h.shrink && !h.sparse;

    const tiles = tilesOf(
      `E?${"?".repeat(h.faces.length)}${shrink ? "A?" : ""}`
    );

    const previous = receive(
      initial(props),
      frame(
        board({
          revision: 2,
          // Keep an exposed tile and a hidden tile through the transition.
          // Neither is news, even alongside a newly revealed neighbor.
          tiles,
          slots: h.sparse ? [] : [...prior, slot],
        })
      )
    );

    // Losing both a picked tile and the open mystery must not prevent
    // surviving positions from announcing their news.
    const { tap } = draftModule();

    const draft = shrink
      ? tap(tap(previous.draft, tiles.length - 2, "A"), tiles.length - 1, "?")
      : previous.draft;

    const next = receive(
      { ...previous, draft },
      frame(
        board({
          revision: h.revision,
          round: h.nextRound ? "day.2" : "day.1",
          level: h.nextRound ? 2 : 1,
          phase: h.phase,
          // An appended visible tile never had a hidden value to reveal.
          tiles: tilesOf(`E?${h.faces}${h.sparse ? "T" : ""}`),
          slots: [
            ...prior,
            h.found
              ? { ...slot, word: "TEA", finder: "Pat", points: h.points }
              : slot,
          ],
        })
      )
    );

    observe("second board", {
      revision: next.board?.revision,
      announcement: next.announcement,
    });
  }),
  reached: (h) => {
    const states = [newsState(h)];

    if (h.revision === 2) {
      states.push("equal revision");
    }

    if (
      h.previousFind &&
      !h.sparse &&
      ["quiet", "found"].includes(newsState(h))
    ) {
      states.push(h.found ? "old and new finds" : "old find alone");
    }

    if (h.sparse && newsState(h) === "both") {
      states.push("new positions");
    }

    if (h.shrink && !h.sparse && newsState(h) === "both") {
      states.push("removed mystery");
    }

    return states;
  },
  check: (h, trace, expected) => {
    const value = trace[0]?.value;
    const [owed] = expected;

    if (
      owed?.announcement === false &&
      Predicate.hasProperty(value, "announcement") &&
      Predicate.isString(value.announcement) &&
      !value.announcement.includes("Revealed")
    ) {
      return compare(announcements)(
        h,
        [
          {
            checkpoint: "round handoff",
            value: { ...value, announcement: false },
          },
          ...trace.slice(1),
        ],
        expected
      );
    }

    return compare(announcements)(h, trace, expected);
  },
  calibrations: calibration(announcements, "both", "missed find", {
    announcement: "Revealed A, T",
  }),
});

// Measure time by elapsed milliseconds from receipt, not by reconstructing
// the phone's offset calculation. Test both signs and the last live instant.
const clocks = fc.record({
  phase: fc.constantFrom(
    "Lobby",
    "Countdown",
    "Playing",
    "Final",
    "Results",
    "Expired"
  ),
  skew: fc.integer({ min: -4500, max: 15_000 }),
  left: fc.integer({ min: -2000, max: 2999 }),
  role: fc.constantFrom("player", "offline", "blocked", "host"),
  size: fc.integer({ min: 0, max: 26 }),
  minimum: fc.constantFrom(3, 4),
});

type ClockPlan = Draw<typeof clocks>;

const clockLaw = "server deadline";

const clockCases = [
  "last",
  "expired",
  "countdown",
  "Lobby",
  "Results",
  "Final",
  "blocked",
  "offline",
  "host",
  "short",
  "maximum",
  "oversize",
];

const clockCase = (name: string, change: Partial<ClockPlan>) => ({
  name,
  enters: [name],
  build: (base: ClockPlan): ClockPlan => ({
    ...base,
    phase: "Playing",
    left: 1,
    size: 3,
    role: "player",
    minimum: 3,
    ...change,
  }),
});

oracleProperty({
  id: "phone-clock",
  owns: ["src/room/model.ts", "src/room/app.ts"],
  law: {
    statement:
      "For every tick, Lobby waits and Results and Final finish play, with only Final ending the campaign. Remaining rounds up positive server time to start in Countdown or end otherwise; only online unblocked players in live play can submit 3–24 letters.",
    authority:
      "test/model.boundaries.test.ts: skewed phone clock and expiry; core protocol SubmitGuess maximum.",
    limits:
      "Integer skew and ticks near deadline. The 4+ hint is not a decision about three-letter eligibility; measure that combination separately.",
  },
  histories: {
    ...budget,
    arbitrary: clocks,
    states: clockCases,
    measured: ["three on four accepted", "negative skew"],
    constructed: [
      clockCase("last", { skew: -123 }),
      clockCase("expired", { left: 0 }),
      clockCase("countdown", { phase: "Countdown", left: 1001 }),
      clockCase("Lobby", { phase: "Lobby" }),
      clockCase("Results", { phase: "Results" }),
      clockCase("Final", { phase: "Final" }),
      clockCase("blocked", { role: "blocked" }),
      clockCase("offline", { role: "offline" }),
      clockCase("host", { role: "host" }),
      clockCase("short", { size: 2 }),
      clockCase("maximum", { size: 24 }),
      clockCase("oversize", { size: 25 }),
      clockCase("last on four", { minimum: 4 }),
    ].map((c) => (c.name === "last on four" ? { ...c, enters: ["last"] } : c)),
  },
  model: (h) => [
    {
      waiting: h.phase === "Lobby",
      final: h.phase === "Final",
      finished: h.phase === "Final" || h.phase === "Results",
      atDelivery: h.phase === "Countdown" ? 3 : 90,
      seconds: h.left <= 0 ? 0 : 1 + Math.floor((h.left - 1) / 1000),
      allowed:
        h.minimum === 4 &&
        h.size === 3 &&
        h.phase === "Playing" &&
        h.left > 0 &&
        h.role === "player"
          ? null
          : h.role === "player" &&
            h.phase === "Playing" &&
            h.left > 0 &&
            h.size >= 3 &&
            h.size <= 24,
    },
  ],
  driver: drive<ClockPlan>((h, observe) => {
    const { Game, Msg, canSubmit, remaining } = phone();
    const { waiting, final, finished } = roomModule();

    const message = Schema.decodeSync(Game.message, {
      onExcessProperty: "error",
    });

    const story = Story.start(Game, props);

    const snapshot = board({
      phase: h.phase,
      start: 8000,
      slots: [{ length: h.minimum, word: null, finder: null, points: 0 }],
    });

    story.loaded(
      "room",
      frame(snapshot, h.role === "host" ? null : "June", 5000 + h.skew)
    );

    const atDelivery = remaining(story.model, snapshot);

    if (h.role === "offline") {
      story.send(Msg.Reconnecting());
    }

    if (h.role === "blocked") {
      story.send(Msg.Leave());
    }

    story.send(
      message(
        Msg.Tick({
          time: (h.phase === "Countdown" ? 8000 : 95_000) + h.skew - h.left,
        })
      )
    );
    observe("tick", {
      waiting: waiting(snapshot.phase),
      final: final(snapshot.phase),
      finished: finished(snapshot.phase),
      atDelivery,
      seconds: remaining(story.model, snapshot),
      allowed: canSubmit(story.model, snapshot, "A".repeat(h.size)),
    });
  }),
  reached: (h, trace, expected) => {
    const states: string[] = [];

    if (h.skew < 0) {
      states.push("negative skew");
    }

    if (h.left === 1) {
      states.push("last");
    }

    if (h.left === 0) {
      states.push("expired");
    }

    if (h.phase === "Countdown") {
      states.push("countdown");
    }

    if (["Lobby", "Final", "Results"].includes(h.phase)) {
      states.push(h.phase);
    }

    if (h.role !== "player") {
      states.push(h.role);
    }

    if (h.size < 3) {
      states.push("short");
    }

    if (h.size === 24) {
      states.push("maximum");
    }

    if (h.size > 24) {
      states.push("oversize");
    }

    const value = trace[0]?.value;

    if (
      expected[0]?.allowed === null &&
      Predicate.isObject(value) &&
      "allowed" in value &&
      value["allowed"] === true
    ) {
      states.push("three on four accepted");
    }

    return states;
  },
  check: (h, trace, expected) =>
    expected[0]?.allowed === null
      ? ((differs("tick", clockLaw, trace[0]?.value, {
          ...expected[0],
          allowed: true,
        }) &&
          differs("tick", clockLaw, trace[0]?.value, {
            ...expected[0],
            allowed: false,
          })) ??
        pass)
      : compare(clockLaw)(h, trace, expected),
  calibrations: calibration(clockLaw, "expired", "submitted at expiry", {
    allowed: true,
  }),
});

// Two identical guesses must still have different lifetimes. Schedule a
// receipt before or after a failed send, optionally across a retirement
// boundary. The id ledger knows nothing about Story's command queue.
const delivery = fc.record({
  settledBeforeBoard: fc.boolean(),
  guess: fc.constantFrom("EAT", "RAT", "TEAM"),
  boundary: fc.constantFrom("same", "next", "results", "reconnect", "end"),
  control: fc.boolean(),
  first: fc.boolean(),
  answerFirst: fc.boolean(),
  reason: fc.boolean(),
  outcome: fc.constantFrom("Scored", "Already found", "Outside puzzle"),
});

type Delivery = Draw<typeof delivery>;

const settle = "command ownership";

const deliveryCase = (name: string, changes: Partial<Delivery>) => ({
  name,
  enters: [name],
  build: (base: Delivery): Delivery => ({
    ...base,
    control: false,
    settledBeforeBoard: false,
    boundary: "same",
    first: true,
    answerFirst: false,
    ...changes,
  }),
});

const commandModel = (h: Delivery) => {
  const pending = new Map<string, string>();
  const actions: unknown[] = [];
  let sequence = 0;
  let controlId: string | null = null;
  let feedback = "";
  let draft = "";
  let online = true;

  const view = () => ({
    sequence,
    controlId,
    feedback,
    draft,
    online,
    pending: Array.from(pending, ([id, value]) => ({ id, word: value })),
    actions: [...actions],
  });

  const issue = (control: boolean, round: string): string | null => {
    sequence += 1;
    const id = `phone.${sequence}`;
    const fields = { version: 1, id, campaign: "day" };

    if (control) {
      actions.push({ action: Issued.cases.Leave.make(fields) });

      return id;
    }

    pending.set(id, h.guess);
    actions.push({
      action: Issued.cases.SubmitGuess.make({
        ...fields,
        round,
        word: h.guess,
      }),
    });
    draft = "";

    return controlId;
  };

  controlId = issue(h.control, "day.1");
  draft = "RAT";
  const views = [view()];

  // A failed first send can already have produced feedback before the
  // handoff. A board refresh keeps it; the next round retires it.
  if (h.settledBeforeBoard && !h.control) {
    pending.delete("phone.1");
    feedback = "Round closed";
  }

  if (h.boundary !== "same") {
    pending.clear();
    feedback = "";
    draft = h.boundary === "reconnect" ? draft : "";
  }

  if (h.boundary === "end" || h.boundary === "reconnect") {
    controlId = null;
    online = false;
    feedback = h.boundary === "end" ? "Room closed" : "Reconnecting…";
  }

  views.push(view());

  if (online && h.boundary !== "results" && controlId === null) {
    controlId = issue(false, h.boundary === "next" ? "day.2" : "day.1");
  }

  views.push(view());
  const id = h.first ? "phone.1" : "phone.2";

  for (const answer of [h.answerFirst, !h.answerFirst]) {
    const submitted = pending.get(id);

    if (controlId === id || submitted !== undefined) {
      controlId = controlId === id ? null : controlId;
      pending.delete(id);

      if (!answer) {
        feedback = h.reason ? "Round closed" : "Connection lost. Try again.";
      } else if (submitted === undefined) {
        feedback = "Slow down";
      } else {
        feedback = {
          Scored: `${submitted}  +3 pts`,
          "Already found": `${submitted} · Found by Pat`,
          "Outside puzzle": `${submitted} · Outside puzzle`,
        }[h.outcome];
      }
    }

    views.push(view());
  }

  return views;
};

oracleProperty({
  id: "phone-delivery",
  owns: ["src/room/model.ts", "src/room/app.ts"],
  law: {
    statement:
      "For every send race, only the first settlement of an outstanding id changes feedback or releases it; disconnected and previous-round guesses cannot settle.",
    authority:
      "test/controller.model.test.ts: failed sends, blocked controls and previous rounds; test/model.boundaries.test.ts: duplicate and rejected guesses.",
    limits:
      "Two submissions or one Leave, one handoff. Message delivery rather than transport timing.",
  },
  histories: {
    ...budget,
    arbitrary: delivery,
    states: [
      "same",
      "next",
      "results",
      "reconnect",
      "end",
      "control",
      "newest",
      "receipt first",
      "settled before handoff",
      "settled before refresh",
    ],
    measured: ["explicit reason"],
    constructed: [
      deliveryCase("same", {}),
      deliveryCase("next", { boundary: "next" }),
      deliveryCase("results", { boundary: "results" }),
      deliveryCase("reconnect", { boundary: "reconnect" }),
      deliveryCase("end", { boundary: "end" }),
      deliveryCase("control", { control: true }),
      deliveryCase("newest", { first: false }),
      deliveryCase("receipt first", { answerFirst: true }),
      deliveryCase("settled before handoff", {
        settledBeforeBoard: true,
        boundary: "next",
      }),
      deliveryCase("settled before refresh", { settledBeforeBoard: true }),
    ],
  },
  model: commandModel,
  driver: drive<Delivery>((h, observe) => {
    const { Game, Msg, word } = phone();
    const story = Story.start(Game, props);

    const record = (label: string) => {
      const { sequence, controlId, feedback, draft, online, pending } =
        story.model;

      observe(label, {
        sequence,
        controlId,
        feedback,
        draft: word(draft),
        online,
        pending,
        actions: sends(story),
      });
    };

    const submit = () =>
      story
        .send(Msg.Typed({ value: h.guess }))
        .send(Msg.SubmitGuess())
        .resolve(HtmlCommand.Focus, { found: true });

    story.loaded("room", frame(board()));

    if (h.control) {
      story.send(Msg.Leave()).send(Msg.Leave());
    } else {
      submit();
    }

    story.send(Msg.Typed({ value: "RAT" }));
    record("outstanding");

    if (h.settledBeforeBoard && !h.control) {
      story.send(
        Msg.Sent({ id: "phone.1", ok: false, reason: "Round closed" })
      );
    }

    switch (h.boundary) {
      case "end": {
        story.loaded("room", Signal.End({ reason: "Room closed" }));
        break;
      }

      case "reconnect": {
        story.send(Msg.Reconnecting());
        break;
      }

      case "next": {
        story.loaded(
          "room",
          frame(board({ revision: 2, round: "day.2", level: 2 }))
        );
        break;
      }

      case "results": {
        story.loaded("room", frame(board({ revision: 2, phase: "Results" })));
        break;
      }

      case "same": {
        story.loaded("room", frame(board({ revision: 2 })));
        break;
      }

      default: {
        break;
      }
    }

    record("handoff");

    if (!h.control && (h.boundary === "same" || h.boundary === "next")) {
      submit();
    } else {
      story.send(Msg.SubmitGuess());
    }

    record("second submit");
    const id = h.first ? "phone.1" : "phone.2";

    const failure = Msg.Sent({
      id,
      ok: false,
      reason: h.reason ? "Round closed" : undefined,
    });

    const answer = Msg.Received({
      signal: Signal.Answer({
        receipt: Receipt.make({
          id,
          revision: 2,
          outcome: h.control ? "Slow down" : h.outcome,
          points: h.outcome === "Scored" ? 3 : 0,
          finder: h.outcome === "Already found" ? "Pat" : null,
        }),
      }),
    });

    story.send(h.answerFirst ? answer : failure);
    record("first settlement");
    story.send(h.answerFirst ? failure : answer);
    record("late settlement");
  }),
  reached: (h) => {
    const states: string[] = [h.boundary];

    if (h.settledBeforeBoard && !h.control) {
      states.push(
        h.boundary === "same"
          ? "settled before refresh"
          : "settled before handoff"
      );
    }

    if (h.control) {
      states.push("control");
    }

    if (!h.first && !h.control && h.boundary === "same") {
      states.push("newest");
    }

    if (h.answerFirst) {
      states.push("receipt first");
    }

    if (h.reason) {
      states.push("explicit reason");
    }

    return states;
  },
  check: compare(settle),
  calibrations: calibration(settle, "same", "cleared unrelated submission", {
    pending: [],
  }),
});

// ThemePool establishes uniqueness, not membership of the active theme.
// Send a structurally valid Msg even when the corresponding Command would
// violate includesActive. Rejection at message decoding is also safe.
const choices = fc.record({
  role: fc.constantFrom("host", "guest", "offline", "absent"),
  theme: fc.constantFrom("classic", "01", "37"),
  pool: fc.constantFrom("none", "single", "pair", "other", "mismatched"),
  selected: fc.boolean(),
});

type Choice = Draw<typeof choices>;

const themeLaw = "host selection";

const themeCase = (name: string, changes: Partial<Choice>) => ({
  name,
  enters: [name],
  build: (base: Choice): Choice => ({
    ...base,
    role: "host",
    theme: "01",
    pool: "pair",
    selected: false,
    ...changes,
  }),
});

const selection = (h: Choice) => {
  switch (h.pool) {
    case "none": {
      return { theme: h.theme };
    }

    case "single": {
      return { theme: h.theme, themes: [h.theme] as const };
    }

    case "mismatched": {
      return {
        theme: h.theme,
        themes: [h.theme === "01" ? "37" : "01"] as const,
      };
    }

    case "pair": {
      return { theme: h.theme, themes: ["classic", "01"] as const };
    }

    case "other": {
      return { theme: h.theme, themes: ["01", "37"] as const };
    }

    default: {
      return h.pool;
    }
  }
};

const choiceState = (h: Choice) => {
  if (h.role !== "host") {
    return h.role;
  }

  const { themes } = selection(h);

  if (themes && !themes.some((value) => value === h.theme)) {
    return "missing active";
  }

  if (
    h.selected
      ? h.theme === "classic" && h.pool === "pair"
      : h.theme === "classic" && (!themes || themes.length === 1)
  ) {
    return "unchanged";
  }

  return h.pool === "single" ? "singleton" : "changed";
};

oracleProperty({
  id: "phone-themes",
  owns: ["src/room/app.ts", "src/room/model.ts"],
  law: {
    statement:
      "For every selection, only a free host may issue a changed valid choice, once, without changing the board locally; the pool must include the active theme.",
    authority:
      "test/themes.test.ts: host waits for room, guests excluded; core/src/protocol/wire.ts: Selected themes must include the active theme.",
    limits:
      "Three themes, two multi-theme pools. Rejection before dispatch or a no-op are both allowed for invalid membership. No asset loading.",
  },
  histories: {
    ...budget,
    arbitrary: choices,
    states: [
      "changed",
      "guest",
      "offline",
      "absent",
      "missing active",
      "invalid singleton",
      "singleton",
      "unchanged",
    ],
    measured: ["existing pool"],
    constructed: [
      themeCase("changed", {}),
      themeCase("guest", { role: "guest" }),
      themeCase("offline", { role: "offline" }),
      themeCase("absent", { role: "absent" }),
      themeCase("missing active", { theme: "37" }),
      themeCase("invalid singleton", { pool: "mismatched" }),
      themeCase("singleton", { pool: "single" }),
      themeCase("unchanged", { theme: "classic", selected: true }),
    ],
  },
  model: (h) => {
    const kind = choiceState(h);
    const issue = kind === "changed" || kind === "singleton";

    const fields = Issued.cases.SetTheme.make({
      id: "phone.1",
      version: 1,
      campaign: "day",
      theme: h.theme,
    });

    const action =
      h.pool === "other" || h.pool === "pair"
        ? { ...fields, ...selection(h) }
        : fields;

    const host = h.role === "host" || h.role === "offline";

    return [
      {
        actions: issue ? [{ action }] : [],
        sequence: issue ? 1 : 0,
        controlId: issue ? "phone.1" : null,
        theme: h.role === "absent" ? null : "classic",
        settings: host,
        warmSettings: host,
        warmedThemes: h.theme === "classic" ? [] : [h.theme],
      },
    ];
  },
  driver: drive<Choice>((h, observe) => {
    const { Game, Msg } = phone();
    const story = Story.start(Game, props);

    if (h.role === "absent") {
      story.keepPending("room");
    } else {
      story.loaded(
        "room",
        frame(
          board(
            h.selected ? { theme: "classic", themes: ["classic", "01"] } : {}
          ),
          h.role === "guest" ? "June" : null
        )
      );
    }

    if (h.role === "offline") {
      story.send(Msg.Reconnecting());
    }

    story
      .send(Msg.Settings({ open: true }))
      .send(Msg.WarmSettings())
      .send(Msg.WarmSettings())
      .send(Msg.WarmTheme({ theme: h.theme }))
      .send(Msg.WarmTheme({ theme: h.theme }));
    const raw = { ...Msg.SetTheme({ theme: h.theme }), ...selection(h) };

    try {
      const decoded = Schema.decodeOption(Game.message, {
        onExcessProperty: "error",
      })(raw);

      if (Schema.is(Msg)(raw) && Option.isSome(decoded)) {
        story.send(raw).send(decoded.value);
      }
    } catch (error) {
      observe("SetTheme", { error: String(error) });

      return;
    }

    const {
      sequence,
      controlId,
      settings,
      warmSettings,
      warmedThemes,
      board: current,
    } = story.model;

    observe("SetTheme", {
      actions: sends(story),
      sequence,
      controlId,
      theme: current ? (current.theme ?? "classic") : null,
      settings,
      warmSettings,
      warmedThemes,
    });
  }),
  reached: (h) => {
    const states: string[] = [choiceState(h)];

    if (h.selected) {
      states.push("existing pool");
    }

    if (h.pool === "mismatched") {
      states.push("invalid singleton");
    }

    return states;
  },
  check: compare(themeLaw),
  calibrations: calibration(themeLaw, "changed", "lost host command", {
    actions: [],
  }),
});

// Walk the host through a campaign rather than pinning each phase in
// isolation. Transport success is not a receipt: repeating the press while
// waiting must not reserve a second id, even after a new board arrives.
const campaign = fc.record({
  rounds: fc.integer({ min: 1, max: 4 }),
  reconnect: fc.boolean(),
  late: fc.boolean(),
  campaign: fc.constantFrom("day", "night"),
});

type Campaign = Draw<typeof campaign>;

const controlLaw = "host command window";

const itinerary = ({ rounds }: Campaign) => {
  const stages: {
    phase: Exclude<SnapshotData["phase"], "Expired">;
    level: number;
  }[] = [{ phase: "Lobby", level: 1 }];

  for (let level = 1; level <= rounds; level += 1) {
    stages.push(
      { level, phase: "Countdown" },
      { level, phase: "Playing" },
      { level, phase: level === rounds ? "Final" : "Results" }
    );
  }

  return stages;
};

oracleProperty({
  id: "host-controls",
  owns: ["src/room/model.ts", "src/room/app.ts"],
  law: {
    statement:
      "For every host campaign, a connected press issues one board-scoped control and stays blocked until its matching receipt, not just transport success.",
    authority:
      "test/controller.model.test.ts: no commands without a board or during reconnect, control receipt unlocks actions; host/board.ts phase controls and protocol Command fields.",
    limits:
      "One to four rounds with successful control receipts and optional reconnect before a press. No server progression or host role enforcement.",
  },
  histories: {
    ...budget,
    arbitrary: campaign,
    states: ["level handoff", "reconnected", "late failure"],
    measured: ["single round"],
    constructed: [
      {
        name: "progress",
        enters: ["level handoff", "reconnected", "late failure"],
        build: (base: Campaign) => ({
          ...base,
          rounds: Math.max(2, base.rounds),
          reconnect: true,
          late: true,
        }),
      },
    ],
  },
  model: (h) => {
    const result: unknown[] = [
      { actions: [], sequence: 0, controlId: null, feedback: "" },
    ];

    let sequence = 0;

    for (const { phase, level } of itinerary(h)) {
      if (phase === "Playing" || phase === "Countdown") {
        result.push({ phase, online: true });
        continue;
      }

      if (h.reconnect) {
        result.push({
          actions: [],
          sequence,
          controlId: null,
          feedback: "Reconnecting…",
        });
      }

      sequence += 1;

      const fields = {
        id: `phone.${sequence}`,
        campaign: h.campaign,
        version: 1,
      };

      const requests = {
        Lobby: Issued.cases.StartCampaign.make(fields),
        Results: Issued.cases.NextLevel.make({
          ...fields,
          round: `${h.campaign}.${level}`,
        }),
        Final: Issued.cases.PlayAgain.make(fields),
      };

      result.push(
        {
          actions: [{ action: requests[phase] }],
          controlId: fields.id,
          sequence,
          feedback: "",
        },
        { actions: [], controlId: fields.id, sequence, feedback: "" },
        { actions: [], controlId: null, sequence, feedback: "" }
      );
    }

    return result;
  },
  driver: drive<Campaign>((h, observe) => {
    const { Game, Msg } = phone();
    const host = Story.start(Game, props);

    const record = (label: string) => {
      const { feedback, sequence, controlId } = host.model;
      observe(label, { actions: sends(host), sequence, controlId, feedback });
    };

    host
      .keepPending("room")
      .send(Msg.StartCampaign())
      .send(Msg.NextLevel())
      .send(Msg.PlayAgain())
      .send(Msg.Leave())
      .send(Msg.SubmitGuess());
    record("connecting");
    let request = 0;

    for (const [index, { level, phase }] of itinerary(h).entries()) {
      const revision = index + 1;

      const signal = frame(
        board({
          level,
          phase,
          revision,
          campaign: h.campaign,
          round: `${h.campaign}.${level}`,
        }),
        null
      );

      host.loaded("room", signal);

      if (phase === "Playing" || phase === "Countdown") {
        observe(phase, {
          phase: host.model.board?.phase,
          online: host.model.online,
        });
        continue;
      }

      const press = {
        Lobby: Msg.StartCampaign,
        Results: Msg.NextLevel,
        Final: Msg.PlayAgain,
      }[phase]();

      if (h.reconnect) {
        host.loaded("room", signal, { waiting: true }).send(press);
        record("offline");
        host.loaded("room", signal);
      }

      request += 1;
      const id = `phone.${request}`;
      host.send(press).send(press);
      record(`issued ${phase}`);
      host
        .resolve(Send, Sent.Sent({ id, ok: true }))
        .loaded("room", signal)
        .send(press);
      record("awaiting receipt");
      host.loaded(
        "room",
        Signal.Answer({
          receipt: Receipt.make({
            id,
            revision,
            outcome: "OK",
            points: 0,
            finder: null,
          }),
        })
      );

      if (h.late) {
        host.send(Msg.Sent({ id, ok: false }));
      }

      record("settled");
    }
  }),
  reached: (h) => {
    const states = [h.rounds > 1 ? "level handoff" : "single round"];

    if (h.reconnect) {
      states.push("reconnected");
    }

    if (h.late) {
      states.push("late failure");
    }

    return states;
  },
  check: compare(controlLaw),
  calibrations: calibration(
    controlLaw,
    "progress",
    "receipt left host blocked",
    { controlId: "phone.1" }
  ),
});

// A phone can return home without a reload. The next launch must start
// without the previous room's timer, warmed sheets, control or private draft.
const handoff = fc.record({
  supplied: fc.boolean(),
  retry: fc.boolean(),
  hosting: fc.boolean(),
  hoverHost: fc.boolean(),
  error: fc.boolean(),
  phase: fc.constantFrom("Lobby", "Countdown", "Playing", "Results", "Final"),
  code: fc.constantFrom(" abcd ", "zYxW", "PING", ""),
  name: fc.constantFrom(" June ", " É ", "李", "-"),
  help: fc.boolean(),
});

type Handoff = Draw<typeof handoff>;

const homeLaw = "room and home lifetime";

const entryKind = (plan: Handoff) => {
  if (plan.hosting) {
    return "Host";
  }

  if (plan.code === "PING" || !plan.code) {
    return "invalid room";
  }

  return plan.name === "-" ? "invalid name" : "Join";
};

const hasLaunch = (p: Handoff) =>
  p.supplied && (p.hosting || entryKind(p) === "Join");

const pastedRetry = (p: Handoff) =>
  !p.supplied && p.retry && entryKind(p) === "Join";

const HomeEntry = Schema.TaggedUnion({
  Host: { index: Schema.Int },
  Join: { index: Schema.Int, name: Schema.String, code: Schema.String },
});

const handoffModel = (p: Handoff) => {
  const kind = entryKind(p);
  const supplied = hasLaunch(p);
  const intent = p.hoverHost ? "host" : "join";

  const common = {
    help: p.help,
    warmEntry: intent,
    settings: false,
    warmSettings: false,
    warmedThemes: [],
    board: null,
    online: false,
    player: null,
    entry: null,
    controlId: null,
    word: "",
    sequence: 0,
    feedback: "",
    joining: false,
  };

  const home = { ...common, code: "", name: "" };
  const code = p.code.trim().toUpperCase();
  const name = p.name.trim();
  const result: unknown[] = [];

  if (!supplied) {
    result.push(home);

    if (pastedRetry(p)) {
      result.push(
        { code, joining: true, feedback: "", entry: null },
        {
          code,
          name,
          feedback: "",
          entry: HomeEntry.cases.Join.make({ index: 1, code, name }),
        }
      );
    }
  }

  if (kind === "invalid room" || kind === "invalid name") {
    const joining = kind === "invalid name";
    result.push(
      {
        ...home,
        code,
        name: joining ? p.name : "",
        joining,
        feedback: kind,
      },
      home
    );

    return result;
  }

  const entry = p.hosting
    ? HomeEntry.cases.Host.make({ index: 1 })
    : HomeEntry.cases.Join.make({ index: 1, code, name });

  const launch = {
    ...home,
    warmEntry: supplied && p.hosting ? null : intent,
    code: p.hosting ? "" : code,
    name: p.hosting ? "" : name,
    joining: !p.hosting,
    entry,
    sequence: 1,
  };

  result.push(launch);
  const playing = p.phase === "Playing";

  const connected = {
    ...launch,
    board: p.phase,
    player: p.hosting ? null : name,
    online: true,
    code: p.hosting ? "ABCD" : code,
    settings: p.hosting,
    warmSettings: p.hosting,
    warmedThemes: ["37"],
    word: playing && !p.hosting ? "TEAM" : "",
  };

  result.push(
    { ...connected, clock: playing || p.phase === "Countdown" },
    {
      ...launch,
      code: connected.code,
      entry: null,
      clock: false,
      feedback: p.error ? "Room closed" : "",
      joining: !p.hosting && p.error,
      sequence: 2,
    }
  );

  return result;
};

const enterFromHome = (
  story: Story.Steps<typeof RoomGame>,
  p: Handoff,
  Msg: typeof RoomMsg
) => {
  if (p.retry) {
    story.send(Msg.Join());
  }

  const message = Schema.decodeSync(roomModule().Msg, {
    onExcessProperty: "error",
  });

  story.send(message(Msg.Code({ value: p.code })));

  if (p.hosting) {
    story.send(message(Msg.Name({ value: p.name })));

    if (p.retry && (!p.code || p.code === "PING")) {
      story.send(Msg.Join());
    }

    story.send(Msg.Host());
  } else {
    story.send(Msg.Join());

    if (entryKind(p) !== "invalid room") {
      if (p.retry) {
        story.send(Msg.Join());
      }

      story.send(message(Msg.Name({ value: p.name }))).send(Msg.Join());
    }
  }
};

const handoffCase = (name: string, change: Partial<Handoff>) => ({
  name,
  enters: [name],
  build: (base: Handoff): Handoff => ({
    ...base,
    supplied: false,
    hosting: false,
    code: " abcd ",
    name: " June ",
    ...change,
  }),
});

oracleProperty({
  id: "game-home",
  owns: ["src/room/model.ts", "src/room/app.ts"],
  law: {
    statement:
      "For every fresh launch the entry retains normalized inputs and only timed phases own the clock; End clears the room's draft, settings, control and assets before returning home.",
    authority:
      "test/game.test.ts pasted room code; test/themes.test.ts warming and reset on End; test/session.integration.test.ts confirmed Leave and room closure.",
    limits:
      "One fresh launch, one board and one terminal message. Clock subscription identity, not browser rendering or ticking.",
  },
  histories: {
    ...budget,
    arbitrary: handoff,
    states: [
      "invalid room",
      "invalid name",
      "Join",
      "Host",
      "confirmed",
      "closed",
      "boot host",
      "boot join",
      "pasted retry",
    ],
    measured: ["stronger intent"],
    constructed: [
      handoffCase("invalid room", { code: "PING" }),
      handoffCase("invalid name", { name: "-" }),
      handoffCase("Join", { phase: "Playing" }),
      handoffCase("pasted retry", { retry: true }),
      handoffCase("Host", { hosting: true, phase: "Lobby" }),
      handoffCase("confirmed", { error: false, phase: "Results" }),
      handoffCase("closed", { error: true, phase: "Countdown" }),
      handoffCase("boot host", {
        supplied: true,
        hosting: true,
        hoverHost: false,
      }),
      handoffCase("boot join", {
        supplied: true,
        hoverHost: false,
        phase: "Playing",
      }),
    ],
  },
  model: handoffModel,
  reached: (p) => {
    const kind = entryKind(p);
    const states: string[] = [kind];

    if (kind === "Host" || kind === "Join") {
      states.push(p.error ? "closed" : "confirmed");

      if (p.supplied) {
        states.push(p.hosting ? "boot host" : "boot join");
      }
    }

    if (pastedRetry(p)) {
      states.push("pasted retry");
    }

    if (p.hoverHost && !(p.supplied && p.hosting)) {
      states.push("stronger intent");
    }

    return states;
  },
  driver: drive<Handoff>((p, observe) => {
    const { Game, Msg, word } = phone();
    const kind = entryKind(p);
    const supplied = hasLaunch(p);
    const launch = { ...props, code: "", restore: false };
    const roomCode = p.hosting ? "ABCD" : p.code.trim().toUpperCase();
    const nickname = p.name.trim();

    // Landing can launch Game with a ready entry instead of replaying edits.
    // Exercise the public props codec before Story mounts that branch.
    const decode = Schema.decodeSync(Game.props, {
      onExcessProperty: "error",
    });

    const ready = () =>
      p.hosting
        ? { ...launch, entry: Entry.cases.Host.make({ index: 1 }) }
        : {
            ...launch,
            code: roomCode,
            name: nickname,
            entry: Entry.cases.Join.make({
              index: 1,
              code: Code.make(roomCode),
              name: nickname,
            }),
          };

    const input = Schema.decodeSync(roomModule().Props, {
      onExcessProperty: "error",
    });

    const message = Schema.decodeSync(Game.message, {
      onExcessProperty: "error",
    });

    const story = Story.start(Game, decode(input(supplied ? ready() : launch)));

    const state = Schema.decodeSync(Game.model, {
      onExcessProperty: "error",
    });

    const capture = (label: string, withClock = false) => {
      const {
        code,
        name,
        joining,
        entry,
        sequence,
        board: current,
        player,
        online,
        draft,
        controlId,
        help,
        settings,
        warmSettings,
        warmedThemes,
        warmEntry,
        feedback,
      } = state(story.model);

      let notice = feedback;

      if (feedback.startsWith("Enter the four")) {
        notice = "invalid room";
      }

      if (feedback.startsWith("Use 1")) {
        notice = "invalid name";
      }

      const fields = {
        code,
        name,
        joining,
        entry,
        sequence,
        board: current?.phase ?? null,
        player,
        online,
        word: word(draft),
        controlId,
        help,
        settings,
        warmSettings,
        warmedThemes,
        warmEntry,
        feedback: notice,
      };

      observe(
        label,
        withClock
          ? { ...fields, clock: story.subscriptions.includes("clock") }
          : fields
      );
    };

    if (supplied) {
      story.loaded("room", Signal.Connecting());
    }

    if (p.help) {
      story.send(Msg.Help());
    }

    if (p.hoverHost && !(supplied && p.hosting)) {
      story.send(message(Msg.WarmEntry({ intent: "host" })));
    }

    if (!supplied) {
      story
        .send(message(Msg.WarmEntry({ intent: "join" })))
        .send(message(Msg.WarmEntry({ intent: "join" })));
      capture("home");

      // The exported join boundary also accepts pasted text with a prior
      // refusal. Code and Name messages would normalize that input first.
      if (pastedRetry(p)) {
        const { join } = roomModule();
        const pasted = { ...story.model, code: p.code, feedback: "last error" };
        const naming = join(pasted);
        observe("pasted code", {
          code: naming.code,
          joining: naming.joining,
          feedback: naming.feedback,
          entry: naming.entry,
        });
        const readyEntry = join({ ...pasted, joining: true, name: p.name });
        observe("pasted name", {
          code: readyEntry.code,
          name: readyEntry.name,
          feedback: readyEntry.feedback,
          entry: readyEntry.entry,
        });
      }

      enterFromHome(story, p, Msg);
    }

    capture("admission");

    if (entryKind(p).startsWith("invalid")) {
      story.send(Msg.Back());

      if (kind === "invalid name" || !p.retry) {
        story.send(Msg.Name({ value: "" }));
      }

      capture("back");

      return;
    }

    const next = frame(
      board({ phase: p.phase }),
      p.hosting ? null : p.name.trim()
    );

    const signal = Signal.Board({ ...next, code: Code.make(roomCode) });
    const received = message(Msg.Received({ signal }));

    if (!Msg.is("Received")(received)) {
      observe("board", "invalid room message");

      return;
    }

    story
      .loaded("room", received.signal)
      .send(Msg.WarmSettings())
      .send(message(Msg.Settings({ open: true })))
      .send(message(Msg.WarmTheme({ theme: "37" })));

    if (!p.hosting && p.phase === "Playing") {
      story.send(message(Msg.Typed({ value: "TEAM" })));
    }

    capture("live", true);
    story
      .send(Msg.Leave())
      .loaded("room", Signal.End({ reason: p.error ? "Room closed" : "" }));

    // A queued edit after End must not resurrect a pick from the old room.
    if (p.retry) {
      story
        .send(message(Msg.Typed({ value: "TEAM" })))
        .send(Msg.Tap({ id: 0, face: "S" }));
    }

    capture("end", true);
  }),
  check: compare(homeLaw),
  calibrations: calibration(homeLaw, "Join", "leaked room clock", {
    clock: true,
  }),
});
