import assert from "node:assert/strict";

import { it } from "@effect/vitest";
import * as Game from "@word-rally/core/game";
import { Admission, Command, Nickname } from "@word-rally/core/protocol";
import { make } from "@word-rally/core/puzzle";
import { missingPaths } from "@word-rally/test-support/schema-coverage";
import { DateTime, Effect, Option, Redacted, Schema, SchemaAST } from "effect";
import * as Arbitrary from "effect/Arbitrary";
import { TestSchema } from "effect/testing";

import { Target } from "#deployment/target";
import { Local } from "#local/session";
import { Identity } from "#rivet/clusters";
import { Room, attach, empty, reserve } from "#rooms/seats";

const options = { seed: "infra-codecs", runs: 32 };
const [PermanentStage, PreviewStage] = Target.fields.stage.members;

const preview = Arbitrary.map(
  Arbitrary.schema(
    Schema.Int.check(Schema.isBetween({ minimum: 0, maximum: 99_999 }))
  ),
  (n) => PreviewStage.make(`preview-build-${n}`)
);

const nickname = Arbitrary.schema(
  Schema.Literals(["June", "Zoë", "李", "77", "A_B-2"])
).pipe(Arbitrary.map((name) => Nickname.make(name)));

const checkGenerated = Effect.fnUntraced(function* checkGenerated<A, I>(
  schema: Schema.Codec<A, I>
) {
  const checks = new TestSchema.Asserts(schema);
  checks.arbitrary().verifyGeneration(options);
  yield* checks.verifyRoundTripEffect(options);
});

const verify = Effect.fnUntraced(function* verifyCorpus<
  A,
  I extends Schema.Json,
>(schema: Schema.Codec<A, I>, generator: Arbitrary.Arbitrary<A>) {
  const values = yield* Arbitrary.sampleEffect(generator, {
    seed: options.seed,
    count: options.runs,
  });

  const encoded: I[] = [];
  const decoding = new TestSchema.Asserts(schema).decoding();

  for (const value of values) {
    const saved = yield* Schema.encodeEffect(schema)(value);
    yield* decoding.succeedEffect(saved, value);
    encoded.push(saved);
  }

  assert.deepEqual(missingPaths(SchemaAST.toEncoded(schema.ast), encoded), []);
});

it.effect(
  "Rivet identities generate valid values and round trip every field",
  () =>
    Effect.gen(function* identities() {
      yield* checkGenerated(Identity);
      yield* verify(
        Identity,
        Arbitrary.schema(Identity).pipe(
          Arbitrary.map((identity) => Identity.make({ ...identity }))
        )
      );
    })
);

it.effect("deployment targets preserve permanent and preview stages", () =>
  Effect.gen(function* targets() {
    yield* checkGenerated(Target);
    yield* verify(PreviewStage, preview);
    yield* verify(
      Target,
      Arbitrary.all({
        stage: preview,
        permanent: Arbitrary.schema(PermanentStage),
        usePreview: Arbitrary.schema(Schema.Boolean),
        fields: Arbitrary.schema(
          Schema.Struct({
            hostname: Target.fields.hostname,
            worker: Target.fields.worker,
            cluster: Target.fields.cluster,
          })
        ),
      }).pipe(
        Arbitrary.map(({ stage, permanent, usePreview, fields }) =>
          Target.make({ ...fields, stage: usePreview ? stage : permanent })
        )
      )
    );
  })
);

it.effect("all admission requests round trip", () =>
  Effect.gen(function* admission() {
    yield* checkGenerated(Admission);
    yield* verify(
      Admission,
      Arbitrary.all({
        kind: Arbitrary.schema(Schema.Literals(["Create", "Join", "Resume"])),
        name: nickname,
        credential: Arbitrary.schema(Admission.cases.Resume.fields.credential),
      }).pipe(
        Arbitrary.map(
          ({ kind, name, credential }) =>
            ({
              Create: Admission.cases.Create.make({}),
              Join: Admission.cases.Join.make({ name }),
              Resume: Admission.cases.Resume.make({ credential }),
            })[kind]
        )
      )
    );
  })
);

const LocalInput = Schema.toEncoded(Local);

it.effect("local wire inputs generate valid endpoint and token pairs", () =>
  checkGenerated(LocalInput)
);

it.prop(
  "local sessions decode the token but never serialize it",
  { input: Arbitrary.schema(LocalInput) },
  ({ input }) => {
    const session = Schema.decodeSync(Local)(input);
    assert.equal(session.endpoint, input.endpoint);
    assert.equal(Redacted.value(session.token), input.token);
    assert.ok(Option.isNone(Schema.encodeOption(Local)(session)));
    assert.deepEqual(missingPaths(LocalInput.ast, [input]), []);
  },
  { arbitrary: { seed: "infra-local", runs: 32 } }
);

const at = DateTime.makeUnsafe(0);
const open = DateTime.makeUnsafe(3000);
const fields = { campaign: "day", id: "host" };

const deck = [
  make(2, "ORANGES", "", [0], "AGE EAR GAS RAN SON ORANGES", "ERA"),
  make(
    3,
    "TPALXEN",
    "X",
    [2],
    "ANT NET PEN TEN LEAP PANE PLANE PLANT PLATE PLANET",
    "TAP"
  ),
];

it.effect("saved rooms preserve seats, tickets and each campaign phase", () =>
  Effect.gen(function* savedRooms() {
    const pending = reserve(
      empty(fields.campaign, at),
      Admission.cases.Create.make({}),
      "host",
      "ticket",
      at
    ).room;

    const host = attach(pending, "ticket", "display", at);
    assert.ok(host);

    const joined = reserve(
      host,
      Admission.cases.Join.make({ name: "June" }),
      "player",
      "join",
      at
    ).room;

    const lobby = attach(joined, "join", "phone", at);
    assert.ok(lobby);

    const countdown = (yield* Game.decide(
      lobby.game,
      null,
      Command.cases.StartCampaign.make(fields),
      at,
      deck
    )).state;

    const guess = (game: Game.State, word: string) =>
      Game.decide(
        game,
        "June",
        Command.cases.SubmitGuess.make({ ...fields, round: "day.2", word }),
        open
      );

    const playing = (yield* guess(countdown, "ORANGES")).state;
    const cleared = (yield* guess(playing, "SON")).state;
    const results = yield* Game.advance(cleared, DateTime.makeUnsafe(93_000));
    const final = yield* Game.advance(playing, DateTime.makeUnsafe(93_000));
    const expired = yield* Game.expire(host.game);

    const rooms = [
      pending,
      joined,
      lobby,
      ...[countdown, playing, results, final].map((game) => ({
        ...lobby,
        game,
      })),
      { ...host, game: expired },
    ];

    const encoded = [];
    const decoding = new TestSchema.Asserts(Room).decoding();

    for (const room of rooms) {
      const game =
        "puzzle" in room.game ? { ...room.game, revealed: false } : room.game;

      const themed = Room.make({
        ...room,
        game: {
          ...game,
          theme: "01",
          themes: ["01", "02"],
          themeQueue: ["02"],
        },
      });

      const saved = yield* Schema.encodeEffect(Room)(themed);
      yield* decoding.succeedEffect(saved, themed);
      encoded.push(saved);
    }

    // Countdown forbids discoveries and Expired requires an empty roster.
    assert.deepEqual(missingPaths(SchemaAST.toEncoded(Room.ast), encoded), [
      ".game member 1.finds[]",
      ".game member 5.players[]",
    ]);
  })
);
