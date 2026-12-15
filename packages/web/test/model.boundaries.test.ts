import assert from "node:assert/strict";

import { it } from "@effect/vitest";
import { Code, Command, Receipt, Snapshot } from "@word-rally/core/protocol";
import { Schema, Struct } from "effect";

import { Entry, Seat } from "../src/room/admission.ts";
import {
  Model,
  Msg,
  Props,
  canSubmit,
  host,
  initial,
  join,
  receive,
  remaining,
} from "../src/room/model.ts";
import { Send, Sent, Signal } from "../src/room/session.ts";

const code = Code.make("ABCD");

const props = Props.make({
  origin: "https://game.test",
  code: "",
  restore: false,
  tab: "phone",
});

const board = Snapshot.make({
  campaign: "day",
  round: "day.2",
  revision: 2,
  phase: "Playing",
  level: 2,
  now: 15_000,
  start: 3000,
  end: 93_000,
  target: 20,
  score: 0,
  total: 0,
  decoys: 0,
  players: [{ name: "June", points: 0, finds: 0, online: true }],
  tiles: [{ id: 0, face: "?", value: null, decoy: false }],
  slots: [],
});

const change = (next: typeof Snapshot.Type) =>
  Signal.Board({ board: next, code, time: 4000, player: "June" });

const joinedPlayer = () => receive(initial(props), change(board));

it("starts without a seat and only admits a normalized valid nickname and code", () => {
  const empty = initial(props);
  assert.deepEqual(empty, {
    code: "",
    name: "",
    joining: false,
    sequence: 0,
    board: null,
    entry: null,
    player: null,
    draft: { picked: [], order: [], picker: null },
    controlId: null,
    pending: [],
    feedback: "",
    announcement: "",
    time: 0,
    offset: 0,
    online: false,
    help: false,
    settings: false,
    warmEntry: null,
    warmSettings: false,
    warmedThemes: [],
  });

  for (const invalid of ["abc", "PING", "1XYZ", "QWERZ"]) {
    const rejected = join({ ...empty, code: invalid });
    assert.equal(rejected.feedback, "Enter the four letters on the display.");
    assert.equal(rejected.joining, false);
    assert.equal(rejected.entry, null);
  }

  const naming = join({ ...empty, code: "  abcd  ", feedback: "last error" });
  assert.deepEqual(naming, { ...empty, code, joining: true });

  for (const name of ["", "   ", "-June", "June!", "abcdefghijklmnopq"]) {
    const rejected = join({ ...naming, name });
    assert.equal(
      rejected.feedback,
      "Use 1–16 letters or numbers. Spaces, _ and - are fine inside."
    );
    assert.equal(rejected.entry, null);
    assert.equal(rejected.sequence, 0);
  }

  const attempt = {
    ...naming,
    name: "  June  ",
    sequence: 4,
    feedback: "taken",
  };

  assert.deepEqual(join(attempt), {
    ...naming,
    name: "June",
    sequence: 5,
    entry: Entry.cases.Join.make({ code, name: "June", index: 5 }),
  });
  assert.deepEqual(host(attempt), {
    ...naming,
    code: "",
    sequence: 5,
    entry: Entry.cases.Host.make({ index: 5 }),
  });
});

it("requires complete room state, seat, command and UI event payloads", () => {
  const player = joinedPlayer();
  assert.ok(Schema.is(Model)(player));
  assert.ok(!Schema.is(Model)({ ...player, pending: [{ word: "EAR" }] }));
  assert.ok(!Schema.is(Model)({ ...player, pending: [{ id: "guess" }] }));
  assert.ok(!Schema.is(Props)({ code, restore: true, tab: "phone" }));
  const request = Entry.cases.Join.make({ name: "June", code, index: 1 });
  assert.ok(!Schema.is(Entry)(Struct.omit(request, ["index"])));
  assert.ok(
    !Schema.is(Entry)(
      Struct.omit(Entry.cases.Host.make({ index: 1 }), ["index"])
    )
  );
  assert.ok(!Schema.is(Seat)({ code }));
  assert.ok(!Schema.is(Seat)({ credential: "seat" }));

  const tap = Msg.Tap({ id: 4, face: "T" });
  const sent = Sent.Sent({ id: "guess", ok: true });

  assert.ok(
    Schema.is(Msg)(Msg.SetTheme({ theme: "01", themes: ["classic", "01"] }))
  );

  const invalid = [
    Struct.omit(Msg.Code({ value: code }), ["value"]),
    Struct.omit(Msg.Name({ value: "June" }), ["value"]),
    Struct.omit(Msg.Typed({ value: "EAT" }), ["value"]),
    Struct.omit(Msg.Tick({ time: 0 }), ["time"]),
    Struct.omit(Msg.Received({ signal: Signal.Connecting() }), ["signal"]),
    { ...Msg.SetTheme({ theme: "04" }), theme: "03" },
    { ...Msg.SetTheme({ theme: "37" }), theme: "36" },
    { ...Msg.SetTheme({ theme: "01" }), themes: [] },
    { ...Msg.SetTheme({ theme: "01" }), themes: ["01", "01"] },
    Struct.omit(tap, ["id"]),
    Struct.omit(tap, ["face"]),
    Struct.omit(sent, ["id"]),
    Struct.omit(sent, ["ok"]),
    { ...sent, reason: 42 },
  ];

  for (const payload of invalid) {
    assert.ok(!Schema.is(Msg)(payload));
  }

  assert.ok(!Schema.is(Sent)(Struct.omit(sent, ["id"])));
});

it("a send command must carry a complete game action", () => {
  const action = Command.cases.SubmitGuess.make({
    id: "phone.1",
    campaign: board.campaign,
    round: board.round,
    word: "EAR",
  });

  const accepts = Schema.is(Send.args);
  assert.ok(accepts({ action }));
  assert.ok(!accepts({}));
  assert.ok(!accepts({ action: Struct.omit(action, ["round"]) }));
});

it("aligns a skewed phone clock to the server and locks submission exactly at expiry", () => {
  const player = joinedPlayer();
  assert.equal(player.offset, 11_000);
  assert.equal(remaining(player, board), 78);
  assert.ok(!canSubmit(player, board, "EA"));
  assert.ok(canSubmit({ ...player, time: 81_999 }, board, "EAR"));
  assert.ok(!canSubmit({ ...player, time: 82_000 }, board, "EAR"));
  assert.ok(!canSubmit({ ...player, player: null }, board, "EAR"));
  assert.ok(!canSubmit({ ...player, online: false }, board, "EAR"));
  assert.ok(!canSubmit({ ...player, controlId: "leave" }, board, "EAR"));

  for (const phase of [
    "Lobby",
    "Countdown",
    "Results",
    "Final",
    "Expired",
  ] as const) {
    assert.ok(!canSubmit(player, Snapshot.make({ ...board, phase }), "EAR"));
  }
});

it("correlates duplicate and rejected words to their submissions without losing another pending guess", () => {
  const state = {
    ...joinedPlayer(),
    pending: [
      { id: "one", word: "TEA" },
      { id: "two", word: "RAT" },
    ],
  };

  const duplicate = receive(
    state,
    Signal.Answer({
      receipt: Receipt.make({
        id: "two",
        revision: 2,
        points: 0,
        outcome: "Already found",
        finder: "Pat",
      }),
    })
  );

  assert.equal(duplicate.feedback, "RAT · Found by Pat");
  assert.deepEqual(duplicate.pending, [{ id: "one", word: "TEA" }]);

  const denied = receive(
    duplicate,
    Signal.Answer({
      receipt: Receipt.make({
        id: "one",
        revision: 2,
        points: 0,
        outcome: "Outside puzzle",
        finder: null,
      }),
    })
  );

  assert.equal(denied.feedback, "TEA · Outside puzzle");
  assert.deepEqual(denied.pending, []);
});

it("keeps a mystery picker across unrelated updates and announces only new reveals", () => {
  const player = joinedPlayer();
  const picking = { ...player, draft: { ...player.draft, picker: 0 } };
  const hidden = { id: 1, face: "?", value: null, decoy: false };

  const updated = receive(
    picking,
    change(
      Snapshot.make({
        ...board,
        revision: 3,
        tiles: [...board.tiles, hidden],
        slots: [{ length: 3, word: "TEA", finder: "Pat", points: 3 }],
      })
    )
  );

  assert.equal(updated.draft.picker, 0);
  assert.equal(updated.announcement, "Pat found TEA for 3 points.");

  const revealed = receive(
    updated,
    change(
      Snapshot.make({
        ...board,
        revision: 4,
        tiles: [
          { id: 0, face: "E", value: 1, decoy: false },
          { ...hidden, face: "A", value: 1 },
        ],
      })
    )
  );

  assert.equal(revealed.draft.picker, null);
  assert.equal(revealed.announcement, "Revealed E, A");

  const removed = receive(
    picking,
    change(Snapshot.make({ ...board, revision: 5, tiles: [] }))
  );

  assert.equal(removed.draft.picker, null);
});
