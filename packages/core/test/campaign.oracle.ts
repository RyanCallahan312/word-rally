/**
 * This oracle owns the first-finder ledger, deadlines and theme bag in
 * src/game/{campaign,lifecycle,round}.ts. It checks each public decision,
 * wake and restore at the receipt, saved state and room snapshot.
 *
 * ```ts
 * decide(game, "Ada", guess, now) // → first credit, even for a bonus word
 * advance(game, start + 50_000) // → remaining faces and decoys visible in a 75s round
 * advance(game, end) // → results only with enough points and another board
 * decide(game, null, next, end) // → retains departed players’ credit
 * decide(game, null, setTheme, now) // → immediate selection; next deal draws without replacement
 * Schema.decodeSync(GameState)(saved) // → balanced ledger and surviving v1 bag
 * Schema.is(GameState)(state) // → true only for usable live selections
 * ```
 *
 * Can the sixth discovery leave a six-answer round open? Yes: bonuses earn
 * credit and reveal tiles, but only the last missing answer closes it early.
 * For every history, rebuild scores from first claims, including departed
 * players. The server clock runs before admission, so even a stale guess at
 * end can close a round. Countdown hides the board; two-thirds of the way
 * through play, the remaining faces and decoys appear. Finished boards show
 * all answers but only discovered bonuses, appended in discovery order.
 *
 * For every selection, the next deal consumes a private bag. Every permutation
 * is legal if it avoids repeating the active theme on refill. Check the saved
 * suffix against later draws through departures, replay and JSON, rather than
 * predicting the shuffle. A fixed selection has no bag. Reselection clears
 * the queue without disturbing the board. The same seed repeats its draw;
 * nine deal times must yield more than one order for pools of six or more.
 * Cover one or two cycles of rotated pools up to 24, not distribution.
 *
 * Every saved board must reconcile its deck, duration, phase, target and
 * each discovery's credit and visible copies. Perturb five synthetic boards
 * and two to four seats, without claiming every save is reachable by play.
 * In all six phases v1 decode accepts Classic and 01–80, coalesces retired
 * IDs in first occurrence order and rejects 00 and 81. Pools have up to 80
 * entries, queues up to 24. The live guard instead requires an active member
 * of a unique pool and distinct pending members excluding that active ID.
 * Without a pool, the queue must be empty. A rejected selection identifies
 * the active and pending membership constraint. Exercise snapshot and StartCampaign
 * with up to five selections and four pending draws; deal twice from Lobby.
 *
 * No unknown actor can receive credit, and a deal after all departures
 * preserves the previous round’s points. Even a direct machine wake before
 * start leaves the named Campaign in Countdown.
 *
 * The independent ledger and phase table derive views at each move, including
 * up to 36 monotone moves and restores. A paired wake on one unplayed rack
 * checks that skipping the reveal cannot change a finished view. Reveal flags have
 * no canonical form. Admission supplies nicknames: empty Leave and replies to
 * unknown departures have no specified success policy. Start requires an
 * online seat; NextLevel without one can stay in Results or deal the successor.
 */
import { differs, oracleProperty, pass, violation } from "@tanstack/oracles";
import type { Observation, OraclePropertyOptions } from "@tanstack/oracles";
import { Machine } from "@typeonce/effect-machine";
import { DateTime, Effect, Exit, Option, Result, Schema, Struct } from "effect";
import * as fc from "fast-check";

import type * as Game from "../src/game/campaign.ts";
import { Command, commandJson, messageJson } from "../src/protocol/wire.ts";
import type {
  CommandData,
  ThemeData,
  PlayerData,
} from "../src/protocol/wire.ts";
import type { PuzzleData } from "../src/puzzle/rack.ts";
import { goal } from "./support/claim-ledger.ts";
import { wordValue } from "./support/letter-values.ts";
import {
  boards,
  deckFor,
  history,
  predict,
  roster,
  turn,
} from "./support/oracle-ledger.ts";
import type { History, Turn } from "./support/oracle-ledger.ts";

type Observe = Parameters<OraclePropertyOptions<History, never>["driver"]>[1];

const decodeCommand = Schema.decodeSync(commandJson);
const encodeCommand = Schema.encodeSync(commandJson);
const decodeMessage = Schema.decodeSync(messageJson);
const encodeMessage = Schema.encodeSync(messageJson);
const time = DateTime.makeUnsafe;
const seed = { fixedSeeds: [42] };

const fields = (campaign: string, id: string) => ({
  version: 1 as const,
  campaign,
  id,
});

// Loading through the driver makes an invalid machine/schema definition
// observable by the same check as a failure on the first call.
const runtime = (engine: typeof Game) => {
  const saved = Schema.fromJsonString(engine.GameState);
  const encode = Schema.encodeSync(saved);
  const decode = Schema.decodeSync(saved);
  const room = () => engine.lobby("day", roster(true));

  const deal = (game: Game.State, now: number, deck = boards.slice(2, 3)) =>
    Effect.runSync(
      engine.decide(
        game,
        null,
        Command.cases.StartCampaign.make(fields(game.campaign, "start")),
        time(now),
        deck
      )
    ).state;

  return { engine, encode, decode, room, deal };
};

type Runtime = ReturnType<typeof runtime>;

const drive =
  <P>(run: (plan: P, observe: Observe, api: Runtime) => void | Promise<void>) =>
  async (plan: P, observe: Observe) => {
    try {
      await run(
        plan,
        observe,
        runtime(await import("../src/game/campaign.ts"))
      );
    } catch (error) {
      observe("error", String(error));
    }
  };

const start = turn("StartCampaign");
const restore = turn("restore");
const wake = (delay: number) => turn("advance", null, delay);

const hit = (word: string, delay = 0, actor: Turn[1] = "Ada") =>
  turn("SubmitGuess", actor, delay, "valid", word);

const request = (game: Game.State, move: Turn, id: string): CommandData => {
  const { 0: action, 3: edge, 4: word } = move;
  const base = fields(edge === "old campaign" ? "obsolete" : game.campaign, id);
  const level = "puzzle" in game ? game.puzzle.level : 0;

  const round =
    edge === "old round" ? "obsolete.1" : `${game.campaign}.${level}`;

  switch (action) {
    case "Leave": {
      return Command.cases.Leave.make(base);
    }

    case "SetTheme": {
      return Command.cases.SetTheme.make({ ...base, theme: "40" });
    }

    case "SubmitGuess": {
      return Command.cases.SubmitGuess.make({ ...base, round, word });
    }

    case "NextLevel": {
      return Command.cases.NextLevel.make({ ...base, round });
    }

    case "PlayAgain": {
      return Command.cases.PlayAgain.make(base);
    }

    default: {
      return Command.cases.StartCampaign.make(base);
    }
  }
};

const WireMessage = Schema.Struct({
  snapshot: Schema.Unknown,
  receipt: Schema.Unknown,
});

const send = (
  { engine, decode, encode }: Runtime,
  game: Game.State,
  plan: History,
  move: Turn,
  now: DateTime.Utc,
  revision: number
) => {
  const [action, actor, , edge] = move;

  switch (action) {
    case "advance": {
      return {
        state: Effect.runSync(engine.advance(game, now)),
        receipt: null,
        integrity: {},
      };
    }

    case "expire": {
      return {
        state: Effect.runSync(engine.expire(game)),
        receipt: null,
        integrity: {},
      };
    }

    case "restore": {
      const state = decode(encode(game));

      return {
        state,
        receipt: null,
        integrity: { restore: !differs("restore", "JSON", state, game) },
      };
    }

    default: {
      const id = String(revision);
      const command = request(game, move, id);
      const received = decodeCommand(encodeCommand(command));
      const next = edge === "same replay" ? game.campaign : id;

      const result = Effect.runSync(
        engine.decide(
          game,
          actor,
          received,
          now,
          deckFor(plan),
          edge === "empty replay" ? "" : next
        )
      );

      const receipt = engine.receipt(id, revision, result);
      const wire = decodeMessage(encodeMessage(receipt));

      return {
        state: result.state,
        receipt: Struct.omit(receipt, ["_tag"]),
        integrity: {
          decision: Schema.is(engine.DecisionSchema)(result),
          withoutState: Schema.is(engine.DecisionSchema)(
            Struct.omit(result, ["state"])
          ),
          command: !differs("command", "JSON", received, command),
          receipt: !differs("receipt", "JSON", wire, receipt),
        },
      };
    }
  }
};

const checkpoints = (plan: History, observe: Observe, api: Runtime) => {
  const { engine } = api;
  let game = engine.lobby("day", roster(plan.online));
  let now = plan.time;

  for (const [index, move] of plan.moves.entries()) {
    const revision = index + 1;

    if (move[0] !== "restore") {
      now += move[2];
    }

    const instant = time(now);

    try {
      const result = send(api, game, plan, move, instant, revision);
      game = result.state;
      const snapshot = engine.snapshot(game, revision, instant);
      const wire = decodeMessage(encodeMessage(snapshot));
      observe(`${revision} ${move[0]}`, {
        snapshot: Struct.omit(snapshot, ["_tag"]),
        deadline: engine.deadline(game),
        receipt: result.receipt,
        integrity: {
          ...result.integrity,
          snapshot: !differs("snapshot", "JSON", wire, snapshot),
          gameState: Schema.is(engine.GameState)(game),
        },
      });
    } catch (error) {
      observe(`error ${revision}`, String(error));

      return;
    }
  }
};

const ledgerLaw = "first claims and server clock";

const corrupt =
  (checkpoint: string, value: Observation["value"]) =>
  (trace: readonly Observation[]) =>
    trace.map((o) => (o.checkpoint === checkpoint ? { checkpoint, value } : o));

const ledgerStates = [
  "bonus target",
  "extra before last",
  "complete",
  "departed finder",
  "automatic reveal",
  "replay",
  "expired",
  "wait",
  "empty deck",
  "hidden",
  "stale",
  "tie",
];

const script = (
  name: string,
  enters: string[],
  moves: Turn[],
  first?: number,
  count?: number,
  online = true
) => ({
  name,
  enters,
  build: (base: History): History => ({
    ...base,
    moves,
    first: first ?? base.first,
    count: count ?? Math.max(1, base.count),
    online,
  }),
});

const recordView = (
  states: Set<string>,
  s: ReturnType<typeof predict>[number]["snapshot"]
) => {
  if (
    s.score >= s.target &&
    s.target > 0 &&
    s.slots.slice(0, 6).every((slot) => !slot.finder)
  ) {
    states.add("bonus target");
  }

  if (
    s.phase === "Playing" &&
    s.slots.length > 6 &&
    s.slots.slice(0, 6).filter((slot) => slot.finder).length === 5
  ) {
    states.add("extra before last");
  }

  if (s.slots.length && s.slots.slice(0, 6).every((slot) => slot.finder)) {
    states.add("complete");
  }

  if (s.players.some((p) => !p.online && p.points > 0)) {
    states.add("departed finder");
  }

  if (s.phase === "Playing" && s.tiles.some((t) => t.decoy)) {
    states.add("automatic reveal");
  }

  if (s.campaign !== "day") {
    states.add("replay");
  }

  if (s.phase === "Expired") {
    states.add("expired");
  }
};

const reachedLedger = (
  plan: History,
  trace: readonly Observation[],
  expected: ReturnType<typeof predict>
) => {
  const states = new Set<string>();

  for (const [i, { snapshot: s, receipt }] of expected.entries()) {
    const move = plan.moves[i];

    if (!trace[i] || !move) {
      continue;
    }

    recordView(states, s);

    if (receipt?.outcome === "Wait for players") {
      states.add("wait");
    }

    if (
      move[0] === "StartCampaign" &&
      plan.count === 0 &&
      receipt?.outcome === "Round closed"
    ) {
      states.add("empty deck");
    }

    if (s.tiles.some((t) => t.face === "?")) {
      states.add("hidden");
    }

    if (move[3] === "old round" && receipt?.outcome === "Round closed") {
      states.add("stale");
    }

    if (receipt?.outcome === "Already found") {
      states.add("tie");
    }

    if (move[0] === "restore" && s.slots.length > 6) {
      states.add("restored bonus");
    }
  }

  return states;
};

oracleProperty({
  id: "campaign-ledger",
  owns: ["src/game/campaign.ts", "src/game/lifecycle.ts", "src/game/round.ts"],
  law: {
    statement:
      "After every command, wake, expiry and restore, the receipt, deadline and wire view reflect the reconciled clock and only first claims by online players; bonuses score without completing answers. At two-thirds of the playing time, all remaining hidden faces and decoys are revealed.",
    authority:
      "README Core and Properties and models; campaign.test.ts worked round and Scrabble extras; campaign.machine.test.ts phase, replay and role invariants.",
    limits:
      "Up to 36 moves on synthetic racks, monotone milliseconds. One permanent seat in active campaigns; empty Leave is outside Nickname, and unknown departures owe no particular refusal. Finished rack storage may retain hidden flags.",
  },
  histories: {
    ...seed,
    arbitrary: history,
    runs: 36,
    states: ledgerStates,
    measured: ["restored bonus"],
    constructed: [
      script(
        "bonus pass",
        ["bonus target", "departed finder", "tie", "stale"],
        [
          start,
          restore,
          hit(" tae ", 3000),
          hit("TAE", 0, "Ren"),
          hit("PEN"),
          hit("NAP"),
          restore,
          turn("SetTheme"),
          turn("Leave", "Ada"),
          hit("TEN"),
          turn("Leave", "Maß"),
          turn("Leave", "Ghost"),
          hit("TEN", 0, "Ghost"),
          hit("TEN", 0, "Ren"),
          turn("NextLevel", null, 75_000, "old round"),
          restore,
          turn("NextLevel"),
          restore,
          turn("SubmitGuess", "Ren", 3000, "old round"),
          hit("TAE", 0, "Ren"),
          restore,
        ],
        3,
        2
      ),
      script(
        "perfect without extras",
        ["complete", "replay"],
        [
          start,
          wake(3000),
          ...["TEN", "ANT", "NET", "TAN", "PAN", "PLANET"].map((w) => hit(w)),
          restore,
          turn("PlayAgain", null, 0, "same replay"),
          turn("PlayAgain", null, 0, "empty replay"),
          turn("PlayAgain"),
          turn("Leave", null, 0, "old campaign"),
          restore,
        ],
        3,
        1
      ),
      script(
        "masked",
        ["hidden", "automatic reveal"],
        [
          start,
          hit("ANT", 2999),
          wake(1),
          hit("AXE"),
          hit("TEN", 0, null),
          hit("ANT", 0, "Maß"),
          turn("SetTheme", "Ren"),
          wake(49_999),
          restore,
          wake(1),
          restore,
          hit("TEN", 24_999),
          hit("NET", 1),
          restore,
        ],
        3
      ),
      script(
        "delayed wake",
        ["expired"],
        [
          start,
          wake(78_001),
          restore,
          turn("PlayAgain"),
          start,
          turn("Leave"),
          restore,
          start,
          turn("expire"),
        ]
      ),
      script("empty room", ["wait"], [start], undefined, undefined, false),
      script("no deck", ["empty deck"], [start], undefined, 0),
      script(
        "two departures",
        [],
        [
          start,
          hit("TEN", 3000),
          hit("TAE", 0, "Ren"),
          hit("PLANTAE"),
          turn("Leave", "Ren"),
          turn("Leave", "Ada"),
          restore,
          turn("expire"),
          restore,
        ],
        2
      ),
      script(
        "five levels",
        [],
        [
          start,
          ...Array.from({ length: 5 }, () => [
            hit("NAP", 3000),
            hit("PEN"),
            hit("TAP"),
            hit("TEA"),
            turn("NextLevel", null, 90_000),
          ]).flat(),
          turn("PlayAgain"),
          restore,
        ],
        1,
        5
      ),
      script(
        "extra before last",
        ["extra before last"],
        [
          start,
          wake(3000),
          ...["TEN", "TAE", "NET", "TAN", "ANT", "PAN", "PLANET"].map((w) =>
            hit(w)
          ),
          restore,
          turn("NextLevel"),
        ],
        3,
        2
      ),
    ],
  },
  model: (plan) =>
    predict(plan).map((frame, i) => {
      const move = plan.moves[i];
      const common = { gameState: true, snapshot: true };

      const stateCheck =
        move?.[0] === "restore" ? { ...common, restore: true } : common;

      const integrity = frame.receipt
        ? {
            ...common,
            decision: true,
            withoutState: false,
            command: true,
            receipt: true,
          }
        : stateCheck;

      const unknownDeparture =
        move?.[0] === "Leave" &&
        move[1] !== null &&
        !frame.snapshot.players.some((player) => player.name === move[1]);

      const receipts =
        unknownDeparture && frame.receipt?.outcome === "Left"
          ? [frame.receipt, { ...frame.receipt, outcome: "Wrong role" }]
          : [frame.receipt];

      return { ...frame, integrity, receipts };
    }),
  driver: drive(checkpoints),
  work: { ratio: 1 },
  reached: reachedLedger,
  check: (_, trace, predicted) => {
    for (const [i, frame] of predicted.entries()) {
      const observed = trace[i];
      const { receipts, ...expected } = frame;

      const difference = differs(
        observed?.checkpoint ?? "missing step",
        ledgerLaw,
        observed?.value,
        expected
      );

      if (
        difference &&
        !receipts.some(
          (receipt) =>
            !differs("receipt", ledgerLaw, observed?.value, {
              ...expected,
              receipt,
            })
        )
      ) {
        return difference;
      }
    }

    return differs("steps", ledgerLaw, trace.length, predicted.length) ?? pass;
  },
  calibrations: [
    {
      name: "bonus receipt disappears",
      law: ledgerLaw,
      history: { constructed: "bonus pass" },
      corrupt: (trace) =>
        trace.map((o) =>
          o.checkpoint === "3 SubmitGuess" && Schema.is(WireMessage)(o.value)
            ? { ...o, value: { ...o.value, receipt: null } }
            : o
        ),
    },
  ],
});

// README's 24 room themes, independent of the wire validator. Rotation
// varies both membership and which face starts an otherwise identical bag.
const live = [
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
] as const satisfies readonly ThemeData[];

const choice = fc.record({
  offset: fc.integer({ min: 0, max: 23 }),
  size: fc.integer({ min: 1, max: 24 }),
  cycles: fc.integer({ min: 1, max: 2 }),
  time: fc.integer({ min: 0, max: 10_000_000_000 }),
});

type Generated<A> = A extends fc.Arbitrary<infer T> ? T : never;

type Choice = Generated<typeof choice>;

const poolFor = ({ offset, size }: Choice) => {
  const first = live[offset] ?? "classic";

  return [
    first,
    ...[...live, ...live].slice(offset + 1, offset + size),
  ] as const;
};

const bagLaw = "draw without replacement";

const Bag = Schema.Struct({
  theme: Schema.String,
  themes: Schema.optionalKey(Schema.Array(Schema.String)),
  themeQueue: Schema.optionalKey(Schema.Array(Schema.String)),
});

const selection = (game: Game.State) =>
  Struct.pick(game, ["theme", "themes", "themeQueue"]);

// A scored selection exercises the live change before the first draw.
// A short deck permits arbitrarily many fresh deals through PlayAgain.
const bagRun = (
  plan: Choice,
  observe: Observe,
  { engine, room, deal, decode, encode }: Runtime
) => {
  const pool = poolFor(plan);
  const { size, cycles } = plan;
  let now = plan.time;
  let game = deal(room(), now, boards.slice(2, 4));
  now += 3000;

  const sendCommand = (
    command: CommandData,
    actor: string | null = null,
    next = ""
  ) => {
    game = Effect.runSync(
      engine.decide(
        game,
        actor,
        decodeCommand(encodeCommand(command)),
        time(now),
        [],
        next
      )
    ).state;
  };

  sendCommand(
    Command.cases.SubmitGuess.make({
      ...fields("day", "claim"),
      round: "day.3",
      word: "TEN",
    }),
    "Ada"
  );
  const before = game;
  sendCommand(
    Command.cases.SetTheme.make({
      ...fields("day", "select"),
      theme: pool[0],
      themes: pool,
    })
  );
  observe("preserved", Struct.omit(game, ["theme", "themes", "themeQueue"]));
  observe("original", before);
  observe("selection", selection(game));

  // The first draw comes through Results rather than StartCampaign. Exactly
  // one answer and three bonuses reach 12 points at the level-three boundary.
  for (const word of ["TAE", "TEA", "EAT"]) {
    sendCommand(
      Command.cases.SubmitGuess.make({
        ...fields("day", word),
        round: "day.3",
        word,
      }),
      "Ren"
    );
  }

  for (let i = 0; i < size * cycles; i += 1) {
    now += 78_000;

    if (i === 0) {
      const pending = game;

      const next = Command.cases.NextLevel.make({
        ...fields("day", "next"),
        round: "day.3",
      });

      const redeal = (at: number) =>
        selection(
          Effect.runSync(engine.decide(pending, null, next, time(at))).state
        );

      sendCommand(next);
      observe("same seed", redeal(now));

      if (size >= 6) {
        const origin = now;
        observe(
          "other seeds",
          Array.from({ length: 8 }, (_, j) => redeal(origin + j + 1))
        );
      }
    } else {
      sendCommand(
        Command.cases.PlayAgain.make(fields(game.campaign, "again")),
        null,
        `room-${i}`
      );
      observe("replay", selection(game));
      game = deal(game, now);
    }

    observe("draw", selection(game));
    observe("deal phase", game.phase);
    const view = engine.snapshot(game, i, time(now));
    observe("display", {
      theme: view.theme,
      themes: view.themes,
      leaked: "themeQueue" in view,
    });

    if (i === 0) {
      sendCommand(
        Command.cases.Leave.make(fields(game.campaign, "depart")),
        "Ada"
      );
      observe("depart", selection(game));
      // Change an already drawn pool, including when a private tail remains.
      const retained = game;

      if (size > 1) {
        observe(
          "before reset",
          Struct.omit(retained, ["theme", "themes", "themeQueue"])
        );
        sendCommand(
          Command.cases.SetTheme.make({
            ...fields(game.campaign, "reselect"),
            theme: pool[0],
            themes: pool,
          })
        );
        observe("reselected", selection(game));
        observe(
          "after reset",
          Struct.omit(game, ["theme", "themes", "themeQueue"])
        );
        game = retained;
      }

      sendCommand(
        Command.cases.SetTheme.make({
          ...fields(game.campaign, "fixed"),
          theme: "01",
        })
      );
      observe("reset", selection(game));

      game = retained;
      observe("expire branch", selection(Effect.runSync(engine.expire(game))));
    }

    game = decode(encode(game));
    observe("restore", selection(game));
  }

  game = Effect.runSync(engine.expire(game));
  observe("expire", selection(game));
  sendCommand(
    Command.cases.SetTheme.make({
      ...fields(game.campaign, "closed"),
      theme: "40",
    })
  );
  observe("expired", selection(game));
};

const bagModel = (plan: Choice) => {
  const pool = poolFor(plan);

  const initial =
    pool.length === 1 ? { theme: pool[0] } : { theme: pool[0], themes: pool };

  return { pool, initial, draws: plan.size * plan.cycles };
};

const bagCheckpoint = (checkpoint: string, prior: typeof Bag.Type) => {
  switch (checkpoint) {
    case "reset": {
      return { theme: "01" };
    }

    case "deal phase": {
      return "Countdown";
    }

    case "display": {
      return { theme: prior.theme, themes: prior.themes, leaked: false };
    }

    default: {
      return prior;
    }
  }
};

const branches = new Set([
  "same seed",
  "other seeds",
  "before reset",
  "after reset",
  "reselected",
]);

const checkBranches = (
  trace: readonly Observation[],
  { pool, initial }: ReturnType<typeof bagModel>
) => {
  const at = (key: string) => trace.find((o) => o.checkpoint === key)?.value;
  const first = at("draw");
  const repeat = differs("same seed", bagLaw, at("same seed"), first);

  if (repeat || pool.length === 1) {
    return repeat;
  }

  const reset =
    differs("reselected", bagLaw, at("reselected"), initial) ??
    differs("board after reset", bagLaw, at("after reset"), at("before reset"));

  if (reset || pool.length < 6) {
    return reset;
  }

  const variations = at("other seeds");

  if (
    !Schema.is(Schema.Array(Bag))(variations) ||
    !variations.some((bag) => differs("other seeds", bagLaw, bag, first))
  ) {
    return violation("other seeds", "unchanged bag across deal times", bagLaw);
  }

  for (const bag of variations) {
    const suffix = bag.themeQueue ?? [];
    const order = [bag.theme, ...suffix];

    if (
      bag.theme === initial.theme ||
      differs("other seeds", bagLaw, order.toSorted(), pool.toSorted())
    ) {
      return violation("other seeds", "invalid alternate permutation", bagLaw);
    }
  }
};

const checkBag = (
  trace: readonly Observation[],
  expected: ReturnType<typeof bagModel>
) => {
  const { pool, initial, draws } = expected;

  const changed = differs(
    "immediate selection",
    bagLaw,
    trace[0]?.value,
    trace[1]?.value
  );

  if (changed) {
    return changed;
  }

  const branch = checkBranches(trace, expected);

  if (branch) {
    return branch;
  }

  let prior: typeof Bag.Type = initial;
  let count = 0;

  for (const { checkpoint, value } of trace.slice(2)) {
    if (branches.has(checkpoint)) {
      continue;
    }

    if (checkpoint !== "draw") {
      const difference = differs(
        checkpoint,
        bagLaw,
        value,
        bagCheckpoint(checkpoint, prior)
      );

      if (difference) {
        return difference;
      }

      continue;
    }

    count += 1;

    if (pool.length > 1) {
      if (!Schema.is(Bag)(value) || value.theme === prior.theme) {
        return violation(
          checkpoint,
          "missing or repeated active theme",
          bagLaw
        );
      }

      const suffix = value.themeQueue ?? [];
      const pending = [value.theme, ...suffix];

      // Only the first permutation is free. After that the saved suffix
      // is a commitment, including across a replay or restore.
      const mismatch = prior.themeQueue
        ? differs(checkpoint, bagLaw, pending, prior.themeQueue)
        : differs(checkpoint, bagLaw, pending.toSorted(), pool.toSorted());

      if (mismatch) {
        return mismatch;
      }

      prior =
        pending.length === 1
          ? { themes: pool, theme: value.theme }
          : {
              themes: pool,
              theme: value.theme,
              themeQueue: pending.slice(1),
            };
    }

    const mismatch = differs(checkpoint, bagLaw, value, prior);

    if (mismatch) {
      return mismatch;
    }
  }

  return differs("deals", bagLaw, count, draws) ?? pass;
};

oracleProperty({
  id: "campaign-bag",
  owns: ["src/game/campaign.ts", "src/game/round.ts", "src/game/lifecycle.ts"],
  law: {
    statement:
      "For every selection the board is unchanged; each deal consumes a permutation without adjacent repeats, preserving its private suffix across departures, restore, replay and expiration until reselection. Identical seeds reproduce the bag and varied deal times yield multiple permutations on large pools.",
    authority:
      "README Settings; campaign.machine.test.ts draws each theme once per bag, selection resets and departure invariants.",
    limits:
      "Rotated pools of 1–24, one or two cycles. Variation is sampled over nine deal times on pools of six or more. No particular permutation, distribution or seed algorithm is promised.",
  },
  histories: {
    ...seed,
    arbitrary: choice,
    runs: 24,
    states: [
      "fixed",
      "pair",
      "full",
      "refill",
      "seed variation",
      "reselection",
    ],
    measured: ["partial"],
    fixed: [
      {
        name: "regression: zero hash",
        history: { time: 9_269_720_979, offset: 1, size: 4, cycles: 1 },
      },
    ],
    constructed: [
      {
        name: "fixed",
        enters: ["fixed"],
        build: (base) => ({ ...base, size: 1 }),
      },
      {
        name: "alternate",
        enters: ["pair", "refill"],
        build: (base) => ({ ...base, size: 2, cycles: 2 }),
      },
      {
        name: "all themes",
        enters: ["full", "refill", "seed variation", "reselection"],
        build: (base) => ({ ...base, size: 24, cycles: 2 }),
      },
    ],
  },
  model: bagModel,
  driver: drive(bagRun),
  work: { ratio: 1 },
  reached: ({ size }, trace) => {
    const label =
      new Map([
        [1, "fixed"],
        [2, "pair"],
        [24, "full"],
      ]).get(size) ?? "partial";

    const labels = [label];

    if (trace.filter((o) => o.checkpoint === "draw").length > size) {
      labels.push("refill");
    }

    if (trace.some((o) => o.checkpoint === "other seeds")) {
      labels.push("seed variation");
    }

    if (
      trace.some(
        (o) =>
          o.checkpoint === "depart" &&
          Schema.is(Bag)(o.value) &&
          o.value.themeQueue?.length
      ) &&
      trace.some((o) => o.checkpoint === "reselected")
    ) {
      labels.push("reselection");
    }

    return labels;
  },
  check: (_, trace, expected) => checkBag(trace, expected),
  calibrations: [
    {
      name: "stale tail survives reselection",
      law: bagLaw,
      history: { constructed: "alternate" },
      corrupt: (trace) =>
        trace.map((o) =>
          o.checkpoint === "reselected" && Schema.is(Bag)(o.value)
            ? { ...o, value: { ...o.value, themeQueue: ["01"] } }
            : o
        ),
    },
    {
      name: "replay loses the bag",
      law: bagLaw,
      history: { constructed: "alternate" },
      corrupt: corrupt("replay", {}),
    },
  ],
});

const phases = [
  "Lobby",
  "Countdown",
  "Playing",
  "Results",
  "Final",
  "Expired",
] as const;

const phaseArbitrary = fc.constantFrom(...phases);

const boardAt = (index: number) => {
  const board = boards[index];

  if (!board) {
    throw new Error("missing puzzle");
  }

  return board;
};

// The same independently balanced room gives both consumers a legal base.
// Results has enough credit to advance; Final has run out of levels.
const phaseBase = (phase: Game.State["phase"], offset: number) => {
  const lobby = { campaign: "day", phase, players: roster(true), total: 0 };

  if (phase === "Lobby" || phase === "Expired") {
    return { ...lobby, players: phase === "Lobby" ? lobby.players : [] };
  }

  const board = boardAt(2);
  const finished = phase === "Results" || phase === "Final";

  const finds = finished
    ? board.answers.map((word) => ({ word, finder: "Ada" }))
    : [];

  const total = wordValue(finds.map((find) => find.word).join(""));

  return {
    ...lobby,
    total,
    score: total,
    finds,
    players: lobby.players.map((p) =>
      p.name === "Ada" ? { ...p, points: total, finds: finds.length } : p
    ),
    puzzle: finished
      ? { ...board, tiles: board.tiles.map((t) => ({ ...t, hidden: false })) }
      : board,
    start: offset + 3000,
    end: offset + 3000 + board.seconds * 1000,
    target: goal(board),
    deck: phase === "Final" ? [] : [boardAt(3)],
  };
};

const roomInput = { phase: phaseArbitrary, offset: fc.nat(1_000_000) };

const legacyId = fc.oneof(
  fc.integer({ min: 0, max: 81 }),
  fc.constant("classic" as const)
);

const legacy = fc.record({
  ...roomInput,
  active: fc.option(legacyId),
  pool: fc.array(legacyId, { maxLength: 80 }),
  queue: fc.option(fc.array(legacyId, { maxLength: 24 })),
});

type Legacy = Generated<typeof legacy>;

type SavedId = Generated<typeof legacyId>;

const digits = (n: SavedId) => String(n).padStart(2, "0");

const migrate = (n: SavedId) =>
  live.find((id) => id === digits(n)) ?? "classic";

const invalidId = (n: SavedId | null) => n === 0 || n === 81;

const legacyModel = ({ active, pool, queue }: Legacy) => {
  if (invalidId(active) || pool.some(invalidId) || queue?.some(invalidId)) {
    return null;
  }

  const themes = [...new Set(pool.map(migrate))];
  const id = active === null ? undefined : migrate(active);
  const theme = id && themes.includes(id) ? id : (themes[0] ?? id);

  const pending = [...new Set(queue?.map(migrate))].filter(
    (t) => themes.includes(t) && t !== theme
  );

  if (themes.length <= 1) {
    return theme ? { theme } : {};
  }

  return pending.length
    ? { theme, themes, themeQueue: pending }
    : { theme, themes };
};

const legacyLaw = "v1 bag migration";

const migrated = (
  { phase, offset, active, pool, queue }: Legacy,
  { engine, decode, encode }: Runtime
) => {
  const base = phaseBase(phase, offset);
  const selected = active === null ? base : { ...base, theme: digits(active) };

  const pooled = pool.length
    ? { ...selected, themes: pool.map(digits) }
    : selected;

  const raw = queue ? { ...pooled, themeQueue: queue.map(digits) } : pooled;
  const state = Schema.decodeUnknownOption(engine.GameState)(raw);

  if (Option.isNone(state)) {
    return null;
  }

  return {
    bag: selection(state.value),
    board: Struct.omit(state.value, ["theme", "themes", "themeQueue"]),
    restored: decode(encode(state.value)),
    base,
  };
};

const midBag = (base: Legacy): Legacy => ({
  ...base,
  active: 1,
  pool: [1, 3, 80, 40],
  queue: [80, 3, 7, 40, 1],
});

const legacyFields = ({
  active,
  pool,
  queue,
}: Pick<Legacy, "active" | "pool" | "queue">) => {
  const states: string[] = [];

  if (active === null && !pool.length && queue === null) {
    states.push("no selection");
  }

  if (queue === null) {
    states.push("no queue");
  }

  if (active === null && pool.length) {
    states.push("no active");
  }

  if (active === 0 || pool.includes(0) || queue?.includes(0)) {
    states.push("zero ID");
  }

  if (pool.includes("classic") && queue?.includes("classic")) {
    states.push("Classic");
  }

  return states;
};

oracleProperty({
  id: "campaign-migration",
  // Unpooled rooms with no pending picks require no bag normalization.
  work: { ratio: 1 },
  owns: ["src/game/campaign.ts"],
  law: {
    statement:
      "Every v1 restore across all six phases coalesces retired IDs into Classic without disturbing the board, surviving order, or eligible queued picks; IDs other than Classic and 01 through 80 are rejected.",
    authority:
      "campaign.boundaries.test.ts restores every v1 theme; campaign.machine.test.ts mid-bag migration and collapsed selection.",
    limits:
      "Classic and two-digit IDs 00–81, valid current boards, pools up to 80 entries and queues up to 24. No arbitrary future schema versions.",
  },
  histories: {
    ...seed,
    arbitrary: legacy,
    runs: 30,
    states: [
      ...phases,
      "merge",
      "collapse",
      "invalid",
      "orphan",
      "all v1",
      "no selection",
      "no queue",
      "no active",
      "zero ID",
      "Classic",
    ],
    measured: ["retained"],
    constructed: [
      ...phases.map((phase) => ({
        name: `repair ${phase}`,
        enters: [phase, "merge"],
        build: (base: Legacy) => ({ ...midBag(base), phase }),
      })),
      {
        name: "all v1 IDs",
        enters: ["all v1"],
        build: (base) => ({
          ...base,
          active: 80,
          pool: Array.from({ length: 80 }, (_, i) => i + 1),
          queue: base.queue?.filter((id) => !invalidId(id)) ?? null,
        }),
      },
      { name: "mid bag", enters: ["merge"], build: midBag },
      {
        name: "collapsed",
        enters: ["collapse"],
        build: (base) => ({ ...base, active: 80, pool: [3, 80], queue: [3] }),
      },
      {
        name: "unknown",
        enters: ["invalid"],
        build: (base) => ({ ...base, active: 81 }),
      },
      {
        name: "zero active",
        enters: ["invalid", "zero ID"],
        build: (base) => ({ ...base, active: 0 }),
      },
      {
        name: "zero in pool",
        enters: ["invalid", "zero ID"],
        build: (base) => ({ ...midBag(base), pool: [1, 0] }),
      },
      {
        name: "unknown queued",
        enters: ["invalid"],
        build: (base) => ({ ...midBag(base), queue: [40, 81] }),
      },
      {
        name: "no selection",
        enters: ["no selection"],
        build: (base) => ({ ...base, active: null, pool: [], queue: null }),
      },
      {
        name: "active only",
        enters: ["no queue"],
        build: (base) => ({ ...base, active: 40, pool: [], queue: null }),
      },
      {
        name: "select first",
        enters: ["no active", "no queue"],
        build: (base) => ({
          ...base,
          active: null,
          pool: [40, 1],
          queue: null,
        }),
      },
      {
        name: "literal Classic",
        enters: ["Classic"],
        build: (base): Legacy => ({
          ...base,
          active: "classic",
          pool: [1, "classic", 3, 40],
          queue: ["classic", 1],
        }),
      },
      {
        name: "stray suffix",
        enters: ["orphan"],
        build: (base) => ({ ...base, active: 65, pool: [], queue: [1] }),
      },
    ],
  },
  model: legacyModel,
  driver: drive((plan, observe, api) => {
    const result = migrated(plan, api);
    observe("bag", result?.bag ?? null);

    if (result) {
      observe("base", result.base);
      observe("board", result.board);
      observe("restored", result.restored);
    }
  }),
  reached: ({ phase, active, pool, queue }, _, expected) => {
    const states: string[] = [];

    if (!expected) {
      states.push("invalid");
    }

    if (expected && pool.length > 1 && !("themes" in expected)) {
      states.push("collapse");
    }

    if (expected && new Set(pool).size === 80) {
      states.push("all v1");
    }

    if (
      expected &&
      "themes" in expected &&
      expected.themes &&
      expected.themes.length < pool.length
    ) {
      states.push("merge", phase);
    }

    if (!pool.length && queue?.length) {
      states.push("orphan");
    }

    if (active !== null && expected?.theme === digits(active)) {
      states.push("retained");
    }

    states.push(...legacyFields({ active, pool, queue }));

    return states;
  },
  check: (plan, trace, expected) =>
    differs("bag", legacyLaw, trace[0]?.value, expected) ??
    differs("board", legacyLaw, trace[1]?.value, trace[2]?.value) ??
    differs(
      "restored",
      legacyLaw,
      trace[3]?.value,
      expected
        ? { ...phaseBase(plan.phase, plan.offset), ...expected }
        : undefined
    ) ??
    pass,
  calibrations: [
    {
      name: "drop the remaining draws",
      law: legacyLaw,
      history: { constructed: "mid bag" },
      corrupt: corrupt("bag", { theme: "01", themes: ["01", "classic", "40"] }),
    },
  ],
});

// The guard is used directly on a live value, not on a decoded copy. The
// same malformed pool can be repairable as v1 storage and unusable here.
const candidate = fc.record({
  ...roomInput,
  active: fc.option(fc.constantFrom(...live)),
  pool: fc.array(fc.constantFrom(...live), { maxLength: 5 }),
  queue: fc.array(fc.constantFrom(...live), { maxLength: 4 }),
});

type Candidate = Generated<typeof candidate>;

const closureLaw = "guarded states support snapshot and decide";

const guarded = (
  { phase, offset, active, pool, queue }: Candidate,
  observe: Observe,
  { engine, deal }: Runtime
) => {
  const base = phaseBase(phase, offset);
  const selected = active ? { ...base, theme: active } : base;
  const pooled = pool.length ? { ...selected, themes: pool } : selected;
  const state = queue.length ? { ...pooled, themeQueue: queue } : pooled;

  if (!Schema.is(engine.GameState)(state)) {
    const result = Schema.decodeUnknownResult(Schema.toType(engine.GameState))(
      state
    );

    observe("guard", "rejected");
    observe(
      "diagnostic",
      Result.isFailure(result) ? result.failure.message : null
    );

    return;
  }

  // Probe both public consumers even when the other one has failed.
  try {
    engine.snapshot(state, 0, time(0));
    observe("snapshot", "usable");
  } catch (error) {
    observe("snapshot", String(error));
  }

  try {
    const next = deal(state, 0);
    engine.snapshot(next, 1, time(0));
    observe("decide", next.phase);

    if (phase === "Lobby" && pool.length > 1) {
      observe("first draw", next.theme !== state.theme);

      const replay = Effect.runSync(
        engine.decide(
          next,
          null,
          Command.cases.PlayAgain.make(fields(next.campaign, "replay")),
          time(78_000),
          [],
          "again"
        )
      );

      const following = deal(replay.state, 78_000);
      observe("second draw", following.theme !== next.theme);
    }
  } catch (error) {
    observe("decide", String(error));
  }
};

const closureModel = ({ phase, active, pool, queue }: Candidate) => {
  const consumers: (string | boolean)[] = [
    "usable",
    phase === "Lobby" ? "Countdown" : phase,
  ];

  if (phase === "Lobby" && pool.length > 1) {
    consumers.push(true, true);
  }

  return {
    valid:
      pool.length === 0
        ? queue.length === 0
        : active !== null &&
          pool.includes(active) &&
          new Set(pool).size === pool.length &&
          new Set(queue).size === queue.length &&
          queue.every((t) => t !== active && pool.includes(t)),
    consumers,
  };
};

const liveIssues = ({
  active,
  pool,
  queue,
}: Pick<Candidate, "active" | "pool" | "queue">) => {
  const states: string[] = [];

  if (new Set(pool).size !== pool.length) {
    states.push("duplicate");
  }

  if (active && pool.length && !pool.includes(active)) {
    states.push("outside");
  }

  if (!active && pool.length) {
    states.push("absent");
  }

  if (active && queue[0] === active) {
    states.push("repeat active");
  }

  if (new Set(queue).size !== queue.length) {
    states.push("repeat pending");
  }

  if (!pool.length && queue.length) {
    states.push("stray");
  }

  return states;
};

oracleProperty({
  id: "campaign-live-closure",
  owns: ["src/game/campaign.ts", "src/game/round.ts"],
  law: {
    statement:
      "For every phase, the live guard accepts exactly usable theme selections: pending picks are distinct pool members other than the active selection. Rejections identify that constraint. Snapshot and decide work without decoding first; multi-theme lobbies draw without repeats.",
    authority:
      "GameState.Type is the input of snapshot and decide; wire.ts ThemePool and Snapshot require unique selections containing the active ID; campaign.machine.test.ts requires each draw to change theme.",
    limits:
      "Live IDs with pools up to five and queues up to four; two draws from Lobby, one StartCampaign request elsewhere. Legacy input belongs to the decoder.",
  },
  histories: {
    ...seed,
    arbitrary: candidate,
    runs: 24,
    states: [
      ...phases,
      "unthemed",
      "single",
      "queue outside",
      "active later",
      "unique",
      "duplicate",
      "outside",
      "absent",
      "stray",
      "repeat active",
      "repeat pending",
    ],
    measured: ["accepted"],
    constructed: [
      ...phases.flatMap((phase) => [
        {
          name: `valid ${phase}`,
          enters: ["unique"],
          build: (base: Candidate): Candidate => ({
            ...base,
            phase,
            active: "01",
            pool: ["01", "02"],
            queue: ["02"],
          }),
        },
        {
          name: `invalid ${phase}`,
          enters: [phase, "active later"],
          build: (base: Candidate): Candidate => ({
            ...base,
            phase,
            active: "01",
            pool: ["01", "02"],
            queue: ["02", "01"],
          }),
        },
      ]),
      {
        name: "unthemed lobby",
        enters: ["unthemed"],
        build: (base): Candidate => ({
          ...base,
          phase: "Lobby",
          active: null,
          pool: [],
          queue: [],
        }),
      },
      {
        name: "fixed lobby",
        enters: ["single"],
        build: (base): Candidate => ({
          ...base,
          phase: "Lobby",
          active: "01",
          pool: [],
          queue: [],
        }),
      },
      {
        name: "foreign pending",
        enters: ["queue outside"],
        build: (base): Candidate => ({
          ...base,
          active: "01",
          pool: ["01", "02"],
          queue: ["04"],
        }),
      },
      {
        name: "duplicate pool",
        enters: ["duplicate"],
        build: (base): Candidate => ({
          ...base,
          active: "01",
          pool: ["01", "01"],
          queue: [],
        }),
      },
      {
        name: "excluded active",
        enters: ["outside"],
        build: (base): Candidate => ({
          ...base,
          active: "02",
          pool: ["01"],
          queue: [],
        }),
      },
      {
        name: "missing active",
        enters: ["absent"],
        build: (base): Candidate => ({
          ...base,
          active: null,
          pool: ["01"],
          queue: [],
        }),
      },
      {
        name: "active at head",
        enters: ["repeat active"],
        build: (base): Candidate => ({
          ...base,
          active: "01",
          pool: ["01", "02"],
          queue: ["01"],
        }),
      },
      {
        name: "repeated pending",
        enters: ["repeat pending"],
        build: (base): Candidate => ({
          ...base,
          active: "01",
          pool: ["01", "02"],
          queue: ["02", "02"],
        }),
      },
      {
        name: "orphan queue",
        enters: ["stray"],
        build: (base): Candidate => ({ ...base, pool: [], queue: ["01"] }),
      },
    ],
  },
  reached: ({ phase, active, pool, queue }, trace, expected) => {
    const states: string[] = [];

    if (!pool.length && !queue.length && phase === "Lobby") {
      states.push(active === null ? "unthemed" : "single");
    }

    if (pool.length && queue.some((id) => !pool.includes(id))) {
      states.push("queue outside");
    }

    if (active && queue.slice(1).includes(active)) {
      states.push("active later", phase);
    }

    if (trace[0]?.checkpoint === "snapshot") {
      states.push("accepted");
    }

    if (expected.valid && pool.length) {
      states.push("unique");
    }

    states.push(...liveIssues({ active, pool, queue }));

    return states;
  },
  driver: drive(guarded),
  model: closureModel,
  check: (_, trace, expected) => {
    if (expected.valid) {
      return (
        differs(
          "live consumers",
          closureLaw,
          trace.map((o) => o.value),
          expected.consumers
        ) ?? pass
      );
    }

    const reason = String(trace[1]?.value);

    if (
      !reason.includes("active and pending themes") ||
      !reason.includes("distinct members")
    ) {
      return violation(
        "diagnostic",
        "missing live selection constraint",
        closureLaw
      );
    }

    return differs("guard", closureLaw, trace[0]?.value, "rejected") ?? pass;
  },
  calibrations: [
    {
      name: "unprojectable live lobby",
      law: closureLaw,
      history: { constructed: "valid Lobby" },
      corrupt: corrupt("snapshot", "schema failure"),
    },
  ],
});

// Perturb just one invariant of an otherwise balanced save. In particular,
// make bogus discoveries affordable so a sum check alone cannot reject them.
const damage = [
  "lobby total",
  "lobby finds",
  "expired total",
  "countdown revealed on level 1",
  "fresh countdown",
  "concealed duplicate letter",
  "visible duplicate letter",
  "valid",
  "unknown player",
  "unknown word",
  "duplicate claim",
  "concealed",
  "score",
  "total",
  "finder",
  "prior finds",
  "prior points",
  "target",
  "duration",
  "revealed",
  "deck order",
  "duplicate level",
  "deck level",
  "duplicate player",
  "countdown",
  "results",
  "expired",
  "lobby",
  "premature reveal",
  "finished",
  "playing",
  "prior on first",
  "no extras",
] as const;

const storedLaw = "balanced saves only";

const tamper = fc.record({
  fault: fc.constantFrom(...damage),
  offset: fc.integer({ min: 0, max: 1000 }),
  index: fc.nat(boards.length - 1),
  seat: fc.nat(3),
  count: fc.integer({ min: 2, max: 4 }),
  online: fc.boolean(),
});

const exposed = (board: PuzzleData) => ({
  ...board,
  tiles: board.tiles.map((t) => ({ ...t, hidden: false })),
});

const saveInput = ({
  fault,
  offset,
  index,
  seat,
  count,
  online,
}: Generated<typeof tamper>) => {
  const names = roster(online);
  const players = [...names, ...names].slice(seat, seat + count);
  const [finder, peer] = players;

  if (!finder || !peer) {
    throw new Error("missing players");
  }

  const lobby = {
    campaign: "day",
    players,
    phase: "Lobby",
    total: 0,
  };

  const paid = (points: number, finds: number) => [
    { ...finder, points, finds },
    ...players.slice(1),
  ];

  const saved = (i: number, words: string[]) => {
    const puzzle = boardAt(i);
    const score = wordValue(words.join(""));

    return {
      ...lobby,
      players: paid(score, words.length),
      total: score,
      phase: "Playing",
      puzzle,
      deck: boards.slice(i + 1),
      start: offset,
      end: offset + puzzle.seconds * 1000,
      finds: words.map((word) => ({ word, finder: finder.name })),
      score,
      target: goal(puzzle),
    };
  };

  const base = saved(index, ["TEN"]);
  const next = (index % 3) + 1;
  const successor = boardAt(next);
  const last = boardAt(next + 1);
  const deckBase = saved(next - 1, ["TEN"]);
  const hiddenIndex = 2 + (index % 3);
  const countdown = { ...saved(hiddenIndex, []), phase: "Countdown" };

  const complete = {
    ...saved(index, [...base.puzzle.answers]),
    puzzle: exposed(base.puzzle),
  };

  const samples = {
    "unknown player": {
      ...base,
      finds: [{ word: "TEN", finder: "Missing" }],
      players: paid(6, 2),
      total: 6,
    },
    "unknown word": saved(index, ["ENT"]),
    "duplicate claim": saved(index, ["TEN", "TEN"]),
    concealed: saved(hiddenIndex, ["TAE"]),
    "concealed duplicate letter": saved(1, ["PLANTAE"]),
    "visible duplicate letter": {
      ...saved(1, ["PLANTAE"]),
      puzzle: exposed(boardAt(1)),
    },
    score: { ...base, score: 4 },
    total: { ...base, total: 4 },
    finder: { ...base, finds: [{ word: "TEN", finder: peer.name }] },
    "prior finds": { ...base, total: 5, players: paid(5, 2) },
    "prior points": { ...base, total: 6, players: paid(6, 1) },
    target: { ...base, target: base.target - 1 },
    duration: { ...base, end: base.end + 1 },
    revealed: { ...saved(hiddenIndex, ["TEN"]), revealed: true },
    "duplicate level": { ...deckBase, deck: [successor, successor] },
    "deck order": { ...deckBase, deck: [last, successor] },
    "deck level": { ...base, deck: [base.puzzle] },
    "duplicate player": {
      ...lobby,
      players: [...players, { ...finder, name: finder.name.toLowerCase() }],
    },
    countdown: { ...base, phase: "Countdown" },
    results: { ...base, phase: "Results" },
    expired: { ...lobby, phase: "Expired" },
    "expired total": { ...lobby, phase: "Expired", players: [], total: 1 },
    lobby: { ...lobby, players: paid(1, 0) },
    "lobby total": { ...lobby, total: 1 },
    "lobby finds": { ...lobby, players: paid(0, 1) },
    "countdown revealed on level 1": {
      ...saved(0, []),
      phase: "Countdown",
      revealed: true,
    },
    "fresh countdown": { ...saved(index, []), phase: "Countdown" },
    "premature reveal": { ...countdown, puzzle: exposed(countdown.puzzle) },
    finished: { ...complete, phase: "Final" },
    playing: complete,
    "prior on first": { ...saved(0, ["TEN"]), total: 6, players: paid(6, 2) },
    "no extras": { ...base, puzzle: Struct.omit(base.puzzle, ["extras"]) },
    valid: base,
  };

  return samples[fault];
};

// Reconstruct the outstanding portion of the ledger independently. Each
// earlier find must be affordable; level one admits no outstanding balance.
const affordable = (
  player: PlayerData,
  claims: readonly { finder: string; word: string }[],
  level: number
) => {
  const personal = claims.filter((c) => c.finder === player.name);
  const carry = player.points - wordValue(personal.map((c) => c.word).join(""));
  const count = player.finds - personal.length;

  return count === 0
    ? carry === 0
    : level > 1 && count > 0 && carry >= 3 * count;
};

const validSave = (input: ReturnType<typeof saveInput>) => {
  const { players, total, phase } = input;
  const keys = new Set(players.map((p) => p.name.toLowerCase()));

  if (
    keys.size !== players.length ||
    players.reduce((n, p) => n + p.points, 0) !== total
  ) {
    return false;
  }

  if (!("puzzle" in input)) {
    return (
      total === 0 &&
      players.every((p) => p.finds === 0 && p.points === 0) &&
      (phase === "Lobby" || players.length === 0)
    );
  }

  const { puzzle, finds, score } = input;

  const visible = puzzle.tiles.filter((t) => !t.hidden).map((t) => t.face);

  const fits = (word: string) =>
    [...word].every(
      (letter) =>
        word.split(letter).length - 1 <=
        visible.filter((face) => face === letter).length
    );

  const words = new Set(finds.map((c) => c.word));
  const bonus = "extras" in puzzle ? (puzzle.extras ?? []) : [];
  const legal = new Set([...puzzle.answers, ...bonus]);

  const credited = finds.every(
    (c) =>
      legal.has(c.word) &&
      players.some((p) => p.name === c.finder) &&
      fits(c.word)
  );

  return (
    credited &&
    words.size === finds.length &&
    score === wordValue([...words].join("")) &&
    players.every((p) => affordable(p, finds, puzzle.level)) &&
    validRound({ ...input, puzzle }, words)
  );
};

const validRound = (
  input: Extract<ReturnType<typeof saveInput>, { puzzle: unknown }> & {
    puzzle: PuzzleData;
  },
  words: Set<string>
) => {
  const { phase, puzzle, deck, start: began, end, score, target } = input;
  const levels = [puzzle, ...deck].map((p) => p.level);
  const hidden = puzzle.tiles.filter((t) => t.hidden).length;

  if (
    new Set(levels).size !== levels.length ||
    levels.join("") !== levels.toSorted().join("")
  ) {
    return false;
  }

  if (
    end - began !== 1000 * puzzle.seconds ||
    target !==
      Math.ceil((puzzle.percent * wordValue(puzzle.answers.join(""))) / 100)
  ) {
    return false;
  }

  if ("revealed" in input && input.revealed && hidden) {
    return false;
  }

  if (phase === "Countdown") {
    return (
      !("revealed" in input && input.revealed) &&
      !words.size &&
      hidden === boards[puzzle.level - 1]?.tiles.filter((t) => t.hidden).length
    );
  }

  if (phase === "Playing") {
    return puzzle.answers.some((w) => !words.has(w));
  }

  return (phase === "Results") === (score >= target && deck.length > 0);
};

oracleProperty({
  id: "campaign-save",
  owns: ["src/game/campaign.ts", "src/game/round.ts"],
  law: {
    statement:
      "A saved room must reconcile level order, clock, phase, visible discoveries and individual credit, identifying inconsistent decks, duplicate discoveries, scores and targets on rejection.",
    authority:
      "campaign.boundaries.test.ts damaged persisted states, concealed discoveries, carryover and reassigned credit.",
    limits:
      "Five synthetic boards and two to four players. Single-invariant perturbations of a small balanced ledger, not an exhaustive proof of reachable states.",
  },
  histories: {
    ...seed,
    arbitrary: tamper,
    runs: 36,
    states: damage,
    measured: ["decoded"],
    constructed: damage.map((fault) => ({
      name: `save ${fault}`,
      enters: [fault],
      build: (base: Generated<typeof tamper>) => ({ ...base, fault }),
    })),
  },
  resolve: (plan) => ({ ...plan, input: saveInput(plan) }),
  model: ({ input }) => validSave(input),
  driver: drive(({ input }, observe, { engine }) => {
    const result = Schema.decodeUnknownResult(engine.GameState)(input);
    observe("decoded", Result.isSuccess(result));

    if (Result.isFailure(result)) {
      observe("diagnostic", result.failure.message);
    }
  }),
  reached: ({ fault }, trace) =>
    trace[0]?.value === true ? [fault, "decoded"] : [fault],
  check: ({ fault }, trace, expected) => {
    const mismatch = differs("decoded", storedLaw, trace[0]?.value, expected);

    if (mismatch) {
      return mismatch;
    }

    const phrase = new Map([
      ["duplicate player", "Player names must be unique"],
      ["duplicate level", "strictly increasing order"],
      ["duplicate claim", "Each word can be discovered only once"],
      ["score", "player scores"],
      ["target", "dealt levels, target and duration"],
    ]).get(fault);

    if (phrase && !String(trace[1]?.value).includes(phrase)) {
      return violation("diagnostic", `missing ${phrase}`, storedLaw);
    }

    return pass;
  },
  calibrations: [
    {
      name: "duplicated finder paid twice",
      law: storedLaw,
      history: { constructed: "save duplicate claim" },
      corrupt: corrupt("decoded", true),
    },
  ],
});

// At end the same snapshot and lack of a deadline are owed however the
// server got there. Compare after JSON: the raw hidden flags need not agree.
const reconcile = (
  { engine, encode, decode }: Runtime,
  game: Game.State,
  now: DateTime.Utc
) => {
  const atEnd = decode(encode(Effect.runSync(engine.advance(game, now))));

  return {
    view: engine.snapshot(atEnd, 1, now),
    deadline: engine.deadline(atEnd),
  };
};

const wakeLaw = "late wake agrees with scheduled reveal";

oracleProperty({
  id: "campaign-wake",
  owns: ["src/game/campaign.ts", "src/game/lifecycle.ts", "src/game/round.ts"],
  law: {
    statement:
      "In Campaign, a wake before start cannot open Countdown. A delayed wake from Countdown at or beyond end must yield the same finished snapshot and deadline as a wake at the two-thirds reveal followed by end, including after restore.",
    authority:
      "README time reconciliation; campaign.machine.test.ts stale wake, machine identity and deadline agreement; campaign.test.ts deadline reconciliation.",
    limits:
      "One board and no guesses; equality of stored reveal markers after finish is unspecified.",
  },
  histories: {
    ...seed,
    arbitrary: fc.record({
      index: fc.integer({ min: 0, max: 4 }),
      now: fc.nat(1_000_000),
      late: fc.nat(180_000),
    }),
    runs: 12,
    states: ["at end", "past end"],
    measured: ["decoy"],
    constructed: [
      {
        name: "exact end",
        enters: ["at end"],
        build: (base) => ({ ...base, late: 0 }),
      },
      {
        name: "past end",
        enters: ["past end"],
        build: (base) => ({ ...base, late: Math.max(1, base.late) }),
      },
    ],
  },
  resolve: ({ index, now, late }) => {
    const board = boards[index];

    if (!board) {
      throw new Error("missing board");
    }

    return { now, board, late, end: now + 3000 + board.seconds * 1000 };
  },
  model: ({ board }) => ({
    phase: "Final",
    deadline: undefined,
    tiles: board.tiles.map(({ face, decoy }, id) => ({
      face,
      id,
      decoy,
      value: wordValue(face),
    })),
  }),
  driver: drive(async ({ now, board, late, end }, observe, api) => {
    const { engine, room, deal, decode, encode } = api;
    const countdown = deal(room(), now, [board]);
    const when = time(end + late);
    const direct = reconcile(api, countdown, when);

    const revealed = Effect.runSync(
      engine.advance(countdown, time(end - (board.seconds * 1000) / 3))
    );

    observe("direct", direct);
    observe("via reveal", reconcile(api, decode(encode(revealed)), when));
    observe("finished", {
      phase: direct.view.phase,
      tiles: direct.view.tiles,
      deadline: direct.deadline,
    });
    // advance screens early alarms. Send one through the public chart too:
    // replacing its own admission guard must not be hidden by that screen.
    const { Campaign, Events } = await import("../src/game/lifecycle.ts");

    const initial = Effect.runSync(
      Machine.planInitial(Campaign, { campaign: "day", players: roster(true) })
    );

    const dealt = Effect.runSync(
      Machine.plan(
        Campaign,
        initial.state,
        Events.StartCampaign({ now: time(now), deck: [board] })
      )
    );

    const early = Effect.runSync(
      Machine.plan(Campaign, dealt.next, Events.Wake({ now: time(now + 2999) }))
    );

    observe("stale wake", {
      machine: Campaign.id,
      phase: early.next.state.path,
    });
  }),
  reached: ({ board, late }) => {
    const labels = [late ? "past end" : "at end"];

    if (board.tiles.some((t) => t.decoy)) {
      labels.push("decoy");
    }

    return labels;
  },
  check: (_, trace, expected) =>
    differs("stale wake", wakeLaw, trace[3]?.value, {
      machine: "Campaign",
      phase: "Countdown",
    }) ??
    differs("finish", wakeLaw, trace[2]?.value, expected) ??
    differs("late wake", wakeLaw, trace[0]?.value, trace[1]?.value) ??
    pass,
  calibrations: [
    {
      name: "delayed wake still playing",
      law: wakeLaw,
      history: { constructed: "exact end" },
      corrupt: corrupt("direct", { phase: "Playing" }),
    },
  ],
});

// Neither a departure policy nor a zero-seat deal policy follows from Start.
// Check their common guarantees: no phantom earnings or player, and any
// deal must start the actual successor with the earned total intact.
const disconnected = fc.record({
  now: fc.nat(50_000),
  who: fc.constantFrom("", "Ghost"),
  reverse: fc.boolean(),
});

const seatLaw = "departure and zero-seat credit";

const departed = (
  plan: Generated<typeof disconnected>,
  observe: Observe,
  { engine, room, deal }: Runtime
) => {
  const { now, who, reverse } = plan;
  let game = deal(room(), now, boards.slice(2, 4));

  const command = (actor: string | null, c: CommandData, at = now + 3000) =>
    Effect.runSync(engine.decide(game, actor, c, time(at)));

  const leave = Command.cases.Leave.make(fields("day", "leave"));

  const submit = (word: string) =>
    Command.cases.SubmitGuess.make({
      ...fields("day", word),
      round: "day.3",
      word,
    });

  const denied = command(who, submit("TEN"));
  observe("guess", {
    outcome: denied.outcome,
    total: denied.state.total,
    points: denied.points,
  });
  game = denied.state;

  const departure = Effect.runSyncExit(
    engine.decide(game, who, leave, time(now + 3000))
  );

  observe("before", game);

  if (Exit.isSuccess(departure)) {
    game = departure.value.state;
    observe("departure", { ok: true, state: game });
  } else {
    const error = Option.getOrNull(Exit.findErrorOption(departure));
    observe("departure", {
      ok: false,
      boundary: error && "boundary" in error ? error.boundary : null,
    });
  }

  for (const word of ["TEN", "TAE", "TEA", "EAT"]) {
    game = command("Ada", submit(word)).state;
  }

  const seats = ["Ren", "Ada", "Mass"];

  for (const player of reverse ? seats.toReversed() : seats) {
    game = command(player, leave).state;
  }

  const next = command(
    null,
    Command.cases.NextLevel.make({ ...fields("day", "next"), round: "day.3" }),
    now + 78_000
  );

  const view = engine.snapshot(next.state, 1, time(now + 78_000));
  observe("zero seats", {
    phase: view.phase,
    level: view.level,
    total: view.total,
    online: view.players.filter((p) => p.online).length,
    outcome: next.outcome,
  });
};

oracleProperty({
  id: "campaign-departure",
  owns: ["src/game/campaign.ts", "src/game/lifecycle.ts", "src/game/round.ts"],
  law: {
    statement:
      "An unknown identity cannot score or remove another player, and a NextLevel request after every player departs must preserve earned points and either deal the successor or stay in Results.",
    authority:
      "campaign.machine.test.ts online submitter and credit conservation; campaign.boundaries.test.ts departing players keep credit; wire.ts Nickname.",
    limits:
      "An empty Leave may fail event validation, and no particular successful reply to an unknown Leave is specified. No decision whether NextLevel should wait for a connected player.",
  },
  histories: {
    ...seed,
    arbitrary: disconnected,
    runs: 24,
    states: ["unknown", "empty"],
    measured: ["dealt"],
    constructed: [
      {
        name: "unknown seat",
        enters: ["unknown"],
        build: (base) => ({ ...base, who: "Ghost" }),
      },
      {
        name: "empty identity",
        enters: ["empty"],
        build: (base) => ({ ...base, who: "" }),
      },
    ],
  },
  model: ({ who }) => ({
    refusals: who.length === 0 ? [{ ok: false, boundary: "event" }] : [],
    denied: { outcome: "Wrong role", total: 0, points: 0 },
    allowed: [
      { phase: "Countdown", level: 4, total: 12, online: 0, outcome: "OK" },
      {
        phase: "Results",
        level: 3,
        total: 12,
        online: 0,
        outcome: "Wait for players",
      },
      {
        phase: "Results",
        level: 3,
        total: 12,
        online: 0,
        outcome: "Round closed",
      },
    ],
  }),
  driver: drive(departed),
  reached: ({ who }, trace) => {
    const states = [who ? "unknown" : "empty"];

    if (
      Schema.is(Schema.Struct({ phase: Schema.Literal("Countdown") }))(
        trace[3]?.value
      )
    ) {
      states.push("dealt");
    }

    return states;
  },
  check: (_, trace, expected) => {
    const denied = differs("guess", seatLaw, trace[0]?.value, expected.denied);

    if (denied) {
      return denied;
    }

    const outcomes = [
      { ok: true, state: trace[1]?.value },
      ...expected.refusals,
    ];

    if (
      !outcomes.some(
        (item) => !differs("departure", seatLaw, trace[2]?.value, item)
      )
    ) {
      return violation(
        "departure",
        "unexpected failure or changed state",
        seatLaw
      );
    }

    return expected.allowed.some(
      (item) => !differs("next", seatLaw, trace[3]?.value, item)
    )
      ? pass
      : violation("zero seats", "unexpected advancement or credit", seatLaw);
  },
  calibrations: [
    {
      name: "lost departed credit",
      law: seatLaw,
      history: { constructed: "unknown seat" },
      corrupt: corrupt("zero seats", {
        phase: "Countdown",
        level: 4,
        total: 0,
        online: 0,
        outcome: "OK",
      }),
    },
  ],
});
