import assert from "node:assert/strict";

import { it } from "@effect/vitest";
import { Code, Receipt, Snapshot } from "@starter/core/protocol";
import { Arbitrary, Schema } from "effect";
import { HtmlCommand } from "effect/ui/html";
import { Story } from "effect/ui/testing";

import { word } from "../src/player/draft.ts";
import { Game } from "../src/room/app.ts";
import { Msg } from "../src/room/model.ts";
import { Send, Sent, Signal } from "../src/room/session.ts";

const Step = Schema.TaggedUnion({
  Type: { value: Schema.Literals(["EA", "TEA", "EAT", "RAT"]) },
  Undo: {},
  Submit: {},
  Receipt: { newest: Schema.Boolean },
  Offline: {},
  Board: { stale: Schema.Boolean },
});

const frame = (revision: number) =>
  Signal.Board({
    code: Code.make("ABCD"),
    player: "June",
    time: 0,
    board: Snapshot.make({
      version: 1,
      campaign: "day",
      round: "day.1",
      level: 1,
      phase: "Playing",
      revision,
      now: 0,
      start: 0,
      end: 90_000,
      target: 20,
      score: 0,
      total: 0,
      decoys: 0,
      players: [{ name: "June", points: 0, finds: 0, online: true }],
      tiles: [..."STREAM"].map((face, id) => ({
        face,
        id,
        value: 1,
        decoy: false,
      })),
      slots: [],
    }),
  });

it.prop(
  "phone input and outstanding guesses follow edits, receipts and reconnects",
  {
    steps: Arbitrary.array(Arbitrary.schema(Step), {
      minLength: 1,
      maxLength: 20,
    }),
  },
  ({ steps }) => {
    const phone = Story.start(Game, {
      origin: "https://game.test",
      code: "ABCD",
      restore: true,
      tab: "phone",
    });

    const pending = new Map<string, string>();
    let input = "";
    let online = true;
    let revision = 1;
    let sequence = 0;
    let feedback = "";
    phone.loaded("room", frame(revision));

    const submit = () => {
      phone.send(Msg.SubmitGuess());

      if (online && input.length >= 3) {
        sequence += 1;
        const id = `phone.${sequence}`;
        pending.set(id, input);
        input = "";
        phone
          .expectExact(Send, HtmlCommand.Focus)
          .resolve(Send, Sent.Sent({ id, ok: true }))
          .resolve(HtmlCommand.Focus, { found: true });
      }
    };

    const apply = (step: typeof Step.Type) => {
      Step.match(step, {
        Type: ({ value }) => {
          input = value;
          phone.send(Msg.Typed({ value }));
        },
        Undo: () => {
          input = input.slice(0, -1);
          phone.send(Msg.Undo());
        },
        Submit: submit,
        Receipt: ({ newest }) => {
          const id = [...pending.keys()].at(newest ? -1 : 0) ?? "phone.1";
          const submitted = pending.get(id);

          if (submitted) {
            pending.delete(id);
            feedback = `${submitted}  +3 pts`;
          }

          phone.loaded(
            "room",
            Signal.Answer({
              receipt: Receipt.make({
                id,
                version: 1,
                revision,
                outcome: "Scored",
                finder: "June",
                points: 3,
              }),
            })
          );
        },
        Offline: () => {
          pending.clear();
          online = false;
          feedback = "Reconnecting…";
          phone.loaded("room", Signal.Retry({ attempt: 1 }));
        },
        Board: ({ stale }) => {
          if (!stale) {
            if (!online) {
              feedback = "";
            }

            online = true;
            revision += 1;
          }

          phone.loaded("room", frame(stale ? revision - 1 : revision));
        },
      });
      assert.equal(word(phone.model.draft), input);
      assert.equal(phone.model.feedback, feedback);
      assert.equal(phone.model.online, online);
      assert.equal(phone.model.board?.revision, revision);
      assert.deepEqual(
        phone.model.pending,
        [...pending].map(([id, value]) => ({ id, word: value }))
      );
      assert.equal(phone.pending.length, 0);
    };

    // Start with two in flight so short sequences can deliver receipts out of order.
    for (const value of ["EAT", "RAT"] as const) {
      apply(Step.cases.Type.make({ value }));
      apply(Step.cases.Submit.make({}));
    }

    for (const step of steps) {
      apply(step);
    }
  },
  { arbitrary: { seed: "phone-commands", runs: 32 } }
);
