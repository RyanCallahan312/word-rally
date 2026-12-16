/**
 * Fresh racks keep every playable copy and use distinct faces where
 * possible. We check src/rooms/play.ts#randomizePuzzle and src/rooms/play.ts#deal
 * at return and src/rooms/play.ts#play at the next successful Countdown.
 *
 * ```ts
 * randomizePuzzle(puzzle)
 *   // → same playable bag and non-tile fields
 *   // → two distinct hidden faces when level five has two faces
 *   // → distinct visible decoys outside the bag
 *   // → a fresh Puzzle
 * deal.pipe(Random.withSeed(7)) // → reproducible five-level deck
 * play(storage, room, host, start, now, next) // → same deal after rejected starts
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
 * A sweep visits the whole catalog; smaller histories isolate one entry.
 * Synthetic level fives vary both faces, including collisions. We compare
 * bags rather than predict a shuffle, and match a dealt rack against all
 * eligible catalog sources. For every seeded successful
 * Start, removing earlier rejected starts must preserve the whole deal.
 * A Wait for players receipt is a rejection for the caller even though the
 * machine accepts the event: the host stays in the lobby without a deal.
 * We compare Countdown racks with and without this prefix or stale starts.
 *
 * No distribution or particular shuffle is promised. Invalid inputs are
 * outside the fresh Puzzle domain. Fresh IDs and at most eight attempts
 * keep replay and throttling outside the comparison.
 */
import { differs, oracleProperty, pass, violation } from "@tanstack/oracles";
import type { GeneratedHistories, Observation } from "@tanstack/oracles";
import { catalog } from "@word-rally/core/catalog";
import { GameState } from "@word-rally/core/game";
import { Admission, Command } from "@word-rally/core/protocol";
import { Puzzle, make } from "@word-rally/core/puzzle";
import type { PuzzleData } from "@word-rally/core/puzzle";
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
});

type Draw = typeof DrawSchema.Type;

const letter = fc.integer({ min: 65, max: 90 });

const histories: GeneratedHistories<Draw> = {
  arbitrary: fc.record({
    index: fc.integer({ min: -1, max: catalog.length - 1 }),
    seed: fc.integer(),
    first: letter,
    second: letter,
  }),
  states: ["whole catalog", "one face", "two faces"],
  measured: ["single entry"],
  constructed: [
    {
      name: "catalog",
      enters: ["whole catalog"],
      build: (base) => ({ ...base, index: -1 }),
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

// Prefixes witness coverage even on a collision. -1 selects the sweep.
const resolve = ({ first, second, seed, index }: Draw) => {
  const rack =
    String.fromCodePoint(first).repeat(7) +
    String.fromCodePoint(second).repeat(2);

  const words = Array.from({ length: 7 }, (_, i) => rack.slice(0, i + 3));
  const synthetic = make(5, rack, "", [0, 1], words.join(" "));

  const selected = index === -1 ? catalog : catalog.slice(index, index + 1);

  return {
    seed,
    inputs: [synthetic, ...selected],
  };
};

type Plan = ReturnType<typeof resolve>;

const faces = (p: PuzzleData) =>
  p.tiles.filter((t) => !t.decoy).map((t) => t.face);

const reached = (_plan: Plan, trace: readonly Observation[]) => {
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

  const entries = new Set(
    trace.flatMap(({ checkpoint }) =>
      checkpoint.startsWith("catalog ") ? [checkpoint] : []
    )
  );

  if (entries.size === catalog.length) {
    states.push("whole catalog");
  }

  if (entries.size === 1) {
    states.push("single entry");
  }

  return states;
};

// Start with fresh storage and seat identities. The remaining deck alone
// omits level one, which moves to the current puzzle.
const launch = (waits: number, stale: number) =>
  Effect.gen(function* launchCampaign() {
    const { play } = yield* loadPlay;

    const { attach, empty, reserve } = yield* loadSeats;

    const at = DateTime.makeUnsafe(0);
    const log = new Map<string, unknown>();

    const storage: Parameters<typeof play>[0] = {
      read: (key) => Effect.sync(() => log.get(key)),
      record: (key, entry) =>
        Effect.sync(() => {
          log.set(key, entry);
        }),
    };

    let room = empty("game", at);
    const replies = [];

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

      if (key === "host") {
        for (let i = 0; i < waits + stale; i += 1) {
          const [display] = room.seats;

          if (!display) {
            return yield* Effect.fail("display missing");
          }

          const attempt = yield* play(
            storage,
            room,
            display,
            Command.cases.StartCampaign.make({
              campaign: i < waits ? "game" : "past",
              id: `attempt-${i}`,
            }),
            at,
            "next"
          );

          ({ room } = attempt);
          replies.push({
            outcome: attempt.reply.outcome,
            lobby: GameState.guards.Lobby(room.game),
          });
        }
      }
    }

    const [host] = room.seats;

    if (!host) {
      return yield* Effect.fail("host missing");
    }

    const turn = yield* play(
      storage,
      room,
      host,
      Command.cases.StartCampaign.make({ campaign: "game", id: "start" }),
      at,
      "next"
    );

    const { game } = turn.room;

    return {
      replies,
      outcome: turn.reply.outcome,
      racks: GameState.guards.Countdown(game)
        ? [game.puzzle, ...game.deck]
        : [],
    };
  }).pipe(Effect.provide(Digest.layerWebCrypto));

const start = launch(0, 0).pipe(Effect.map((result) => result.racks));

const driver = async (
  { inputs, seed }: Plan,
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

      const direct = yield* deal;
      const journal = yield* start;

      return [...singles, ...direct, ...journal];
    }).pipe(Random.withSeed(seed), Effect.runPromise);

    for (const [i, rack] of racks.entries()) {
      observe(i > 0 && i < inputs.length ? `catalog ${i}` : `rack ${i}`, rack);
    }
  } catch (error) {
    observe("failure", String(error));
  }
};

// Each slot admits its own input or any source in its catalog level.
// The hidden budget is the input count, not a call to difficulty.
const model = ({ inputs }: Plan) => {
  const pools = [1, 2, 3, 4, 5].map((level) =>
    catalog.filter((p) => p.level === level)
  );

  return [...inputs.map((p) => [p]), ...pools, ...pools];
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
  check: checkRacks("playable bag", (p, pool) =>
    pool.some((source) => !differs("bag", "playable bag", bag(p), bag(source)))
  ),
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
  check: checkRacks("hidden faces", (p, pool) =>
    pool.some(
      (source) =>
        hidden(p).length === hidden(source).length &&
        new Set(hidden(p)).size ===
          Math.min(hidden(source).length, new Set(faces(p)).size)
    )
  ),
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
  owns: [
    "src/rooms/play.ts#pickDecoys",
    "src/rooms/play.ts#randomizePuzzle",
    "src/rooms/play.ts#deal",
  ],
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
  check: checkRacks(
    "decoy faces",
    (p) =>
      new Set(decoys(p).map((t) => t.face)).size === decoys(p).length &&
      decoys(p).every((t) => !t.hidden && !faces(p).includes(t.face))
  ),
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
    limits,
  },
  histories,
  resolve,
  reached,
  driver,
  model,
  check: checkRacks("fresh Puzzle", Schema.is(Puzzle)),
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
  model: ({ inputs }) => inputs.length + 10,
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

// The caller's rejection is a receipt and a lobby, not the machine's
// internal decline branch. Keep both runs below throttling and give every
// attempt a fresh ID so neither replay nor rate limiting masks a draw.
const Prefix = Schema.Struct({
  waits: Schema.Int,
  stale: Schema.Int,
  seed: Schema.Int,
});

type PrefixData = typeof Prefix.Type;

const rejectionLaw = "rejected commands cannot influence the next puzzle deal";

oracleProperty({
  id: rejectionLaw,
  owns: ["src/rooms/play.ts#play"],
  law: {
    statement:
      "For every seeded host Start after Wait for players or Round closed receipts, removing those rejected starts preserves the entire successful Countdown deal.",
    authority:
      "test/rooms.test.ts: rejected commands cannot influence the next puzzle deal; ../core/test/campaign.machine.test.ts: an empty lobby accepts Start to explain why it cannot deal.",
    limits:
      "One host, zero to four empty-lobby starts then zero to four stale starts before Ada joins. No rate limiting, repeated IDs or claim about unrelated random draws.",
  },
  histories: {
    arbitrary: fc.record({
      waits: fc.integer({ min: 0, max: 4 }),
      stale: fc.integer({ min: 0, max: 4 }),
      seed: fc.integer(),
    }),
    runs: 25,
    fixedSeeds: [4242],
    states: ["wait", "repeated wait", "stale only"],
    measured: ["mixed"],
    constructed: [
      {
        name: "empty lobby",
        enters: ["wait"],
        build: (base): PrefixData => ({
          ...base,
          waits: Math.max(1, base.waits),
        }),
      },
      {
        name: "still empty",
        enters: ["repeated wait"],
        build: (base): PrefixData => ({
          ...base,
          waits: Math.max(2, base.waits),
        }),
      },
      {
        name: "past campaign",
        enters: ["stale only"],
        build: (base): PrefixData => ({
          ...base,
          waits: 0,
          stale: Math.max(1, base.stale),
        }),
      },
    ],
  },
  reached: (_, trace) => {
    const replies = trace[0]?.value;

    if (
      !Schema.is(
        Schema.Array(
          Schema.Struct({ outcome: Schema.String, lobby: Schema.Boolean })
        )
      )(replies)
    ) {
      return [];
    }

    const waits = replies.filter(
      (reply) => reply.lobby && reply.outcome === "Wait for players"
    ).length;

    const stale = replies.filter(
      (reply) => reply.lobby && reply.outcome === "Round closed"
    ).length;

    const states = [];

    if (waits > 0) {
      states.push("wait");
    }

    if (waits > 1) {
      states.push("repeated wait");
    }

    if (stale > 0) {
      states.push(waits > 0 ? "mixed" : "stale only");
    }

    return states;
  },
  model: ({ waits, stale }) =>
    Array.from({ length: waits + stale }, (_, i) => ({
      outcome: i < waits ? "Wait for players" : "Round closed",
      lobby: true,
    })),
  driver: async ({ waits, stale, seed }, observe) => {
    try {
      const baseline = await launch(0, 0).pipe(
        Random.withSeed(seed),
        Effect.runPromise
      );

      const prefixed = await launch(waits, stale).pipe(
        Random.withSeed(seed),
        Effect.runPromise
      );

      observe("rejections", prefixed.replies);
      observe("starts", [
        baseline.outcome,
        prefixed.outcome,
        baseline.racks.length,
        prefixed.racks.length,
      ]);

      for (const [index, puzzle] of baseline.racks.entries()) {
        observe(`level ${index + 1}`, puzzle);
        observe(`after rejection ${index + 1}`, prefixed.racks[index]);
      }
    } catch (error) {
      observe("failure", String(error));
    }
  },
  check: (_plan, trace, replies) => {
    const invalid =
      differs("rejections", rejectionLaw, trace[0]?.value, replies) ??
      differs("starts", rejectionLaw, trace[1]?.value, ["OK", "OK", 5, 5]);

    if (invalid) {
      return invalid;
    }

    for (let level = 1; level <= 5; level += 1) {
      const difference = differs(
        `level ${level}`,
        rejectionLaw,
        trace[2 * level + 1]?.value,
        trace[2 * level]?.value,
        "rejected start changed the next deal"
      );

      if (difference) {
        return difference;
      }
    }

    return pass;
  },
  calibrations: [
    {
      name: "substitute second rack after stale rejection",
      history: { constructed: "past campaign" },
      law: rejectionLaw,
      difference: "rejected start changed the next deal",
      corrupt: (trace) =>
        trace.map((item) =>
          item.checkpoint === "after rejection 1"
            ? { ...item, value: trace[4]?.value }
            : item
        ),
    },
  ],
});
