import assert from "node:assert/strict";

import { it } from "@effect/vitest";
import { Machine } from "@typeonce/effect-machine";
import { MachineTest } from "@typeonce/effect-machine/testing";
import {
  Arbitrary,
  Data,
  DateTime,
  Effect,
  Equal,
  Schema,
  Struct,
} from "effect";
import { expect } from "vitest";

import * as Game from "../src/game/campaign.ts";
import { Campaign, Events } from "../src/game/lifecycle.ts";
import { Command } from "../src/protocol/wire.ts";
import { make } from "../src/puzzle/rack.ts";
import { wordValue } from "./support/letter-values.ts";

const players = [{ name: "June", online: true, points: 0, finds: 0 }];
const campaign = "day";
const input = { campaign, players };

const multiplayerInput = {
  campaign,
  players: [...players, { name: "Jay", online: true, points: 0, finds: 0 }],
};

const round = "day.2";

const deck = [
  make(2, "ORANGES", "", [0], "AGE EAR GAS RAN SON ORANGES", "ROSE"),
  make(
    3,
    "TPALXEN",
    "X",
    [2],
    "ANT NET PEN TEN LEAP PANE PLANE PLANT PLATE PLANET"
  ),
];

const dealt = DateTime.makeUnsafe(0);
const open = DateTime.makeUnsafe(3000);
const revealAt = DateTime.makeUnsafe(63_000);
const end = DateTime.makeUnsafe(93_000);
const law = MachineTest.invariants(Campaign);

const submit = (player: string, word: string) =>
  Events.SubmitGuess({ player, round, word });

const events = [
  Events.SetTheme({ theme: "01" }),
  Events.SetTheme({ theme: "01", themes: ["classic", "01"] }),
  Events.StartCampaign({ now: dealt, deck }),
  Events.StartCampaign({ now: dealt, deck: [] }),
  Events.Wake({ now: open }),
  Events.Wake({ now: revealAt }),
  Events.Wake({ now: end }),
  Events.Wake({ now: DateTime.makeUnsafe(96_000) }),
  Events.Wake({ now: DateTime.makeUnsafe(171_000) }),
  submit("June", "ORANGES"),
  submit("June", "SON"),
  Events.SubmitGuess({ player: "June", round: "day.1", word: "AGE" }),
  Events.NextLevel({ round, now: end }),
  Events.NextLevel({ round: "day.1", now: end }),
  Events.PlayAgain({ campaign: "night" }),
  Events.Depart({ player: "June" }),
  Events.Expire(),
];

const invariants = [
  law.trace(
    "GameRoom owns all work and outbound commands",
    ({ trace }) =>
      trace.work.length === 0 &&
      trace.initial.plan.commands.length === 0 &&
      trace.steps.every(({ plan }) => plan.commands.length === 0)
  ),
  law.step(
    "changing theme preserves the board, clock, roster and points",
    ({ event, before, after }) => {
      if ("theme" in event) {
        const fixed = {
          ...Struct.omit(before.value, ["themes", "themeQueue"]),
          theme: event.theme,
        };

        const expected =
          event.themes && event.themes.length > 1
            ? { ...fixed, themes: event.themes }
            : fixed;

        return (
          Equal.equals(before.state, after.state) &&
          Equal.equals(expected, after.value)
        );
      }

      const draw =
        before.value.themes !== undefined &&
        before.state.path !== "Countdown" &&
        after.state.path === "Countdown";

      return draw
        ? before.value.theme !== after.value.theme
        : before.value.theme === after.value.theme;
    }
  ),
  law.step(
    "a replay changes campaign identity",
    ({ before, after }) =>
      before.state.path !== "Final" ||
      after.state.path !== "Lobby" ||
      before.value.campaign !== after.value.campaign
  ),
  law.step(
    "a score needs exactly one Scored receipt for the online submitter",
    ({ event, before, plan, after }) => {
      const [reply] = plan.emittedEvents;
      const delta = after.value.total - before.value.total;

      if (delta <= 0) {
        return (
          plan.emittedEvents.length <= 1 &&
          (reply?.points ?? 0) === 0 &&
          reply?.outcome !== "Scored"
        );
      }

      return (
        plan.emittedEvents.length === 1 &&
        reply?.outcome === "Scored" &&
        reply.points === delta &&
        "word" in event &&
        reply.finder === event.player &&
        before.value.players.some((p) => p.online && p.name === event.player)
      );
    }
  ),
  law.state(
    "every point belongs to a player and a discovery",
    ({ snapshot }) => {
      const { total, players: roster } = snapshot.value;
      const board = snapshot.state.value;

      return (
        total === roster.reduce((sum, p) => sum + p.points, 0) &&
        (!board ||
          board.score === wordValue(board.finds.map((f) => f.word).join("")))
      );
    }
  ),
  law.state(
    "only a cleared board with a successor permits advancement",
    ({ snapshot: { state } }) =>
      state.path !== "Results" ||
      (state.value.score >= state.value.target && state.value.deck.length > 0)
  ),
];

it("has no unreachable states or dead transitions", () => {
  assert.deepEqual(MachineTest.analyze(Campaign), []);
});

it.effect("conserves credit through repeated guesses, timeout and expiry", () =>
  Effect.gen(function* histories() {
    const words = Arbitrary.array(
      Arbitrary.schema(Schema.Literals(["SON", "ORANGES", "MISS"])),
      { minLength: 1, maxLength: 6 }
    );

    // Scenario generators consume decoded events, not deferred constructors.
    const event =
      Data.taggedEnum<Machine.Machine.InputEvent<typeof Campaign>>();

    const generated = MachineTest.scenarios(Campaign, {
      inputArbitrary: Arbitrary.Constant(multiplayerInput),
      eventsArbitrary: words.pipe(
        Arbitrary.map((guesses) => {
          const remaining = guesses.includes("SON")
            ? ["AGE", "EAR", "GAS", "RAN", "ORANGES"]
            : [];

          return [
            event.SetTheme({ theme: "01", themes: ["01"] }),
            event.SetTheme({ theme: "01", themes: ["classic", "01"] }),
            event.StartCampaign({ now: dealt, deck }),
            event.Wake({ now: open }),
            ...guesses.map((word) =>
              event.SubmitGuess({ player: "June", round, word })
            ),
            event.SubmitGuess({ player: "Jay", round, word: "ROSE" }),
            ...remaining.map((word) =>
              event.SubmitGuess({ player: "Jay", round, word })
            ),
            event.Wake({ now: end }),
            event.Expire(),
          ];
        })
      ),
    });

    const samples = yield* Arbitrary.sampleEffect(generated.arbitrary, {
      count: 24,
      seed: 42,
    });

    const traces = yield* Effect.forEach(
      samples,
      (scenario) => MachineTest.run(Campaign, scenario),
      { concurrency: 1 }
    );

    for (const trace of traces) {
      yield* MachineTest.assertInvariants(Campaign, trace, invariants);
    }

    // A timeout can also enter Results. Require a submission to close a board
    // that already has a bonus, and check both players' credit on that turn.
    const completion = traces
      .flatMap((trace) => trace.steps)
      .find(
        ({ before, after }) =>
          before.state.path === "Playing" &&
          after.state.path === "Results" &&
          after.state.value.finds.length > before.state.value.finds.length &&
          after.state.value.finds.some(
            (find) => find.word === "ROSE" && find.finder === "Jay"
          )
      );

    assert.ok(completion);
    assert.equal(completion.after.state.path, "Results");
    const { finds, puzzle } = completion.after.state.value;
    assert.deepEqual(
      new Set(finds.map((find) => find.word)),
      new Set([...puzzle.answers, "ROSE"])
    );
    assert.ok(
      completion.after.value.players.every((player) => player.points > 0)
    );

    // Both a cleared board (Results) and a loss (Final) must occur.
    assert.deepEqual(
      MachineTest.coverage(Campaign, traces).states.activation.misses,
      []
    );
  })
);

it.effect(
  "covers every campaign branch and conserves credit across wake, leave and replay",
  () =>
    Effect.gen(function* explore() {
      assert.deepEqual(Machine.invocationDefinitions(Campaign), []);

      const report = yield* MachineTest.check(Campaign, {
        input,
        events,
        limits: { maxStates: 512, maxTransitions: 12_288 },
        invariants,
      });

      assert.deepEqual(
        report.findings,
        [],
        MachineTest.formatCheckReport(report)
      );
      assert.deepEqual(report.limits, ["customEvents"]);
      assert.equal(report.machine, "Campaign");
      assert.equal(
        report.stats.transitions.hit,
        report.stats.transitions.total
      );
      assert.equal(report.stats.branches.hit, report.stats.branches.total);
    })
);

const fields = { campaign, id: "host" };
const start = Command.cases.StartCampaign.make(fields);
const next = Command.cases.NextLevel.make({ ...fields, round });
const replay = Command.cases.PlayAgain.make(fields);

const guess = (word: string) =>
  Command.cases.SubmitGuess.make({ ...fields, id: word, round, word });

const persisted = Schema.fromJsonString(Game.GameState);

const restore = (state: Game.State) =>
  Schema.encodeEffect(persisted)(state).pipe(
    Effect.flatMap(Schema.decodeEffect(persisted))
  );

const pool = ["classic", "01", "40"] as const;

const multi = Command.cases.SetTheme.make({
  ...fields,
  theme: "40",
  themes: pool,
});

it.effect(
  "draws each theme once per bag across levels, restores and replays",
  () =>
    Effect.gen(function* shuffle() {
      const initial = Game.lobby(campaign, players);
      const denied = yield* Game.decide(initial, "June", multi, dealt);
      assert.equal(denied.outcome, "Wrong role");
      assert.deepEqual(denied.state, initial);

      const chosen = yield* Game.decide(initial, null, multi, dealt);
      let game = chosen.state;
      const seen = [];

      for (const successor of ["night", "dawn", "noon"]) {
        const request = { ...fields, campaign: game.campaign };
        const deal = Command.cases.StartCampaign.make(request);
        const first = yield* Game.decide(game, null, deal, dealt, deck);
        assert.deepEqual(
          first,
          yield* Game.decide(game, null, deal, dealt, deck)
        );
        assert.equal(first.state.phase, "Countdown");
        assert.notEqual(first.state.theme, game.theme);
        seen.push(first.state.theme);

        const board = Game.snapshot(first.state, 1, dealt);
        assert.deepEqual(board.themes, pool);
        assert.ok(!("themeQueue" in board));
        game = yield* restore(first.state);
        assert.deepEqual(game, first.state);

        const current = { ...request, round: board.round };

        for (const word of ["ORANGES", "SON"]) {
          const command = Command.cases.SubmitGuess.make({ ...current, word });
          game = (yield* Game.decide(game, "June", command, open)).state;
        }

        const second = yield* Game.decide(
          game,
          null,
          Command.cases.NextLevel.make(current),
          end
        );

        assert.equal(second.state.phase, "Countdown");
        assert.notEqual(second.state.theme, game.theme);
        seen.push(second.state.theme);

        const final = yield* Game.advance(
          second.state,
          DateTime.makeUnsafe(171_000)
        );

        const again = Command.cases.PlayAgain.make(request);

        const fresh = yield* Game.decide(
          yield* restore(final),
          null,
          again,
          end,
          [],
          successor
        );

        assert.equal(fresh.state.phase, "Lobby");
        assert.deepEqual(fresh.state.themes, pool);
        assert.equal(fresh.state.theme, second.state.theme);
        assert.deepEqual(fresh.state.themeQueue, second.state.themeQueue);
        game = fresh.state;
      }

      assert.deepEqual(new Set(seen.slice(0, 3)), new Set(pool));
      assert.deepEqual(new Set(seen.slice(3)), new Set(pool));
      assert.ok(!("themeQueue" in game));
    })
);

it.effect(
  "preserves a partial bag on departure and expiry and discards it on a new selection",
  () =>
    Effect.gen(function* resetBag() {
      const room = Game.lobby(campaign, players);
      const selected = yield* Game.decide(room, null, multi, dealt);

      const { state } = yield* Game.decide(
        selected.state,
        null,
        start,
        dealt,
        deck
      );

      assert.equal(state.themeQueue?.length, 2);
      const leave = Command.cases.Leave.make(fields);
      const departed = yield* Game.decide(state, "June", leave, dealt);

      for (const saved of [departed.state, yield* Game.expire(state)]) {
        assert.deepEqual(saved.themes, pool);
        assert.equal(saved.theme, state.theme);
        assert.deepEqual(saved.themeQueue, state.themeQueue);
      }

      const changed = yield* Game.decide(state, null, multi, dealt);
      assert.ok(!("themeQueue" in changed.state));

      for (const command of [
        Command.cases.SetTheme.make({ ...fields, theme: "01" }),
        Command.cases.SetTheme.make({ ...fields, theme: "01", themes: ["01"] }),
      ]) {
        const single = yield* Game.decide(state, null, command, dealt);
        const fixed = yield* Game.decide(room, null, start, dealt, deck);
        assert.deepEqual(single.state, { ...fixed.state, theme: "01" });
      }
    })
);

it.effect(
  "migrates retired IDs in the pool and unplayed queue only on saved-room decode",
  () =>
    Effect.gen(function* migrate() {
      const read = Schema.decodeUnknownEffect(Game.GameState);
      const room = Game.lobby(campaign, players);

      const restored = yield* read({
        ...room,
        theme: "01",
        themes: ["01", "03", "80", "40"],
        themeQueue: ["80", "03", "07", "40"],
      });

      assert.deepEqual(restored, {
        ...room,
        theme: "01",
        themes: ["01", "classic", "40"],
        themeQueue: ["classic", "40"],
      });

      const collapsed = yield* read({
        ...room,
        theme: "80",
        themes: ["03", "80"],
        themeQueue: ["03"],
      });

      assert.deepEqual(collapsed, { ...room, theme: "classic" });
      const fixed = yield* Game.decide(collapsed, null, start, dealt, deck);
      assert.equal(fixed.state.theme, "classic");
      assert.ok(!("themes" in fixed.state));
    })
);

it.effect(
  "the host can restyle every live phase and replay retains the final choice",
  () =>
    Effect.gen(function* themes() {
      const lobby = Game.lobby(campaign, players);

      const { state: countdown } = yield* Game.decide(
        lobby,
        null,
        start,
        dealt,
        deck
      );

      const { state: playing } = yield* Game.decide(
        countdown,
        "June",
        guess("ORANGES"),
        open
      );

      const cleared = yield* Game.decide(playing, "June", guess("SON"), open);
      const results = yield* Game.advance(cleared.state, end);
      const final = yield* Game.advance(playing, end);
      const choose = Command.cases.SetTheme.make({ ...fields, theme: "40" });

      for (const [game, now, phase] of [
        [lobby, dealt, "Lobby"],
        [countdown, dealt, "Countdown"],
        [playing, open, "Playing"],
        [results, end, "Results"],
        [final, end, "Final"],
      ] as const) {
        assert.equal(game.phase, phase);
        const selected = yield* Game.decide(game, null, multi, now);
        assert.deepEqual(yield* restore(selected.state), {
          ...game,
          theme: "40",
          themes: pool,
        });
        const choice = yield* Game.decide(game, null, choose, now);
        assert.equal(choice.outcome, "OK");
        const restored = yield* restore(choice.state);
        assert.deepEqual(restored, { ...game, theme: "40" });
        assert.deepEqual(Game.snapshot(restored, 1, now), {
          ...Game.snapshot(game, 1, now),
          theme: "40",
        });
      }

      const choice = yield* Game.decide(final, null, choose, end);

      const fresh = yield* Game.decide(
        choice.state,
        null,
        replay,
        end,
        [],
        "night"
      );

      assert.deepEqual(fresh.state, {
        ...Game.lobby("night", players),
        theme: "40",
      });

      const stale = yield* Game.decide(
        fresh.state,
        null,
        { ...choose, theme: "01" },
        end
      );

      assert.equal(stale.outcome, "Round closed");
      assert.deepEqual(stale.state, fresh.state);
      const expired = yield* Game.expire(fresh.state);
      assert.equal(Game.snapshot(expired, 3, end).theme, "40");
    })
);

it.effect(
  "only the first player scores a tie and the last discovery finishes in the same turn",
  () =>
    Effect.gen(function* multiplayer() {
      const remaining = ["AGE", "EAR", "GAS", "RAN", "ORANGES"];

      const trace = yield* MachineTest.run(Campaign, {
        input: multiplayerInput,
        events: [
          Events.StartCampaign({ now: dealt, deck }),
          Events.Wake({ now: open }),
          submit("June", "SON"),
          submit("Jay", "son"),
          Events.Depart({ player: "June" }),
          submit("June", "AGE"),
          ...remaining.map((word) => submit("Jay", word)),
        ],
      });

      yield* MachineTest.verify(Campaign, trace);
      yield* MachineTest.assertInvariants(Campaign, trace, invariants);
      const receipts = trace.steps.flatMap(({ plan }) => plan.emittedEvents);
      expect(receipts.slice(1, 5)).toMatchObject([
        { outcome: "Scored", finder: "June", points: 3 },
        { outcome: "Already found", finder: "June", points: 0 },
        { outcome: "Left", points: 0 },
        { outcome: "Wrong role", points: 0 },
      ]);

      const last = trace.steps.at(-1);
      assert.ok(last);
      assert.equal(last.before.state.path, "Playing");
      assert.equal(last.after.state.path, "Results");
      expect(last.plan.emittedEvents).toMatchObject([
        { outcome: "Scored", finder: "Jay", points: 8 },
      ]);
      assert.equal(last.after.state.value.finds.length, 6);
      assert.deepEqual(last.after.value.players, [
        { name: "June", online: false, points: 3, finds: 1 },
        {
          name: "Jay",
          online: true,
          points: wordValue(remaining.join("")),
          finds: 5,
        },
      ]);
    })
);

it.effect(
  "replay refuses its current ID and rejects an old guess on a fresh board",
  () =>
    Effect.gen(function* replayIdentity() {
      const { state: countdown } = yield* Game.decide(
        Game.lobby(campaign, players),
        null,
        start,
        dealt,
        deck
      );

      const final = yield* Game.advance(countdown, end);
      const same = yield* Game.decide(final, null, replay, end, [], campaign);
      assert.equal(same.outcome, "Round closed");
      assert.deepEqual(same.state, final);

      const fresh = yield* Game.decide(final, null, replay, end, [], "night");

      const begin = Command.cases.StartCampaign.make({
        campaign: "night",
        id: "new-game",
      });

      const nextGame = yield* Game.decide(fresh.state, null, begin, end, deck);
      const now = DateTime.add(end, { seconds: 3 });

      const late = Command.cases.SubmitGuess.make({
        ...guess("SON"),
        id: "late",
      });

      const denied = yield* Game.decide(nextGame.state, "June", late, now);
      assert.equal(denied.outcome, "Round closed");
      assert.equal(denied.state.phase, "Playing");
      assert.equal(denied.state.total, 0);

      const current = Command.cases.SubmitGuess.make({
        campaign: "night",
        id: "current",
        round: "night.2",
        word: "SON",
      });

      const accepted = yield* Game.decide(denied.state, "June", current, now);
      assert.equal(accepted.outcome, "Scored");
    })
);

it.effect("an empty lobby accepts Start to explain why it cannot deal", () =>
  Effect.gen(function* noPlayers() {
    const initial = yield* Machine.planInitial(Campaign, {
      campaign,
      players: [],
    });

    const event = Events.StartCampaign({ now: dealt, deck });
    assert.ok(yield* Machine.can(Campaign, initial.state, event));
    const planned = yield* Machine.plan(Campaign, initial.state, event);
    assert.deepEqual(planned.next, initial.state);
    expect(planned.emittedEvents).toMatchObject([
      { outcome: "Wait for players" },
    ]);
  })
);

it.effect(
  "the machine and restored lobbies reject duplicate player names regardless of case",
  () =>
    Effect.gen(function* duplicateNames() {
      for (const name of ["June", "jUnE"]) {
        const duplicate = [
          ...players,
          { name, online: false, finds: 0, points: 0 },
        ];

        const error = yield* Effect.flip(
          Machine.planInitial(Campaign, { campaign, players: duplicate })
        );

        assert.ok("boundary" in error);
        assert.equal(error.boundary, "input");

        const invalid = { ...Game.lobby(campaign), players: duplicate };

        const reason = yield* Effect.flip(
          Schema.decodeEffect(Game.GameState)(invalid)
        );

        assert.match(reason.message, /Player names must be unique/u);
      }
    })
);

it.effect(
  "a stale wake cannot open the next board and expiry ends the machine",
  () =>
    Effect.gen(function* staleWake() {
      assert.ok(Campaign.input);
      assert.ok(!Schema.is(Campaign.input)({ campaign }));
      assert.ok(!Schema.is(Campaign.input)({ players }));
      assert.deepEqual(
        yield* Schema.decodeEffect(Campaign.input)(input),
        input
      );

      const trace = yield* MachineTest.run(Campaign, {
        input,
        events: [
          Events.StartCampaign({ now: dealt, deck }),
          Events.Wake({ now: open }),
          Events.SubmitGuess({ player: "June", round, word: "SON" }),
          Events.SubmitGuess({ player: "June", round, word: "ORANGES" }),
          Events.Wake({ now: end }),
          Events.NextLevel({ now: end, round }),
          Events.Wake({ now: end }),
          Events.Expire(),
        ],
      });

      yield* MachineTest.verify(Campaign, trace);
      const beforeExit = trace.steps.at(-1)?.before;
      assert.ok(beforeExit);
      assert.equal(beforeExit.state.path, "Countdown");
      assert.ok(Machine.isFinal(Campaign, trace.final));
      assert.equal(trace.final.state.path, "Expired");
      assert.equal(trace.final.value.total, 0);
      assert.deepEqual(trace.final.value.players, []);
    })
);

it.effect(
  "a stale wake keeps the next board hidden and preserves cumulative credit",
  () =>
    Effect.gen(function* nextBoard() {
      const first = yield* Game.decide(
        Game.lobby(campaign, players),
        null,
        start,
        dealt,
        deck
      );

      const scored = yield* Game.decide(
        first.state,
        "June",
        guess("SON"),
        open
      );

      const cleared = yield* Game.decide(
        scored.state,
        "June",
        guess("ORANGES"),
        open
      );

      const second = yield* Game.decide(cleared.state, null, next, end);
      assert.equal(second.outcome, "OK");

      const waiting = yield* Game.advance(second.state, end);
      expect(Game.snapshot(waiting, 2, end)).toMatchObject({
        campaign,
        phase: "Countdown",
        round: "day.3",
        level: 3,
        players: [{ name: "June", online: true, finds: 2, points: 11 }],
        total: 11,
        score: 0,
        start: 96_000,
        end: 171_000,
        tiles: [],
        slots: [],
        target: 0,
      });

      const now = DateTime.makeUnsafe(96_000);

      const opened = Game.snapshot(yield* Game.advance(waiting, now), 3, now);
      assert.equal(opened.phase, "Playing");
      assert.equal(opened.target, 25);
      assert.equal(opened.slots.length, 10);
      assert.ok(opened.slots.every((slot) => slot.finder === null));
    })
);

it.effect(
  "idle wakes reuse the current state and hosts cannot score guesses",
  () =>
    Effect.gen(function* admission() {
      const lobby = Game.lobby(campaign, players);
      assert.equal(yield* Game.advance(lobby, end), lobby);
      const { state } = yield* Game.decide(lobby, null, start, dealt, deck);
      assert.equal(
        yield* Game.advance(state, DateTime.makeUnsafe(2999)),
        state
      );
      const denied = yield* Game.decide(state, null, guess("SON"), open);
      assert.equal(denied.outcome, "Wrong role");
      assert.equal(denied.state.phase, "Playing");
      assert.equal(denied.state.total, 0);
      assert.equal(denied.points, 0);
      assert.equal(denied.finder, null);
    })
);

it.effect("deadline commands agree with a restored room awakened first", () =>
  Effect.gen(function* racing() {
    const { state: countdown } = yield* Game.decide(
      Game.lobby(campaign, players),
      null,
      start,
      dealt,
      deck
    );

    const first = yield* Game.decide(countdown, "June", guess("ORANGES"), open);
    assert.equal(first.points, 8);
    assert.equal(Game.deadline(first.state), 93_000);
    const cleared = yield* Game.decide(first.state, "June", guess("SON"), open);
    assert.equal(cleared.state.phase, "Playing");

    const early = yield* Game.decide(
      cleared.state,
      null,
      next,
      DateTime.makeUnsafe(92_999)
    );

    assert.equal(early.outcome, "Round closed");
    assert.deepEqual(early.state, cleared.state);

    for (const [state, command, expected, phase] of [
      [countdown, replay, "OK", "Lobby"],
      [cleared.state, next, "OK", "Countdown"],
      [cleared.state, replay, "Round closed", "Results"],
      [first.state, next, "Round closed", "Final"],
      [countdown, guess("SON"), "Round closed", "Final"],
      [cleared.state, guess("EAR"), "Round closed", "Results"],
    ] as const) {
      const attempt = (room: Game.State) =>
        Game.decide(
          room,
          Command.guards.SubmitGuess(command) ? "June" : null,
          command,
          end,
          [],
          "night"
        );

      const direct = yield* attempt(state);
      const awake = yield* Game.advance(yield* restore(state), end);
      const restored = yield* attempt(yield* restore(awake));
      assert.equal(direct.outcome, expected);
      assert.equal(direct.state.phase, phase);
      assert.deepEqual(
        Game.receipt(command.id, 9, direct),
        Game.receipt(command.id, 9, restored)
      );
      assert.deepEqual(
        Game.snapshot(direct.state, 9, end),
        Game.snapshot(restored.state, 9, end)
      );
      assert.equal(Game.deadline(direct.state), Game.deadline(restored.state));
    }
  })
);
