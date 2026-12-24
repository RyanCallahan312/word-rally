/**
 * Rejected commands leave the host's next deal intact. We check
 * src/rooms/play.ts#play at each receipt and the next successful Countdown.
 *
 * ```ts
 * play(storage, emptyLobby, host, start, now, next) // → Wait for players
 * play(storage, lobby, player, start, now, next) // → Wrong role
 * play(storage, lobby, host, staleStart, now, next) // → Round closed
 * play(storage, lobby, host, start, now, next) // → same five racks as a clean start
 * ```
 *
 * A Wait for players receipt is a rejection for the caller even though the
 * machine accepts the event: the host stays in the lobby without a deal.
 * Drawing and discarding racks here would change a later valid start.
 *
 * For every seeded successful Start, removing earlier rejected commands
 * must preserve the whole deal (rooms.test.ts and campaign.machine.test.ts).
 * The prefix predicts the receipts and lobby state. We compare each rack
 * with and without empty-lobby waits, stale starts, a player attempting
 * Start, and a display attempting to guess, including their tile order.
 *
 * One host and one player use fresh IDs below the throttle. Receipt replay,
 * rate limiting and unrelated random draws are outside the comparison.
 */
import { differs, oracleProperty, pass } from "@tanstack/oracles";
import { GameState } from "@word-rally/core/game";
import { Admission, Command } from "@word-rally/core/protocol";
import { RuntimeContext } from "alchemy/RuntimeContext";
import { DateTime, Effect, Random, Schema } from "effect";
import { Digest } from "effect/crypto";
import * as fc from "fast-check";

import { loadModule } from "./support/load-module.ts";

const loadPlay = await loadModule(import("../src/rooms/play.ts"));
const loadSeats = await loadModule(import("../src/rooms/seats.ts"));

// Start with fresh storage and seat identities. The remaining deck alone
// omits level one, which moves to the current puzzle.
const launch = (waits: number, stale: number, populated = false) =>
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

    if (populated) {
      // With a live player, role, campaign and command kind independently
      // decide whether an attempt may consume the next deal.
      const attempts = [
        [
          1,
          Command.cases.StartCampaign.make({ campaign: "game", id: "player" }),
        ],
        [0, Command.cases.StartCampaign.make({ campaign: "past", id: "old" })],
        [
          0,
          Command.cases.SubmitGuess.make({
            campaign: "game",
            round: "game.1",
            word: "CAT",
            id: "guess",
          }),
        ],
      ] as const;

      for (const [index, command] of attempts) {
        const member = room.seats[index];

        if (!member) {
          return yield* Effect.fail("missing lobby member");
        }

        const turn = yield* play(storage, room, member, command, at, "next");
        ({ room } = turn);
        replies.push({
          outcome: turn.reply.outcome,
          lobby: GameState.guards.Lobby(room.game),
        });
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

// The caller's rejection is a receipt and a lobby, not the machine's
// internal decline branch. Keep both runs below throttling and give every
// attempt a fresh ID so neither replay nor rate limiting masks a draw.
const Prefix = Schema.Struct({
  waits: Schema.Int,
  stale: Schema.Int,
  populated: Schema.Boolean,
  seed: Schema.Int,
});

type PrefixData = typeof Prefix.Type;

const rejectionLaw = "rejected commands cannot influence the next puzzle deal";

oracleProperty({
  id: rejectionLaw,
  owns: ["src/rooms/play.ts#play"],
  law: {
    statement:
      "For every seeded host Start after Wait for players, Wrong role or Round closed receipts, removing those rejected commands preserves the entire successful Countdown deal.",
    authority:
      "test/rooms.test.ts: rejected commands cannot influence the next puzzle deal; ../core/test/campaign.machine.test.ts: an empty lobby accepts Start to explain why it cannot deal.",
    limits:
      "One host, up to seven empty-lobby attempts, then optional rejected commands with Ada online. No rate limiting, repeated IDs or claim about unrelated random draws.",
  },
  histories: {
    arbitrary: fc.record({
      waits: fc.integer({ min: 0, max: 4 }),
      stale: fc.integer({ min: 0, max: 3 }),
      populated: fc.boolean(),
      seed: fc.integer(),
    }),
    runs: 25,
    fixedSeeds: [4242],
    states: ["wait", "repeated wait", "stale only", "populated"],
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
        name: "online player",
        enters: ["populated"],
        build: (base): PrefixData => ({ ...base, populated: true }),
      },
      {
        name: "past campaign",
        enters: ["stale only"],
        build: (base): PrefixData => ({
          ...base,
          waits: 0,
          populated: false,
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

    if (
      replies.some((reply) => reply.lobby && reply.outcome === "Wrong role")
    ) {
      states.push("populated");
    } else if (stale > 0) {
      states.push(waits > 0 ? "mixed" : "stale only");
    }

    return states;
  },
  model: ({ waits, stale, populated }) => {
    const replies = Array.from({ length: waits + stale }, (_, i) => ({
      outcome: i < waits ? "Wait for players" : "Round closed",
      lobby: true,
    }));

    if (populated) {
      for (const outcome of ["Wrong role", "Round closed", "Wrong role"]) {
        replies.push({ outcome, lobby: true });
      }
    }

    return replies;
  },
  driver: async ({ waits, stale, populated, seed }, observe) => {
    try {
      const baseline = await launch(0, 0).pipe(
        Random.withSeed(seed),
        Effect.provide(RuntimeContext.phantom),
        Effect.runPromise
      );

      const prefixed = await launch(waits, stale, populated).pipe(
        Random.withSeed(seed),
        Effect.provide(RuntimeContext.phantom),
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
