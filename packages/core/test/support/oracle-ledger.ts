// A clock and a log suffice: start fixes both deadlines; the first claims
// since the last replay fix the roster, the current rack and both scores.
// No production transition, puzzle, theme or scoring functions run here.
import * as fc from "fast-check";

import type { PlayerData, SnapshotData } from "../../src/protocol/wire.ts";
import type { PuzzleData } from "../../src/puzzle/rack.ts";
import {
  credit,
  expectedSlots,
  expectedTiles,
  firstClaim,
  goal,
  standing,
  sum,
} from "./claim-ledger.ts";
import type { Claim } from "./claim-ledger.ts";

const names = ["Ada", "Ren", "Maß", "Mass"] as const;

const actions = [
  "StartCampaign",
  "SubmitGuess",
  "SetTheme",
  "NextLevel",
  "PlayAgain",
  "Leave",
  "advance",
  "restore",
  "expire",
] as const;

const edges = [
  "valid",
  "old campaign",
  "old round",
  "same replay",
  "empty replay",
] as const;

const answers = ["TEN", "ANT", "NET", "TAN", "PAN"] as const;
const bonuses = ["TAE", "NAP", "PEN", "TAP", "APE", "EAT", "TEA"];

const words = [
  ...answers,
  ...bonuses,
  "PLANTAE",
  "PLANET",
  "PLANETS",
  "PLANETSI",
  "PENTA",
  "AXE",
  "",
  " tae ",
];

const racks = [
  ["PENTA", 0, 90, 35],
  ["PLANTAE", 1, 90, 40],
  ["PLANETX", 1, 75, 45],
  ["PLANETSX", 2, 75, 50],
  ["PLANETSIX", 2, 60, 55],
] as const;

// The same vocabulary across levels lets a stale request name a word
// that would have scored on the successor. X is the only decoy.
export const boards: readonly PuzzleData[] = racks.map(
  ([rack, hidden, seconds, percent], i) => ({
    level: i + 1,
    seconds,
    percent,
    tiles: rack.split("").map((face, index) => ({
      face,
      hidden:
        (hidden > 0 && index === rack.indexOf("A")) ||
        (hidden === 2 && face === "L"),
      decoy: face === "X",
    })),
    answers: [...answers, rack.replace("X", "")],
    extras: bonuses,
  })
);

const turns = fc.tuple(
  fc.oneof(
    fc.constantFrom(...actions),
    fc.constantFrom("StartCampaign", "SubmitGuess", "SubmitGuess", "advance")
  ),
  fc.constantFrom(null, null, "Ada", "Ren", "Maß", "Ghost"),
  fc.oneof(
    fc.constantFrom(
      0,
      0,
      1,
      2999,
      3000,
      40_000,
      43_000,
      50_000,
      53_000,
      60_000,
      63_000,
      78_000
    ),
    fc.integer({ min: 0, max: 180_000 })
  ),
  fc.constantFrom(...edges, "valid", "valid"),
  fc.oneof(fc.constantFrom(...words), fc.string({ maxLength: 24 }))
);

type Generated<A> = A extends fc.Arbitrary<infer T> ? T : never;

export type Turn = Generated<typeof turns>;

export const turn = (
  action: Turn[0],
  actor: Turn[1] = null,
  delay = 0,
  edge: Turn[3] = "valid",
  word = "TEN"
): Turn => [action, actor, delay, edge, word];

export const history = fc.record({
  time: fc.integer({ min: 0, max: 2_000_000_000 }),
  first: fc.integer({ min: 1, max: 5 }),
  count: fc.integer({ min: 0, max: 5 }),
  online: fc.boolean(),
  moves: fc.array(turns, { minLength: 1, maxLength: 36 }),
});

export type History = Generated<typeof history>;

export const deckFor = ({ first, count }: History) =>
  boards.slice(first - 1, first - 1 + count);

// Mass never departs. Empty rooms exercise admission without imposing a
// rule for NextLevel after every phone disconnects.
export const roster = (online: boolean): PlayerData[] =>
  names.map((name) => ({
    name,
    online: online && name !== "Maß",
    finds: 0,
    points: 0,
  }));

const noClaims: readonly Claim[] = [];

const initial = (
  online: boolean,
  phase: SnapshotData["phase"] = "Lobby",
  theme?: SnapshotData["theme"]
) => ({
  campaign: "day",
  players: roster(online),
  claims: noClaims,
  phase,
  start: 0,
  index: -1,
  theme,
});

type Ledger = ReturnType<typeof initial>;

// The public phase table (campaign.machine.test.ts): a replay is a new
// lobby; a passed level with a successor is the only route to NextLevel.
// Leave and SetTheme are room-wide. Unknown events on a phase are closed.
const admitted = {
  Lobby: ["StartCampaign"],
  Countdown: [],
  Playing: ["SubmitGuess"],
  Results: ["NextLevel"],
  Final: ["PlayAgain"],
  Expired: [],
} satisfies Record<SnapshotData["phase"], Turn[0][]>;

const boardAt = (ledger: Ledger, deck: readonly PuzzleData[]) => {
  const puzzle = deck[ledger.index];
  const claims = ledger.claims.filter((c) => c.level === puzzle?.level);
  const score = sum(claims);

  const target = puzzle ? goal(puzzle) : 0;

  const end = ledger.start + (puzzle?.seconds ?? 0) * 1000;

  return { claims, puzzle, score, target, end };
};

const finish = (ledger: Ledger, deck: readonly PuzzleData[]) => {
  const { score, target } = boardAt(ledger, deck);
  ledger.phase =
    score >= target && deck[ledger.index + 1] ? "Results" : "Final";
};

const clear = (ledger: Ledger) => {
  ledger.phase = "Expired";
  ledger.claims = [];
  ledger.players = [];
  ledger.index = -1;
  ledger.start = 0;
};

const guess = (
  ledger: Ledger,
  deck: readonly PuzzleData[],
  player: string,
  input: string
) => {
  const puzzle = deck[ledger.index];

  if (!puzzle) {
    return credit("Outside puzzle");
  }

  const { claims, reply } = firstClaim(ledger.claims, puzzle, player, input);
  ledger.claims = claims;

  const found = new Set(
    claims.filter((c) => c.level === puzzle.level).map((c) => c.word)
  );

  if (puzzle.answers.every((word) => found.has(word))) {
    finish(ledger, deck);
  }

  return reply;
};

// All mutations are private to one model invocation. The clock moves before
// admission, even for stale requests; storage itself never wakes a room.
const apply = (
  ledger: Ledger,
  deck: readonly PuzzleData[],
  move: Turn,
  now: number,
  id: string
) => {
  const [action] = move;

  if (action === "restore") {
    return null;
  }

  if (action === "expire") {
    clear(ledger);

    return null;
  }

  if (ledger.phase === "Countdown" && now >= ledger.start) {
    ledger.phase = "Playing";
  }

  if (ledger.phase === "Playing" && now >= boardAt(ledger, deck).end) {
    finish(ledger, deck);
  }

  if (action === "advance") {
    return null;
  }

  return command(ledger, deck, move, now, id);
};

const command = (
  ledger: Ledger,
  deck: readonly PuzzleData[],
  move: Turn,
  now: number,
  id: string
) => {
  const [action, actor, , edge, word] = move;
  const closed = credit("Round closed");

  if (edge === "old campaign" || ledger.phase === "Expired") {
    return closed;
  }

  if (action === "Leave") {
    if (actor === null) {
      clear(ledger);
    } else {
      ledger.players = ledger.players.map((p) =>
        p.name === actor ? { ...p, online: false } : p
      );
    }

    return credit("Left");
  }

  if (action === "SubmitGuess") {
    if (!ledger.players.some((p) => p.online && p.name === actor)) {
      return credit("Wrong role");
    }
  } else if (actor !== null) {
    return credit("Wrong role");
  }

  if (action === "SetTheme") {
    ledger.theme = "40";

    return credit("OK");
  }

  if (!admitted[ledger.phase].some((tag) => tag === action)) {
    return closed;
  }

  if (action === "PlayAgain") {
    if (edge === "same replay" || edge === "empty replay") {
      return closed;
    }

    ledger.campaign = id;
    ledger.phase = "Lobby";
    ledger.claims = [];
    ledger.start = 0;
    ledger.index = -1;

    return credit("OK");
  }

  if (action !== "StartCampaign" && edge === "old round") {
    return closed;
  }

  if (action === "SubmitGuess") {
    return guess(ledger, deck, actor ?? "", word);
  }

  if (!ledger.players.some((p) => p.online)) {
    return credit("Wait for players");
  }

  if (!deck.length) {
    return closed;
  }

  ledger.phase = "Countdown";
  ledger.index += 1;
  ledger.start = now + 3000;

  return credit("OK");
};

const projection = (
  ledger: Ledger,
  deck: readonly PuzzleData[],
  now: number,
  revision: number
) => {
  const { phase, campaign, start, theme } = ledger;

  const players = ledger.players.map(({ name, online }) =>
    standing(ledger.claims, name, online)
  );

  const { puzzle, score, target, end, claims } = boardAt(ledger, deck);
  const shown = phase === "Countdown" ? undefined : puzzle;
  const finished = phase === "Results" || phase === "Final";
  const revealAt = end - Math.ceil((end - start) / 3);
  const exposed = finished || now >= revealAt;

  const tiles =
    shown === undefined ? [] : expectedTiles(shown, claims, exposed);

  const decoys =
    shown === undefined ? 0 : shown.tiles.filter((t) => t.decoy).length;

  const main = shown === undefined ? [] : shown.answers;

  const slots = expectedSlots(main, claims, finished);

  const selection = theme ? { theme } : {};

  const snapshot: Omit<SnapshotData, "_tag"> = {
    version: 1,
    revision,
    now,
    campaign,
    phase,
    players,
    tiles,
    slots,
    start,
    end,
    total: sum(ledger.claims),
    target: shown === undefined ? 0 : target,
    score,
    decoys,
    level: puzzle?.level ?? 0,
    round: puzzle ? `${campaign}.${puzzle.level}` : campaign,
    ...selection,
  };

  let deadline: number | undefined;

  if (phase === "Countdown") {
    deadline = start;
  }

  if (phase === "Playing") {
    deadline =
      !exposed && (decoys || tiles.some((t) => t.face === "?"))
        ? revealAt
        : end;
  }

  return { snapshot, deadline };
};

export const predict = (plan: History) => {
  const ledger = initial(plan.online);
  const deck = deckFor(plan);
  let now = plan.time;

  return plan.moves.map((move, i) => {
    const revision = i + 1;
    const id = String(revision);

    if (move[0] !== "restore") {
      now += move[2];
    }

    const reply = apply(ledger, deck, move, now, id);
    const receipt = reply ? { ...reply, revision, id, version: 1 } : null;

    return { ...projection(ledger, deck, now, revision), receipt };
  });
};
