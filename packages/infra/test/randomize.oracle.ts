/**
 * Fresh racks keep every playable copy and use distinct faces where
 * possible. We check src/rooms/play.ts#randomizePuzzle and src/rooms/play.ts#deal
 * at return and on the five racks delivered by a successful Countdown,
 * including the distinct-face choices made by pickHidden.
 *
 * ```ts
 * randomizePuzzle(puzzle)
 *   // → same playable bag and non-tile fields
 *   // → two distinct hidden faces when level five has two faces
 *   // → distinct visible decoys outside the bag
 *   // → a fresh Puzzle
 * deal.pipe(Random.withSeed(7)) // → reproducible five-level deck
 * ```
 *
 * Seven As and two Bs leave no choice of hidden faces at level five:
 * hiding two As meets the count but leaks the B. Nine As instead require
 * two hidden copies of A. A bag counts copies; a face set forgets them.
 *
 * For every rack the playable bag and non-tile fields survive, with one
 * catalog source per ascending level for a deal. For every fresh rack the
 * hidden face set is as large as the bag and hidden budget jointly allow.
 * For every rack decoys are visible, pairwise different and absent from
 * the playable bag. For every return Puzzle must accept each rack. For
 * every seed repeating the same calls reproduces even tile order.
 * These are the fresh-rack and seeded-deal contracts in rooms.test.ts
 * and the Puzzle constraints in core/src/puzzle/rack.ts.
 *
 * One enumerated sweep checks each catalog entry and its seeded replay.
 * Generated histories pair one entry with a synthetic level five and
 * can continue with a direct deal and a journal start. The synthetic
 * faces may collide. We compare bags rather than predict a shuffle, and
 * match a dealt rack against all eligible catalog sources.
 *
 * No distribution or particular shuffle is promised. The fresh Puzzle
 * check also exercises the invalid-level SchemaError in rooms.test.ts.
 */
import { differs, oracleProperty, pass, violation } from "@tanstack/oracles";
import type { GeneratedHistories, Observation } from "@tanstack/oracles";
import { catalog } from "@word-rally/core/catalog";
import { GameState } from "@word-rally/core/game";
import { Admission, Command } from "@word-rally/core/protocol";
import { Puzzle, make } from "@word-rally/core/puzzle";
import type { PuzzleData } from "@word-rally/core/puzzle";
import { RuntimeContext } from "alchemy/RuntimeContext";
import { DateTime, Effect, Random, Schema } from "effect";
import { Digest } from "effect/crypto";
import * as fc from "fast-check";

import { loadModule } from "./support/load-module.ts";

const loadPlay = await loadModule(import("../src/rooms/play.ts"));
const loadSeats = await loadModule(import("../src/rooms/seats.ts"));

const DrawSchema = Schema.Struct({
  index: Schema.Int,
  seed: Schema.Int,
  first: Schema.Int,
  second: Schema.Int,
  campaign: Schema.Boolean,
});

type Draw = typeof DrawSchema.Type;

const letter = fc.integer({ min: 65, max: 90 });

const histories: GeneratedHistories<Draw> = {
  arbitrary: fc.record({
    index: fc.integer({ min: 0, max: catalog.length - 1 }),
    seed: fc.integer(),
    first: letter,
    second: letter,
    campaign: fc.boolean(),
  }),
  states: ["one face", "two faces", "both deals"],
  constructed: [
    {
      name: "campaign",
      enters: ["both deals"],
      build: (base) => ({ ...base, campaign: true }),
    },
    {
      name: "collision",
      enters: ["one face"],
      build: (base) => ({ ...base, second: base.first }),
    },
    {
      name: "pair",
      enters: ["two faces"],
      build: (base) => ({
        ...base,
        second:
          base.second === base.first
            ? 65 + ((base.first - 64) % 26)
            : base.second,
      }),
    },
  ],
  runs: 25,
  fixedSeeds: [4242],
};

// Prefixes witness coverage even on a collision.
const resolve = ({ first, second, seed, index, campaign }: Draw) => {
  const rack =
    String.fromCodePoint(first).repeat(7) +
    String.fromCodePoint(second).repeat(2);

  const words = Array.from({ length: 7 }, (_, i) => rack.slice(0, i + 3));
  const synthetic = make(5, rack, "", [0, 1], words.join(" "));

  const selected = catalog.slice(index, index + 1);

  return {
    seed,
    campaign,
    inputs: [synthetic, ...selected],
  };
};

type Plan = ReturnType<typeof resolve>;

const faces = (p: PuzzleData) =>
  p.tiles.filter((t) => !t.decoy).map((t) => t.face);

const reached = ({ inputs }: Plan, trace: readonly Observation[]) => {
  const synthetic = trace[0]?.value;

  if (!Schema.is(Rack)(synthetic)) {
    return [];
  }

  const states = [];
  const count = new Set(faces(synthetic)).size;

  if (count === 1) {
    states.push("one face");
  }

  if (count === 2) {
    states.push("two faces");
  }

  const deals = trace.slice(inputs.length, inputs.length + 10);

  if (
    deals.length === 10 &&
    deals.every(
      ({ value }, i) => Schema.is(Rack)(value) && value.level === (i % 5) + 1
    )
  ) {
    states.push("both deals");
  }

  return states;
};

// One Start with a fresh ID has no earlier journal entries to replay.
// Countdown moves level one out of the deck into the current puzzle.
const start = Effect.gen(function* startCampaign() {
  const { play } = yield* loadPlay;

  const { attach, empty, reserve } = yield* loadSeats;

  const at = DateTime.makeUnsafe(0);
  let room = empty("game", at);

  for (const [key, request] of [
    ["host", Admission.cases.Create.make({})],
    ["player", Admission.cases.Join.make({ name: "Ada" })],
  ] as const) {
    const reserved = reserve(room, request, key, key, at);
    const joined = attach(reserved.room, key, key, at);

    if (!joined) {
      return yield* Effect.fail("attach failed");
    }

    room = joined;
  }

  const [host] = room.seats;

  if (!host) {
    return yield* Effect.fail("host missing");
  }

  const turn = yield* play(
    { read: () => Effect.undefined, record: () => Effect.void },
    room,
    host,
    Command.cases.StartCampaign.make({ campaign: "game", id: "start" }),
    at,
    "next"
  );

  const { game } = turn.room;

  return GameState.guards.Countdown(game) ? [game.puzzle, ...game.deck] : [];
}).pipe(Effect.provide(Digest.layerWebCrypto));

const driver = async (
  { inputs, seed, campaign }: Plan,
  observe: (checkpoint: string, value: PuzzleData | string) => void
) => {
  try {
    const racks = await Effect.gen(function* draw() {
      const { deal, randomizePuzzle } = yield* loadPlay;

      const singles = yield* Effect.forEach(
        structuredClone(inputs),
        randomizePuzzle,
        { concurrency: 1 }
      );

      if (!campaign) {
        return singles;
      }

      const direct = yield* deal;
      const journal = yield* start;

      return [...singles, ...direct, ...journal];
    }).pipe(
      Random.withSeed(seed),
      Effect.provide(RuntimeContext.phantom),
      Effect.runPromise
    );

    for (const [i, rack] of racks.entries()) {
      observe(`rack ${i}`, rack);
    }
  } catch (error) {
    observe("failure", String(error));
  }
};

// Each slot admits its own input or any source in its catalog level.
// The hidden budget is the input count, not a call to difficulty.
const levels = [1, 2, 3, 4, 5].map((level) =>
  catalog.filter((p) => p.level === level)
);

const model = ({ inputs, campaign }: Plan) => {
  const singles = inputs.map((p) => [p]);

  return campaign ? [...singles, ...levels, ...levels] : singles;
};

const bag = ({ tiles, ...fields }: PuzzleData) => ({
  ...fields,
  playable: tiles
    .filter((t) => !t.decoy)
    .map((t) => t.face)
    .toSorted(),
});

const hidden = (p: PuzzleData) =>
  p.tiles.filter((t) => t.hidden).map((t) => t.face);

const decoys = (p: PuzzleData) => p.tiles.filter((t) => t.decoy);

const limits =
  "Fresh catalog puzzles and synthetic level-five duplicates; no distribution, or malformed input claim.";

const authority =
  "test/rooms.test.ts: chooses hidden tiles and decoy letters at runtime when dealing a campaign; ../core/src/puzzle/rack.ts: Puzzle.";

// Keep the guard structural so semantic constraints remain separate.
const Rack = Schema.Struct(Puzzle.fields);

// Skip impossible sources before comparing the full bag: deal slots each
// admit an entire level, but the answer list must also survive in order.
const playableBag = (p: PuzzleData, pool: readonly PuzzleData[]) =>
  pool.some(
    (source) =>
      source.answers[0] === p.answers[0] &&
      !differs("bag", "playable bag", bag(p), bag(source))
  );

const hiddenFaces = (p: PuzzleData, pool: readonly PuzzleData[]) => {
  const copies = hidden(p);
  const distinct = new Set(copies).size;
  const available = new Set(faces(p)).size;

  return pool.some(
    (source) =>
      copies.length === hidden(source).length &&
      distinct === Math.min(copies.length, available)
  );
};

const decoyFaces = (p: PuzzleData) =>
  new Set(decoys(p).map((t) => t.face)).size === decoys(p).length &&
  decoys(p).every((t) => !t.hidden && !faces(p).includes(t.face));

const checkRacks =
  (
    law: string,
    accept: (p: PuzzleData, pool: readonly PuzzleData[]) => boolean
  ) =>
  (
    _plan: Plan,
    trace: readonly Observation[],
    pools: ReturnType<typeof model>
  ) => {
    for (const [i, pool] of pools.entries()) {
      const rack = trace[i]?.value;

      if (!Schema.is(Rack)(rack) || !accept(rack, pool)) {
        return violation(`rack ${i}`, `rack violates ${law}`, law, {
          actual: rack,
          expected: law,
        });
      }
    }

    return differs("count", law, trace.length, pools.length) ?? pass;
  };

const corrupt =
  (change: (rack: PuzzleData) => PuzzleData) =>
  (trace: readonly Observation[]) =>
    trace.map((item, i) =>
      i === 0 && Schema.is(Rack)(item.value)
        ? { ...item, value: change(item.value) }
        : item
    );

const history = { constructed: "pair" };

oracleProperty({
  id: "playable bag",
  owns: ["src/rooms/play.ts#randomizePuzzle", "src/rooms/play.ts#deal"],
  law: {
    statement:
      "For every rack the playable multiset and non-tile fields match its source, one catalog source per ascending level for deals.",
    authority,
    limits,
  },
  histories,
  resolve,
  reached,
  driver,
  model,
  check: checkRacks("playable bag", playableBag),
  calibrations: [
    {
      name: "lose a copy",
      law: "playable bag",
      history,
      corrupt: corrupt((p) => ({ ...p, tiles: p.tiles.slice(1) })),
    },
  ],
});

oracleProperty({
  id: "hidden faces",
  // Effect.fnUntraced hides this call from the ownership walk. The
  // synthetic two-face rack distinguishes a lost face key in pickHidden.
  owns: [
    "src/rooms/play.ts#pickHidden",
    "src/rooms/play.ts#randomizePuzzle",
    "src/rooms/play.ts#deal",
  ],
  law: {
    statement:
      "For every rack hidden copies fill the hidden budget with the most distinct playable faces possible.",
    authority,
    limits,
  },
  histories,
  resolve,
  reached,
  driver,
  model,
  check: checkRacks("hidden faces", hiddenFaces),
  calibrations: [
    {
      name: "hide two copies despite another face",
      law: "hidden faces",
      history,
      corrupt: corrupt((p) => ({
        ...p,
        tiles: p.tiles
          .toSorted((a, b) => a.face.localeCompare(b.face))
          .map((t, i) => ({ ...t, hidden: i < 2 })),
      })),
    },
  ],
});

oracleProperty({
  id: "decoy faces",
  owns: ["src/rooms/play.ts#randomizePuzzle", "src/rooms/play.ts#deal"],
  law: {
    statement:
      "For every rack the decoys are visible, unique and disjoint from the playable bag.",
    authority,
    limits,
  },
  histories,
  resolve,
  reached,
  driver,
  model,
  check: checkRacks("decoy faces", decoyFaces),
  calibrations: [
    {
      name: "reuse playable face",
      law: "decoy faces",
      history,
      corrupt: corrupt((p) => ({
        ...p,
        tiles: p.tiles.map((t, i) => ({ ...t, decoy: i === 0 })),
      })),
    },
  ],
});

oracleProperty({
  id: "fresh Puzzle",
  owns: ["src/rooms/play.ts#randomizePuzzle", "src/rooms/play.ts#deal"],
  law: {
    statement:
      "For every call each returned rack satisfies the fresh Puzzle schema.",
    authority,
    limits:
      "Fresh puzzles and out-of-range level numbers, not arbitrary malformed tiles.",
  },
  histories,
  resolve,
  reached,
  async driver(plan, observe) {
    await driver(plan, observe);
    // A level outside the catalog cannot produce a fresh rack. Check that
    // the rejection is a codec error, rather than an exception or undefined.
    const [source] = plan.inputs;

    if (source) {
      const invalid = { ...source, level: plan.seed < 0 ? 0 : 9 };

      const outcome = await loadPlay
        .pipe(
          Effect.flatMap(({ randomizePuzzle }) => randomizePuzzle(invalid)),
          Effect.match({
            onFailure: Schema.isSchemaError,
            onSuccess: () => false,
          }),
          Effect.runPromise
        )
        .catch(String);

      observe("invalid level", outcome);
    }
  },
  model,
  check: (plan, trace, pools) =>
    differs("invalid level", "fresh Puzzle", trace.at(-1)?.value, true) ??
    checkRacks("fresh Puzzle", Schema.is(Puzzle))(
      plan,
      trace.slice(0, -1),
      pools
    ),
  calibrations: [
    {
      name: "wrong timer",
      law: "fresh Puzzle",
      history,
      corrupt: corrupt((p) => ({ ...p, seconds: 1 })),
    },
  ],
});

oracleProperty({
  id: "seed replay",
  owns: ["src/rooms/play.ts#randomizePuzzle", "src/rooms/play.ts#deal"],
  law: {
    statement:
      "For every fixed seed repeating the same randomizations, deal and journal start reproduces every tile in order.",
    authority:
      "effect/Random.withSeed; test/rooms.test.ts: rejected commands cannot influence the next puzzle deal.",
    limits,
  },
  histories,
  resolve,
  reached,
  model: (plan) => model(plan).length,
  driver: async (plan, observe) => {
    await driver(plan, observe);
    await driver(plan, observe);
  },
  check: (_plan, trace, count) =>
    differs("count", "seed replay", trace.length, count * 2) ??
    differs(
      "replay",
      "seed replay",
      trace.slice(count),
      trace.slice(0, count)
    ) ??
    pass,
  calibrations: [
    {
      name: "different order",
      law: "seed replay",
      history,
      corrupt: corrupt((p) => ({
        ...p,
        tiles: [...p.tiles.slice(1), ...p.tiles.slice(0, 1)],
      })),
    },
  ],
});

// Enumerating the sources keeps coverage independent of the campaign seeds.
// Each entry gets one seeded draw and its replay. Share that pair across
// the rack checks rather than redrawing the catalog for each law.
oracleProperty({
  id: "catalog replay",
  owns: ["src/rooms/play.ts#randomizePuzzle"],
  law: {
    statement:
      "For every catalog source the seeded fresh rack preserves its bag and fields, meets both face rules and replays in tile order.",
    authority,
    limits,
  },
  histories: {
    enumerated: catalog.map((source, index) => ({ source, index })),
    states: [
      "level 1",
      "level 2",
      "level 3",
      "level 4",
      "level 5",
      "zero hidden",
      "zero decoys",
    ],
  },
  label: ({ index }) => `catalog ${index}`,
  reached: ({ source }) => {
    const states = [`level ${source.level}`];

    if (hidden(source).length === 0) {
      states.push("zero hidden");
    }

    if (decoys(source).length === 0) {
      states.push("zero decoys");
    }

    return states;
  },
  model: ({ source }) => [source],
  driver: async ({ source }, observe) => {
    try {
      const draw = loadPlay.pipe(
        Effect.flatMap(({ randomizePuzzle }) =>
          randomizePuzzle(structuredClone(source))
        ),
        Random.withSeed(4242)
      );

      observe("draw", await Effect.runPromise(draw));
      observe("replay", await Effect.runPromise(draw));
    } catch (error) {
      observe("failure", String(error));
    }
  },
  check: (_, trace, pool) => {
    const rack = trace[0]?.value;

    if (!Schema.is(Puzzle)(rack)) {
      return violation("draw", "invalid catalog rack", "fresh Puzzle");
    }

    if (!playableBag(rack, pool)) {
      return violation("draw", "changed catalog source", "playable bag");
    }

    if (!hiddenFaces(rack, pool)) {
      return violation("draw", "wrong hidden faces", "hidden faces");
    }

    if (!decoyFaces(rack)) {
      return violation("draw", "wrong decoy faces", "decoy faces");
    }

    return differs("replay", "seed replay", trace[1]?.value, rack) ?? pass;
  },
  calibrations: [
    {
      name: "lose the replay",
      law: "seed replay",
      history: { enumerated: 0 },
      corrupt: (trace) => trace.slice(0, 1),
    },
  ],
});
