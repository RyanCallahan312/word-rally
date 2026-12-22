import assert from "node:assert/strict";

import { it } from "@effect/vitest";
import { missingPaths } from "@word-rally/test-support/schema-coverage";
import { Option, Schema, SchemaAST, Struct } from "effect";
import { TestSchema } from "effect/testing";

import {
  Admission,
  AdmissionResponse,
  Admit,
  Code,
  Command,
  Connection,
  Grant,
  Letter,
  Nickname,
  Outcome,
  Phase,
  Receipt,
  Snapshot,
  Theme,
  ThemePool,
  admitJson,
  commandJson,
  messageJson,
} from "../src/protocol/wire.ts";

const id = "a".repeat(80);
const fields = { version: 1 as const, id, campaign: id };
const round = `${id}.5`;

const guess = Command.cases.SubmitGuess.make({
  ...fields,
  round,
  word: "x".repeat(24),
});

const ticket = Admit.make({ version: 1, ticket: id });
const json = Schema.encodeSync(Schema.fromJsonString(Schema.Json));

const required = (
  schema: Schema.Decoder<unknown>,
  frame: Schema.JsonObject,
  wire = true
) => {
  const decode = Schema.decodeUnknownOption(schema);
  const read = (input: Schema.JsonObject) => decode(wire ? json(input) : input);
  assert.deepEqual(read(frame), Option.some(frame));

  for (const key of Object.keys(frame)) {
    assert.ok(
      Option.isNone(read(Struct.omit(frame, [key]))),
      `missing ${key} in ${json(frame)}`
    );
  }

  if (wire) {
    assert.ok(
      Option.isNone(
        read(Object.fromEntries([...Object.entries(frame), ["version", 2]]))
      )
    );
    assert.ok(Option.isNone(decode('{"_tag":"Unknown","version":1}')));
    assert.ok(Option.isNone(decode("{")));
  }
};

it("admits Unicode names while reserving the health route and limiting rack letters to ASCII", () => {
  assert.equal(Code.identifier, "Code");

  for (const name of ["A", "9", "芽", "É_一 1-ß", "𝔄".repeat(16)]) {
    assert.ok(Schema.is(Nickname)(name), name);
  }

  for (const name of ["", "-x", " x", "_x", "a!", "a\nb", "𝔄".repeat(17)]) {
    assert.ok(!Schema.is(Nickname)(name), name);
  }

  for (const code of ["PINA", "PONG", "AZAZ"]) {
    assert.ok(Schema.is(Code)(code), code);
  }

  for (const code of ["PING", "AZA", "AZAZA", "aAAA", "A1AA", "AAA!"]) {
    assert.ok(!Schema.is(Code)(code), code);
  }

  for (const letter of ["A", "Z"]) {
    assert.ok(Schema.is(Letter)(letter));
  }

  for (const letter of ["", "a", "AA", "0", "É", "?"]) {
    assert.ok(!Schema.is(Letter)(letter), letter);
  }
});

it("keeps admission credentials, connection details and single-use tickets distinct", () => {
  const join = Admission.cases.Join.make({ name: "Kai" });
  const resume = Admission.cases.Resume.make({ credential: id });

  const requests = [Admission.cases.Create.make({}), join, resume];

  for (const request of requests) {
    required(Admission, request, false);
  }

  assert.deepEqual(
    missingPaths(SchemaAST.toEncoded(Admission.ast), requests),
    []
  );

  assert.ok(!Schema.is(Admission)({ ...join, name: "" }));

  const grant = {
    code: "PLAY",
    player: "Kai",
    credential: id,
    ticket: id,
  };

  const connection = {
    ...grant,
    url: "wss://example.test",
    protocols: ["room"],
  };

  const grants = [grant, { ...grant, player: null }];
  const connections = [connection, { ...connection, player: null }];

  for (const value of grants) {
    required(Grant, value, false);
  }

  for (const value of connections) {
    required(Connection, value, false);
    required(AdmissionResponse, value, false);
  }

  assert.deepEqual(missingPaths(SchemaAST.toEncoded(Grant.ast), grants), []);
  assert.deepEqual(
    missingPaths(SchemaAST.toEncoded(Connection.ast), connections),
    []
  );
  required(admitJson, ticket);
  assert.deepEqual(
    Schema.decodeSync(admitJson)(
      `{"_tag":"Admit","version":1,"ticket":"${id}"}`
    ),
    ticket
  );

  for (const credential of ["", `${id}a`]) {
    assert.ok(!Schema.is(Admission)({ ...resume, credential }));
    assert.ok(!Schema.is(AdmissionResponse)({ ...connection, credential }));
    assert.ok(
      !Schema.is(AdmissionResponse)({ ...connection, ticket: credential })
    );
    assert.ok(
      Option.isNone(
        Schema.decodeOption(admitJson)(json({ ...ticket, ticket: credential }))
      )
    );
  }

  assert.ok(!Schema.is(AdmissionResponse)({ ...connection, url: "" }));
  assert.ok(!Schema.is(AdmissionResponse)({ ...connection, protocols: [1] }));
  assert.ok(!Schema.is(AdmissionResponse)("Something changed"));

  const failures = [
    "Unknown room",
    "Room full",
    "Name taken",
    "Already playing",
    "Expired",
    "Try again",
    "Invalid input",
    "Unauthorized",
    "Room exists",
    "Too many attempts",
  ];

  for (const failure of failures) {
    assert.ok(Schema.is(AdmissionResponse)(failure), failure);
  }

  assert.deepEqual(
    missingPaths(SchemaAST.toEncoded(AdmissionResponse.ast), [
      ...connections,
      ...failures,
    ]),
    []
  );
});

it("accepts only complete v1 commands within each identifier and guess budget", () => {
  const commands = [
    Command.cases.StartCampaign.make(fields),
    Command.cases.SetTheme.make({ ...fields, theme: "01" }),
    Command.cases.NextLevel.make({ ...fields, round }),
    Command.cases.PlayAgain.make(fields),
    Command.cases.Leave.make(fields),
    guess,
  ];

  for (const frame of commands) {
    required(commandJson, frame);
  }

  const pooled = Command.cases.SetTheme.make({
    ...fields,
    theme: "01",
    themes: ["classic", "01"],
  });

  const encode = Schema.encodeSync(Command);
  const corpus = [...commands, pooled].map((frame) => encode(frame));

  assert.deepEqual(missingPaths(SchemaAST.toEncoded(Command.ast), corpus), []);

  const read = Schema.decodeOption(commandJson);

  for (const invalid of [
    { id: "" },
    { id: `${id}a` },
    { campaign: "" },
    { campaign: `${id}a` },
    { round: "" },
    { round: `${round}a` },
    { word: "x".repeat(25) },
    { word: 7 },
  ]) {
    assert.ok(Option.isNone(read(json({ ...guess, ...invalid }))));
  }

  assert.ok(Option.isNone(read(json(ticket))));
  assert.ok(Option.isNone(Schema.decodeOption(admitJson)(json(guess))));
});

it("accepts only the curated themes and preserves their original identifiers", () => {
  const read = Schema.decodeOption(commandJson);
  assert.deepEqual(Theme.literals, [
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

  for (const theme of Theme.literals) {
    const command = Command.cases.SetTheme.make({ ...fields, theme });
    assert.deepEqual(read(json(command)), Option.some(command));
  }

  const choice = Command.cases.SetTheme.make({ ...fields, theme: "classic" });

  for (const theme of [
    "00",
    "1",
    "03",
    "21",
    "59",
    "66",
    "80",
    "81",
    "Classic",
    "",
    null,
    13,
  ]) {
    assert.ok(Option.isNone(read(json({ ...choice, theme }))));
  }
});

it("accepts only unique nonempty command theme pools", () => {
  const read = Schema.decodeOption(commandJson);
  const choice = Command.cases.SetTheme.make({ ...fields, theme: "40" });

  for (const themes of [["40"], ["01", "40"], Theme.literals]) {
    assert.ok(Schema.is(ThemePool)(themes));
    const command = { ...choice, themes };
    assert.deepEqual(read(json(command)), Option.some(command));
  }

  for (const themes of [[], ["40", "40"], ["40", "80"]]) {
    assert.ok(!Schema.is(ThemePool)(themes));
    assert.ok(Option.isNone(read(json({ ...choice, themes }))));
  }
});

it.effect("rejects a pool that omits the selected theme", () => {
  const choice = Command.cases.SetTheme.make({ ...fields, theme: "40" });

  return new TestSchema.Asserts(commandJson)
    .decoding()
    .failEffect(
      json({ ...choice, themes: ["classic", "01"] }),
      "Selected themes must include the active theme"
    );
});

it("preserves every required field of results and snapshots across the JSON boundary", () => {
  const receipt = Receipt.make({
    version: 1,
    revision: 1,
    id,
    outcome: "Scored",
    points: 3,
    finder: "Kai",
  });

  required(messageJson, receipt);

  const accepted = Receipt.make({
    ...receipt,
    outcome: "OK",
    points: 0,
    finder: null,
  });

  const encodeReceipt = Schema.encodeSync(Receipt);
  assert.deepEqual(
    missingPaths(SchemaAST.toEncoded(Receipt.ast), [
      encodeReceipt(receipt),
      encodeReceipt(accepted),
    ]),
    []
  );

  for (const outcome of [
    "OK",
    "Scored",
    "Already found",
    "Outside puzzle",
    "Round closed",
    "Wrong role",
    "Wait for players",
    "Left",
    "Conflict",
    "Slow down",
  ]) {
    assert.ok(Schema.is(Outcome)(outcome), outcome);
  }

  const player = { name: "Kai", online: true, points: 3, finds: 1 };
  const tile = { id: 0, face: "?", value: null, decoy: false };
  const slot = { length: 3, word: "TEN", finder: "Kai", points: 3 };

  const snapshot = Snapshot.make({
    version: 1,
    revision: 1,
    campaign: id,
    round,
    phase: "Playing",
    level: 5,
    now: 3100,
    start: 3000,
    end: 63_000,
    decoys: 2,
    target: 35,
    score: 3,
    total: 3,
    players: [player],
    tiles: [tile],
    slots: [slot],
  });

  required(messageJson, snapshot);

  const pooled = Snapshot.make({
    ...snapshot,
    theme: "40",
    themes: ["classic", "40"],
    tiles: [{ ...tile, face: "T", value: 1 }],
    slots: [{ ...slot, word: null, finder: null, points: 0 }],
  });

  const encodeSnapshot = Schema.encodeSync(Snapshot);
  assert.deepEqual(
    missingPaths(SchemaAST.toEncoded(Snapshot.ast), [
      encodeSnapshot(snapshot),
      encodeSnapshot(pooled),
    ]),
    []
  );

  for (const phase of [
    "Lobby",
    "Countdown",
    "Playing",
    "Results",
    "Final",
    "Expired",
  ]) {
    assert.ok(Schema.is(Phase)(phase), phase);
  }

  const read = Schema.decodeOption(messageJson);
  const themed = { ...snapshot, theme: "40" };
  assert.deepEqual(read(json(themed)), Option.some(themed));
  const pool = { ...themed, themes: ["classic", "40"] };
  assert.deepEqual(read(json(pool)), Option.some(pool));

  for (const frame of [
    { ...receipt, revision: 1.2 },
    { ...receipt, outcome: "Unknown" },
    { ...snapshot, phase: "Unknown" },
    { ...snapshot, theme: "03" },
    { ...snapshot, theme: "81" },
    { ...themed, themes: [] },
    { ...themed, themes: ["40", "40"] },
    { ...themed, themes: ["01"] },
    { ...snapshot, themes: ["01", "40"] },
    { ...snapshot, players: [{ ...player, online: 1 }] },
    { ...snapshot, tiles: [{ ...tile, value: 0.1 }] },
    { ...snapshot, slots: [{ ...slot, finder: "" }] },
  ]) {
    assert.ok(Option.isNone(read(json(frame))));
  }
});
