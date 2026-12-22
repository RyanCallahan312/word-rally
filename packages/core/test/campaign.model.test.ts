import assert from "node:assert/strict";

import { it } from "@effect/vitest";
import { Arbitrary, DateTime, Effect, Random, Schema, identity } from "effect";

import * as Game from "../src/game/campaign.ts";
import { Command } from "../src/protocol/wire.ts";
import type { CommandData, OutcomeData } from "../src/protocol/wire.ts";
import { catalog } from "../src/puzzle/catalog.ts";
import type { PuzzleData } from "../src/puzzle/rack.ts";
import {
  expectedSlots,
  expectedTiles,
  firstClaim,
  goal,
  standing,
  sum,
} from "./support/claim-ledger.ts";
import type { Claim } from "./support/claim-ledger.ts";

const seats = ["June", "Jay", "Bea"] as const;
const player = Schema.Literals(seats);
const slot = Schema.Int.check(Schema.isBetween({ minimum: 0, maximum: 15 }));

const Turn = Schema.TaggedUnion({
  Guess: { player, slot },
  Extra: { player, slot },
  Stale: {},
  Leave: {},
  Reveal: {},
  SkipLevel: { player },
});

const Round = Schema.Struct({
  rack: Schema.Int.check(Schema.isBetween({ minimum: 0, maximum: 49 })),
  turns: Schema.Array(Turn).check(Schema.isMaxLength(12)),
  finish: Schema.Literals(["timeout", "target", "perfect"]),
});

const roster = (claims: readonly Claim[], left: boolean) =>
  seats.map((name) => standing(claims, name, name !== "Bea" || !left));

const select = ({ rack }: Pick<typeof Round.Type, "rack">, index: number) => {
  const puzzle = catalog.filter(({ level }) => level === index + 1)[rack];
  assert.ok(puzzle);

  return puzzle;
};

// The model only stores first claims and a departure. Recompute both scoreboards
// from that history after each command, without reading engine state to plan moves.
const campaign = Effect.fnUntraced(function* campaign(
  deck: readonly PuzzleData[],
  checkpoint: (state: Game.State) => Game.State = identity
) {
  let claims: readonly Claim[] = [];
  let left = false;
  let state = Game.lobby("day", roster([], false));
  let now = 123;
  let revision = 0;

  const request = () => {
    revision += 1;

    return { version: 1 as const, campaign: "day", id: String(revision) };
  };

  const view = () => Game.snapshot(state, revision, DateTime.makeUnsafe(now));

  const send = Effect.fnUntraced(function* send(
    seat: string | null,
    command: CommandData,
    expected: OutcomeData,
    finder: string | null = null,
    award = 0
  ) {
    const result = yield* Game.decide(
      state,
      seat,
      command,
      DateTime.makeUnsafe(now),
      deck,
      "night"
    );

    state = checkpoint(result.state);
    const receipt = Game.receipt(command.id, revision, result);
    assert.equal(receipt.id, command.id);
    assert.equal(receipt.revision, revision);
    assert.equal(receipt.outcome, expected);
    assert.equal(receipt.finder, finder);
    assert.equal(receipt.points, award);
    const board = view();
    assert.equal(board.total, sum(claims));
    assert.deepEqual(board.players, roster(claims, left));
  });

  yield* send(null, Command.cases.StartCampaign.make(request()), "OK");

  const play = Effect.fnUntraced(function* play(
    puzzle: PuzzleData,
    plan: typeof Round.Type
  ) {
    const { answers, level } = puzzle;
    const round = `day.${level}`;
    const start = now + 3000;
    const end = start + puzzle.seconds * 1000;
    const revealAt = start + Math.floor(((end - start) * 2) / 3);

    const target = goal(puzzle);

    const finds = () => claims.filter((claim) => claim.level === level);

    const allFound = () =>
      answers.every((word) => finds().some((find) => find.word === word));

    const score = () => sum(finds());

    const nextLevel = () =>
      Command.cases.NextLevel.make({ ...request(), round });

    const guess = (word: string, id = round) =>
      Command.cases.SubmitGuess.make({ ...request(), round: id, word });

    const [first] = answers;
    assert.ok(first !== undefined);
    const countdown = view();
    assert.equal(countdown.phase, "Countdown");
    assert.equal(countdown.score, 0);
    assert.equal(countdown.target, 0);
    assert.deepEqual(countdown.slots, []);
    assert.deepEqual(countdown.tiles, []);
    assert.equal(Game.deadline(state), start);
    now = start - 1;
    yield* send("June", guess(first), "Round closed");
    now = start;
    state = checkpoint(yield* Game.advance(state, DateTime.makeUnsafe(now)));
    assert.equal(view().round, round);
    assert.equal(view().target, target);
    assert.equal(view().end, end);

    const checkSlots = (finished: boolean) => {
      const board = view();

      assert.deepEqual(board.slots, expectedSlots(answers, finds(), finished));

      const revealed = now >= revealAt;
      const tiles = expectedTiles(puzzle, finds(), revealed || finished);
      const hasDecoy = puzzle.tiles.some(({ decoy }) => decoy);

      const waiting =
        !revealed && (tiles.some(({ face }) => face === "?") || hasDecoy);

      assert.deepEqual(board.tiles, tiles);
      assert.equal(
        board.decoys,
        puzzle.tiles.filter((tile) => tile.decoy).length
      );
      const nextWake = waiting ? revealAt : end;
      assert.equal(Game.deadline(state), finished ? undefined : nextWake);
    };

    checkSlots(false);

    const submit = Effect.fnUntraced(function* submit(
      seat: typeof player.Type,
      word: string
    ) {
      const command = guess(` ${word.toLowerCase()} `);

      if (seat === "Bea" && left) {
        yield* send(seat, command, "Wrong role");
      } else {
        const { claims: updated, reply } = firstClaim(
          claims,
          puzzle,
          seat,
          word
        );

        claims = updated;
        const { outcome, finder, points } = reply;
        yield* send(seat, command, outcome, finder, points);
      }

      assert.equal(view().score, score());
    });

    const act = (turn: typeof Turn.Type) =>
      Turn.match(turn, {
        Extra: ({ player: seat, slot: index }) =>
          submit(seat, puzzle.extras?.[index] ?? "ZZZ"),
        Guess: ({ player: seat, slot: index }) =>
          submit(seat, answers[index] ?? "ZZZ"),
        Leave: () => {
          left = true;

          return send("Bea", Command.cases.Leave.make(request()), "Left");
        },
        Reveal: () =>
          Effect.gen(function* reveal() {
            now = revealAt;
            state = checkpoint(
              yield* Game.advance(state, DateTime.makeUnsafe(now))
            );
            assert.equal(Game.deadline(state), end);
            assert.deepEqual(
              view().tiles.map(({ face }) => face),
              puzzle.tiles.map(({ face }) => face)
            );
          }),
        Stale: () => send("June", guess(first, "day.0"), "Round closed"),
        SkipLevel: ({ player: seat }) => send(seat, nextLevel(), "Wrong role"),
      });

    for (const turn of plan.turns) {
      yield* act(turn);

      if (allFound()) {
        break;
      }

      assert.equal(view().phase, "Playing");
      checkSlots(false);
    }

    now = end - 1;

    for (const [index, word] of answers.entries()) {
      if (
        plan.finish === "timeout" ||
        allFound() ||
        (plan.finish === "target" && score() >= target)
      ) {
        break;
      }

      yield* submit(index % 2 ? "June" : "Jay", word);
      checkSlots(allFound());
    }

    const finished = allFound();
    const final = level === 5 || score() < target;
    const result = final ? "Final" : "Results";
    assert.equal(view().phase, finished ? result : "Playing");

    now = end;
    yield* send("Jay", guess(first), "Round closed");
    assert.equal(view().phase, result);
    assert.equal(Game.deadline(state), undefined);
    checkSlots(true);

    if (!final) {
      yield* send(null, nextLevel(), "OK");
      yield* send(null, nextLevel(), "Round closed");
    }

    return final;
  });

  const replay = Effect.gen(function* replay() {
    claims = [];
    yield* send(null, Command.cases.PlayAgain.make(request()), "OK");
    assert.equal(view().phase, "Lobby");
    assert.equal(view().campaign, "night");
    yield* send(
      null,
      Command.cases.StartCampaign.make(request()),
      "Round closed"
    );
    assert.equal(view().phase, "Lobby");
  });

  return { play, replay };
});

it.effect.prop(
  "tracks first finds, departures, deadlines and advancement against a multiplayer ledger",
  [Arbitrary.array(Arbitrary.schema(Round), { minLength: 5, maxLength: 5 })],
  ([plans]) =>
    Effect.gen(function* verifyLedger() {
      const deck = plans.map(select);
      const game = yield* campaign(deck);

      for (const [index, plan] of plans.entries()) {
        const puzzle = deck[index];
        assert.ok(puzzle);

        if (yield* game.play(puzzle, plan)) {
          break;
        }
      }

      yield* game.replay;
    }),
  { arbitrary: { seed: "campaign-ledger", runs: 60 } }
);

const stored = Schema.fromJsonString(Game.GameState);
const encode = Schema.encodeSync(stored);
const decode = Schema.decodeSync(stored);

const restore = (state: Game.State) => {
  const recovered = decode(encode(state));
  assert.deepEqual(recovered, state);

  return recovered;
};

it.effect.each([0, 5, 10, 15, 20, 25, 30, 35, 40, 49])(
  "resumes after every move through all five levels with catalog rack %i",
  (rack) =>
    Effect.gen(function* resumeEveryRack() {
      const deck = [0, 1, 2, 3, 4].map((level) => select({ rack }, level));
      const game = yield* campaign(deck, restore);

      for (const puzzle of deck) {
        const { level, answers } = puzzle;
        const [first, ...others] = yield* Random.shuffle(answers.keys());
        assert.ok(first !== undefined);

        const guess = (seat: typeof player.Type, index: number) =>
          Turn.cases.Guess.make({ player: seat, slot: index });

        const turns = [
          guess(level === 1 ? "Bea" : "June", first),
          guess("Jay", first),
          level === 1 ? Turn.cases.Leave.make({}) : Turn.cases.Stale.make({}),
          ...others
            .slice(0, 9)
            .map((index) => guess(index % 2 ? "Jay" : "June", index)),
        ];

        const plan = Round.make({ rack, turns, finish: "perfect" });
        const final = yield* game.play(puzzle, plan);
        assert.equal(final, level === 5);
      }

      yield* game.replay;
    }).pipe(Random.withSeed(`resume-rack-${rack}`))
);
