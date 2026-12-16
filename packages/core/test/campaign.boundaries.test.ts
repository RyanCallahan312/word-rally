import assert from "node:assert/strict";

import { it } from "@effect/vitest";
import { missingPaths } from "@word-rally/test-support/schema-coverage";
import { DateTime, Effect, Option, Schema, SchemaAST, Struct } from "effect";
import { TestSchema } from "effect/testing";

import * as Game from "../src/game/campaign.ts";
import { Command, Theme } from "../src/protocol/wire.ts";
import { catalog } from "../src/puzzle/catalog.ts";
import { make } from "../src/puzzle/rack.ts";

const request = { campaign: "day", version: 1 as const };
const start = Command.cases.StartCampaign.make({ ...request, id: "start" });
const leave = Command.cases.Leave.make({ ...request, id: "leave" });
const replay = Command.cases.PlayAgain.make({ ...request, id: "replay" });
const dealt = DateTime.makeUnsafe(0);
const open = DateTime.makeUnsafe(3000);
const end = DateTime.makeUnsafe(78_000);

const deck = [
  make(
    3,
    "TPALXEN",
    "X",
    [2],
    "ANT NET PEN TEN LEAP PANE PLANE PLANT PLATE PLANET",
    "PAN"
  ),
  make(
    4,
    "KITCHENZ",
    "Z",
    [0, 3],
    "HIT ICE NET HEN KIN TEN TIN INK HINT NECK THIN KITCHEN",
    "KIT"
  ),
  make(
    5,
    "PICTUREXZ",
    "XZ",
    [2, 4],
    "CUT CUP PIE PET TIE PIT TIP CURE RICE TRIP PRICE PICTURE",
    "RIP"
  ),
];

const lobby = () =>
  Game.lobby("day", [{ name: "Kai", online: true, points: 0, finds: 0 }]);

const countdown = Game.decide(lobby(), null, start, dealt, deck).pipe(
  Effect.map(Struct.get("state"))
);

const nextLevel = (round: string) =>
  Command.cases.NextLevel.make({ ...request, id: `next-${round}`, round });

const guess = (word: string, round = "day.3") =>
  Command.cases.SubmitGuess.make({
    ...request,
    id: word,
    round,
    word,
  });

const playing = Effect.fnUntraced(function* playing(
  ...words: readonly string[]
) {
  let game = yield* Game.advance(yield* countdown, open);

  for (const word of words) {
    game = (yield* Game.decide(game, "Kai", guess(word), open)).state;
  }

  return game;
});

const passed = playing("TEN", "PEN", "NET", "PLANT", "PLATE").pipe(
  Effect.flatMap((game) => Game.advance(game, end))
);

it.effect(
  "round-trips every persisted phase, including a board with a discovery",
  () =>
    Effect.gen(function* roundTrip() {
      const stored = Schema.fromJsonString(Game.GameState);
      const encode = Schema.encodeEffect(stored);
      const decode = new TestSchema.Asserts(stored).decoding();
      const round = yield* playing("PLANT");
      const cleared = yield* passed;
      const next = yield* Game.decide(cleared, null, nextLevel("day.3"), end);
      const departed = yield* Game.decide(round, "Kai", leave, open);

      const corpus: Schema.Json[] = [];

      for (const game of [
        lobby(),
        yield* countdown,
        round,
        departed.state,
        yield* Game.advance(yield* countdown, DateTime.makeUnsafe(53_000)),
        cleared,
        next.state,
        yield* Game.advance(round, end),
        yield* Game.expire(round),
      ]) {
        const state =
          "puzzle" in game
            ? { ...game, revealed: game.revealed ?? false }
            : game;

        const themed = yield* Schema.decodeEffect(Game.GameState)({
          ...state,
          theme: "01",
          themes: ["01", "40"],
          themeQueue: ["40"],
        });

        const encoded = yield* Schema.encodeEffect(Game.GameState)(themed);
        assert.deepEqual(
          yield* Schema.decodeEffect(Game.GameState)(encoded),
          themed
        );
        corpus.push(encoded);
        const json = yield* encode(game);
        yield* decode.succeedEffect(json, game);
      }

      // Countdown forbids discoveries and Expired requires an empty roster.
      assert.deepEqual(
        missingPaths(SchemaAST.toEncoded(Game.GameState.ast), corpus),
        ["$ member 1.finds[]", "$ member 5.players[]"]
      );
    })
);

it.effect(
  "restores every v1 theme without changing a live board and rejects unknown IDs",
  () =>
    Effect.gen(function* savedThemes() {
      const game = yield* playing("TEN");
      const restore = Schema.decodeUnknownEffect(Game.GameState);
      const encode = Schema.encodeEffect(Game.GameState);

      const curated = new Set([
        "classic",
        "01",
        "02",
        "04",
        "05",
        "07",
        "14",
        "17",
        "18",
        "20",
        "22",
        "26",
        "27",
        "32",
        "33",
        "37",
        "40",
        "41",
        "49",
        "61",
        "62",
        "63",
        "64",
        "65",
      ]);

      assert.deepEqual(new Set(Theme.literals), curated);

      const ids = Array.from({ length: 80 }, (_, i) =>
        String(i + 1).padStart(2, "0")
      );

      for (const theme of ["classic", ...ids]) {
        const saved = yield* restore({ ...game, theme });

        const expected = {
          ...game,
          theme: curated.has(theme) ? theme : "classic",
        };

        assert.deepEqual(saved, expected, theme);
        assert.deepEqual(yield* encode(saved), expected, theme);
      }

      for (const theme of ["00", "1", "81", "Classic", "03\n", null, 3]) {
        assert.ok(
          Option.isNone(
            Schema.decodeUnknownOption(Game.GameState)({ ...game, theme })
          )
        );
      }
    })
);

it.effect(
  "continues a pre-machine game with a departed finder and a partially revealed rack",
  () =>
    Effect.gen(function* resumePreviousVersion() {
      // Compat: Serialized by b209d66 after Kai found RICE and left the level-five board.
      const previous = `{
      "phase":"Playing","campaign":"day",
      "players":[
        {"name":"Kai","online":false,"points":6,"finds":1},
        {"name":"Ren","online":true,"points":0,"finds":0}
      ],
      "total":6,"deck":[],
      "puzzle":{
        "level":5,
        "tiles":[
          {"face":"P","hidden":false,"decoy":false},
          {"face":"I","hidden":false,"decoy":false},
          {"face":"C","hidden":false,"decoy":false},
          {"face":"T","hidden":false,"decoy":false},
          {"face":"U","hidden":true,"decoy":false},
          {"face":"R","hidden":false,"decoy":false},
          {"face":"E","hidden":false,"decoy":false},
          {"face":"X","hidden":false,"decoy":true},
          {"face":"Z","hidden":false,"decoy":true}
        ],
        "answers":["CUT","CUP","PIE","PET","TIE","PIT","TIP","CURE","RICE","TRIP","PRICE","PICTURE"],
        "seconds":60,"percent":55
      },
      "start":3000,"end":63000,"finds":[{"word":"RICE","finder":"Kai"}],"score":6,"target":41
    }`;

      const saved = yield* Schema.decodeEffect(
        Schema.fromJsonString(Game.GameState)
      )(previous);

      assert.deepEqual(
        saved,
        yield* Schema.decodeEffect(Schema.fromJsonString(Schema.Json))(previous)
      );
      assert.equal(Game.deadline(saved), 43_000);

      const tie = yield* Game.decide(
        saved,
        "Ren",
        guess("RICE", "day.5"),
        open
      );

      assert.equal(tie.outcome, "Already found");
      assert.equal(tie.finder, "Kai");
      assert.deepEqual(tie.state, saved);

      const scored = yield* Game.decide(
        tie.state,
        "Ren",
        guess("CUT", "day.5"),
        open
      );

      assert.equal(scored.outcome, "Scored");
      assert.equal(scored.state.total, 11);
      assert.equal(Game.deadline(scored.state), 43_000);
      assert.equal(Game.snapshot(scored.state, 5, open).tiles[4]?.face, "U");
      assert.equal(Game.snapshot(scored.state, 5, open).tiles[7]?.decoy, false);

      const revealed = yield* Game.advance(
        scored.state,
        DateTime.makeUnsafe(43_000)
      );

      assert.equal(Game.deadline(revealed), 63_000);
      assert.equal(
        Game.snapshot(revealed, 6, DateTime.makeUnsafe(43_000)).tiles[7]?.decoy,
        true
      );
      assert.equal(
        Game.snapshot(revealed, 6, DateTime.makeUnsafe(43_000)).tiles[8]?.decoy,
        true
      );
    })
);

it.effect("rejects damaged persisted state before resuming the game", () =>
  Effect.gen(function* corruption() {
    const read = Schema.decodeUnknownOption(Game.GameState);
    const game = yield* playing("TEN");
    const cleared = yield* passed;
    const expired = yield* Game.expire(game);
    assert.ok(Game.GameState.isAnyOf(["Playing"])(game));
    assert.ok(Game.GameState.isAnyOf(["Results"])(cleared));
    const { puzzle } = game;
    const perfect = yield* playing(...puzzle.answers);

    const revealed = yield* Game.advance(
      yield* countdown,
      DateTime.makeUnsafe(53_000)
    );

    const [player] = game.players;
    assert.ok(player);

    const incorrectPlayer = (points: number, finds: number) => [
      { ...player, points, finds },
    ];

    for (const invalid of [
      { ...lobby(), campaign: "" },
      { ...lobby(), campaign: "a".repeat(81) },
      { ...lobby(), total: 1 },
      { ...lobby(), players: incorrectPlayer(1, 0) },
      { ...lobby(), players: incorrectPlayer(0, 1) },
      { ...expired, total: 1 },
      { ...expired, players: lobby().players },
      Struct.omit(game, ["phase"]),
      { ...game, phase: "Unknown" },
      { ...game, phase: "Results" },
      { ...game, phase: "Countdown" },
      { ...game, revealed: true },
      { ...revealed, phase: "Countdown" },
      { ...perfect, phase: "Playing" },
      { ...cleared, phase: "Final" },
      { ...cleared, deck: [] },
      { ...game, start: game.end + 1 },
      { ...game, end: game.end - 1 },
      { ...game, score: 3.5 },
      { ...game, score: game.score + 1 },
      { ...game, players: incorrectPlayer(3, 0) },
      { ...game, players: incorrectPlayer(2, 1), total: 2 },
      { ...game, finds: [{ finder: "Kai" }] },
      { ...game, finds: [{ word: "TEN" }] },
      { ...game, finds: [{ word: "TEN", finder: "" }] },
      { ...game, finds: [{ word: "TEN", finder: "Rin" }] },
      { ...game, finds: [{ word: "SEA", finder: "Kai" }] },
      { ...game, finds: [{ word: "ENT", finder: "Kai" }] },
      { ...game, puzzle: { ...puzzle, level: 0 } },
      { ...game, puzzle: { ...puzzle, tiles: [] } },
      { ...game, puzzle: { ...puzzle, seconds: 1 } },
      { ...game, puzzle: { ...puzzle, percent: 0 } },
      { ...game, puzzle: { ...puzzle, answers: [] } },
      { ...game, puzzle: { ...puzzle, answers: [...puzzle.answers, "TEN"] } },
      { ...game, deck: [{ ...deck[1], answers: [] }] },
      { ...game, deck: [puzzle] },
      { ...game, deck: catalog.slice(0, 2) },
      { ...game, deck: [deck[0], deck[1]] },
      { ...game, deck: [deck[2], deck[1]] },
    ]) {
      assert.ok(Option.isNone(read(invalid)));
    }
  })
);

it.effect(
  "rejects concealed discoveries and unearned carryover on restore",
  () =>
    Effect.gen(function* ledger() {
      const scored = yield* playing("ANT");

      const first = yield* Game.decide(
        lobby(),
        null,
        start,
        dealt,
        catalog.slice(0, 5)
      );

      const [puzzle] = deck;
      const [player] = scored.players;
      assert.ok(puzzle && player);
      assert.equal(scored.phase, "Playing");
      assert.equal(scored.score, 3);
      assert.ok(Schema.is(Game.GameState)(scored));

      const standing = (points: number, finds: number) => ({
        players: [{ ...player, points, finds }],
        total: points,
      });

      for (const invalid of [
        { ...scored, puzzle },
        { ...scored, ...standing(6, 1) },
        { ...scored, ...standing(3, 2) },
        { ...scored, ...standing(5, 2) },
        { ...scored, ...standing(8, 3) },
        { ...first.state, ...standing(3, 1) },
      ]) {
        assert.ok(!Schema.is(Game.GameState)(invalid));
      }

      assert.ok(Schema.is(Game.GameState)({ ...scored, ...standing(6, 2) }));
      assert.ok(Schema.is(Game.GameState)({ ...scored, ...standing(9, 3) }));
    })
);

it.effect(
  "a restored multiplayer ledger credits the actual finder even when totals balance",
  () =>
    Effect.gen(function* transfer() {
      // Why: The room compares lowercase names. These two differ even though their uppercase spellings coincide.
      const players = ["Maß", "Mass"].map((name) => ({
        name,
        online: true,
        points: 0,
        finds: 0,
      }));

      const { state } = yield* Game.decide(
        Game.lobby(request.campaign, players),
        null,
        start,
        dealt,
        deck
      );

      const scored = yield* Game.decide(state, "Maß", guess("TEN"), open);
      assert.equal(scored.outcome, "Scored");
      const stored = Schema.fromJsonString(Game.GameState);
      const encoded = yield* Schema.encodeEffect(stored)(scored.state);
      const restored = yield* Schema.decodeEffect(stored)(encoded);
      assert.deepEqual(restored, scored.state);
      assert.ok(Game.GameState.guards.Playing(restored));

      const reassigned = {
        ...restored,
        finds: [{ finder: "Mass", word: "TEN" }],
      };

      assert.ok(!Schema.is(Game.GameState)(reassigned));
    })
);

it.effect(
  "a restored board reports the inconsistent part of its ledger or deck",
  () =>
    Effect.gen(function* ledgerIntegrity() {
      const two = yield* playing("TEN", "NET");
      assert.equal(two.phase, "Playing");
      const [first] = two.finds;
      const [next] = two.deck;
      assert.ok(first && next);

      for (const [invalid, reason] of [
        [{ ...two, finds: [{ word: first.word }] }, /finder/u],
        [{ ...two, finds: [{ finder: first.finder }] }, /word/u],
        [
          { ...two, finds: [first, first] },
          /Each word can be discovered only once/u,
        ],
        [{ ...two, deck: [next, next] }, /strictly increasing order/u],
        [{ ...two, total: two.total + 1 }, /player scores/u],
        [
          { ...two, target: two.target + 1 },
          /dealt levels, target and duration/u,
        ],
      ] as const) {
        const error = yield* Effect.flip(
          Schema.decodeUnknownEffect(Game.GameState)(invalid)
        );

        assert.match(error.message, reason);
      }
    })
);

it.effect("dealt levels must increase but may skip levels", () =>
  Effect.gen(function* deckOrder() {
    const [first, second, third] = deck;
    assert.ok(first && second && third);
    const room = lobby();

    for (const invalid of [
      [first, first],
      [second, first],
      [first, third, second],
    ]) {
      const error = yield* Effect.flip(
        Game.decide(room, null, start, dealt, invalid)
      );

      assert.ok("boundary" in error);
      assert.equal(error.boundary, "event");
    }

    const accepted = yield* Game.decide(room, null, start, dealt, [
      first,
      third,
    ]);

    assert.equal(accepted.outcome, "OK");
    assert.equal(accepted.state.phase, "Countdown");
    assert.deepEqual(accepted.state.deck, [third]);
  })
);

it.effect(
  "a fresh command ID cannot replay a discovery from the previous level",
  () =>
    Effect.gen(function* staleGuess() {
      const next = yield* Game.decide(
        yield* passed,
        null,
        nextLevel("day.3"),
        end
      );

      const now = DateTime.add(end, { seconds: 3 });

      const stale = Command.cases.SubmitGuess.make({
        ...guess("TEN"),
        id: "fresh",
      });

      const denied = yield* Game.decide(next.state, "Kai", stale, now);
      assert.equal(denied.outcome, "Round closed");
      assert.equal(denied.state.phase, "Playing");
      assert.equal(denied.state.score, 0);

      const current = Command.cases.SubmitGuess.make({
        ...stale,
        id: "current",
        round: "day.4",
      });

      const accepted = yield* Game.decide(denied.state, "Kai", current, now);
      assert.equal(accepted.outcome, "Scored");
    })
);

it.effect(
  "a decision requires the updated state and the credit fields used by the receipt",
  () =>
    Effect.gen(function* decisionFields() {
      const decision = yield* Game.decide(
        yield* playing(),
        "Kai",
        guess("TEN"),
        open
      );

      const decode = Schema.decodeUnknownOption(Game.DecisionSchema);
      assert.deepEqual(decode(decision), Option.some(decision));

      for (const field of ["state", "outcome", "finder", "points"] as const) {
        assert.ok(Option.isNone(decode(Struct.omit(decision, [field]))));
      }
    })
);

it.effect(
  "a host departure erases the board and prevents stale commands from reviving it",
  () =>
    Effect.gen(function* departure() {
      const result = yield* Game.decide(
        yield* playing("PLANT"),
        null,
        leave,
        open
      );

      const { state } = result;
      assert.equal(result.outcome, "Left");
      assert.deepEqual(state, {
        campaign: "day",
        phase: "Expired",
        players: [],
        total: 0,
      });
      assert.equal(Game.deadline(state), undefined);
      assert.deepEqual(yield* Game.advance(state, end), state);
      const board = Game.snapshot(state, 8, end);
      assert.equal(board.phase, "Expired");
      assert.deepEqual(board.slots, []);
      assert.deepEqual(board.tiles, []);

      for (const command of [start, replay, guess("PEN")]) {
        const rejected: Game.Decision = yield* Game.decide(
          state,
          null,
          command,
          end,
          deck,
          "night"
        );

        assert.equal(rejected.outcome, "Round closed");
        assert.deepEqual(rejected.state, state);
        assert.equal(Game.receipt(command.id, 8, rejected).id, command.id);
      }
    })
);

it.effect(
  "host controls require the right phase, deck and round identity",
  () =>
    Effect.gen(function* controls() {
      assert.deepEqual(Game.lobby("day").players, []);
      const room = lobby();
      assert.equal(
        (yield* Game.decide(room, null, start, dealt)).outcome,
        "Round closed"
      );
      const round = yield* playing("TEN");

      for (const command of [start, nextLevel("day.3"), replay]) {
        const rejected = yield* Game.decide(
          round,
          null,
          command,
          open,
          deck,
          "night"
        );

        assert.equal(rejected.outcome, "Round closed");
        assert.deepEqual(rejected.state, round);
      }

      const stale = yield* Game.decide(
        yield* passed,
        null,
        nextLevel("day.2"),
        end
      );

      assert.equal(stale.outcome, "Round closed");
      assert.equal(stale.state.phase, "Results");
      const final = yield* Game.advance(round, end);
      assert.equal(final.phase, "Final");
      assert.equal(
        (yield* Game.decide(final, null, replay, end)).outcome,
        "Round closed"
      );
    })
);

it.effect(
  "a delayed host departure from the previous campaign cannot end the replay",
  () =>
    Effect.gen(function* staleDeparture() {
      const final = yield* Game.advance(yield* playing("TEN"), end);

      const night = (yield* Game.decide(final, null, replay, end, [], "night"))
        .state;

      assert.equal(night.campaign, "night");
      const stale = yield* Game.decide(night, null, leave, end);
      assert.deepEqual(stale.state, night);
      const receipt = Game.receipt(leave.id, 17, stale);
      assert.equal(receipt.outcome, "Round closed");
      assert.equal(receipt.id, "leave");
      assert.equal(receipt.revision, 17);
    })
);

it.effect(
  "reveals the decoy count but rejects playable words outside the answer list",
  () =>
    Effect.gen(function* decoys() {
      const round = yield* playing();
      const board = Game.snapshot(round, 2, open);
      assert.equal(board.decoys, 1);
      assert.ok(board.tiles.every((tile) => !tile.decoy));
      const miss = yield* Game.decide(round, "Kai", guess("APE"), open);
      assert.equal(miss.outcome, "Outside puzzle");
      assert.deepEqual(miss.state, round);
    })
);
