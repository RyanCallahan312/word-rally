import assert from "node:assert/strict";

import { it } from "@effect/vitest";
import { advance, decide, lobby, receipt, snapshot } from "@starter/core/game";
import {
  Admission,
  Admit,
  Code,
  Command,
  Connection,
  admitJson,
  commandJson,
  messageJson,
} from "@starter/core/protocol";
import type {
  AdmissionData,
  AdmissionResponse,
  MessageData,
} from "@starter/core/protocol";
import { make } from "@starter/core/puzzle";
import { DateTime, Effect, Layer, Schema } from "effect";
import { HttpBody, HttpClient, HttpClientResponse } from "effect/http";
import { Socket } from "effect/socket";
import { TestClock } from "effect/testing";
import { Query } from "effect/ui";
import { HtmlLocator, HtmlPlay } from "effect/ui/html/testing";
import { Locator, TestHost } from "effect/ui/testing";
import { expect } from "vitest";

import { Game } from "../src/room/app.ts";
import { loadSeat, services } from "../src/room/session.ts";

const origin = "https://game.test";
const code = Code.make("ABCD");
const player = "June";
const guess = HtmlLocator.label("Your guess");
const send = HtmlLocator.role("button", { name: "Send" });

const grant = (ticket: string) =>
  Connection.make({
    code,
    player,
    credential: "seat",
    ticket,
    protocols: ["game"],
    url: "/api/rooms/ABCD/socket",
  });

const now = DateTime.fromEpochSeconds(3);

const playing = () =>
  advance(
    decide(
      lobby("day", [{ name: player, online: true, finds: 0, points: 0 }]),
      null,
      Command.cases.StartCampaign.make({
        version: 1,
        id: "start",
        campaign: "day",
      }),
      DateTime.fromEpochSeconds(0),
      [make(2, "ORANGES", "", [0], "AGE EAR GAS RAN SON ORANGES")]
    ).state,
    now
  );

class Peer extends EventTarget implements Socket.WebSocketLike {
  readonly readyState = 1;
  readonly writes: string[] = [];
  readonly releases: number[] = [];

  send(data: string | Uint8Array) {
    this.writes.push(
      Schema.is(Schema.String)(data) ? data : new TextDecoder().decode(data)
    );
  }

  close(status = 1000) {
    this.releases.push(status);
  }

  disconnect(status: number) {
    this.dispatchEvent(Object.assign(new Event("close"), { code: status }));
  }

  receive(message: MessageData) {
    this.dispatchEvent(
      new MessageEvent("message", {
        data: Schema.encodeSync(messageJson)(message),
      })
    );
  }
}

// The mounted game uses its real session. Only the browser and network are in memory.
const room = (...responses: readonly (typeof AdmissionResponse.Type)[]) => {
  const saved = new Map<string, string>();

  const storage: Storage = {
    get length() {
      return saved.size;
    },
    key: (index) => [...saved.keys()][index] ?? null,
    clear: () => saved.clear(),
    getItem: (key) => saved.get(key) ?? null,
    setItem: (key, value) => {
      saved.set(key, value);
    },
    removeItem: (key) => {
      saved.delete(key);
    },
  };

  const admissions: AdmissionData[] = [];
  const sockets: Peer[] = [];

  const http = HttpClient.make((request, url) =>
    Effect.gen(function* admit() {
      assert.equal(request.method, "POST");
      assert.equal(url.href, `${origin}/api/rooms/ABCD/admissions`);
      assert.ok(request.body instanceof HttpBody.Uint8Array);
      const body = new TextDecoder().decode(request.body.body);
      const reply = responses[admissions.length];
      assert.ok(reply, "Unexpected admission request");
      admissions.push(
        yield* Schema.decodeEffect(Schema.fromJsonString(Admission))(body).pipe(
          Effect.orDie
        )
      );

      return HttpClientResponse.fromWeb(request, Response.json(reply));
    })
  );

  const runtime = Layer.mergeAll(
    services(origin, storage),
    Query.layer(),
    Layer.succeed(HttpClient.HttpClient, http),
    Layer.succeed(Socket.WebSocketConstructor, (url, protocols) => {
      assert.equal(url, "wss://game.test/api/rooms/ABCD/socket");
      assert.deepEqual(protocols, ["game"]);
      const socket = new Peer();
      sockets.push(socket);

      return socket;
    })
  ).pipe(Layer.provideMerge(TestHost.layer()));

  return { admissions, sockets, storage, runtime };
};

const join = Effect.gen(function* join() {
  const phone = yield* HtmlPlay.make(Game, {
    origin,
    code,
    restore: false,
    tab: "phone",
  });

  yield* phone.type(HtmlLocator.label("Nickname"), "  June  ");
  yield* phone.click("Join game");

  return phone;
});

it.effect(
  "sends a guess over the room socket and renders the discovery and reveal",
  () => {
    const test = room(grant("first"));

    return Effect.gen(function* score() {
      const game = playing();
      const phone = yield* join;
      const [peer] = test.sockets;
      assert.ok(peer);
      assert.deepEqual(test.admissions, [
        Admission.cases.Join.make({ name: player }),
      ]);

      const stored = yield* Schema.decodeUnknownEffect(
        Schema.fromJsonString(Schema.Json)
      )(test.storage.getItem("word-rally.room.v1"));

      assert.deepEqual(stored, { code, credential: "seat" });
      peer.receive(snapshot(game, 2, now));
      yield* phone.expect(HtmlLocator.label("Mystery letter")).toExist();
      yield* phone.type(guess, "son");
      yield* phone.click(send);
      yield* phone.expect(guess).toHaveValue("");
      const [hello, submission] = peer.writes;

      const action = yield* Schema.decodeUnknownEffect(commandJson)(
        submission,
        { onExcessProperty: "error" }
      );

      expect([
        yield* Schema.decodeUnknownEffect(admitJson)(hello, {
          onExcessProperty: "error",
        }),
        action,
      ]).toMatchInlineSnapshot(`
        [
          {
            "_tag": "Admit",
            "ticket": "first",
            "version": 1,
          },
          {
            "_tag": "SubmitGuess",
            "campaign": "day",
            "id": "phone.2",
            "round": "day.2",
            "version": 1,
            "word": "SON",
          },
        ]
      `);

      const result = decide(game, player, action, now);
      peer.receive(snapshot(result.state, 3, now));
      yield* phone
        .expect(Locator.attr("aria-live", "polite"))
        .toHaveText("June found SON for 3 points. Revealed O");
      yield* phone.expect(Locator.text("June · 3 pts")).toExist();
      yield* phone.expect(HtmlLocator.label("Mystery letter")).toBeAbsent();
      yield* phone.type(guess, "ear");
      // A repeated revision cannot replace the scored board.
      peer.receive(snapshot(game, 3, now));
      yield* phone.expect(Locator.text("June · 3 pts")).toExist();
      peer.receive(receipt(action.id, 3, result));
      yield* phone.expect(HtmlLocator.role("status")).toHaveText("SON +3 pts");
      yield* phone.expect(guess).toHaveValue("EAR");
      yield* phone.expect(Locator.text("June · 3 pts")).toExist();
      assert.deepEqual(phone.root.model()?.pending, []);
    }).pipe(Effect.provide(test.runtime));
  }
);

it.effect(
  "blocks form submission at the server deadline before the final board arrives",
  () => {
    const test = room(grant("first"));

    return Effect.gen(function* deadline() {
      const game = playing();
      const phone = yield* join;
      const [peer] = test.sockets;
      assert.ok(peer);
      const late = DateTime.fromEpochSeconds(92);
      const current = advance(game, late);
      peer.receive(snapshot(current, 4, late));
      yield* phone.type(guess, "ear");
      yield* TestClock.adjust("800 millis");
      yield* phone.expect(Locator.tag("strong")).toHaveText("Hurry! 0:01");
      yield* phone.expect(send).toBeDisabled(false);
      yield* TestClock.adjust("200 millis");
      yield* phone.expect(send).toBeDisabled();
      yield* phone.submit(Locator.tag("form"));
      assert.equal(peer.writes.length, 1);
      assert.deepEqual(phone.root.model()?.pending, []);
      const end = DateTime.fromEpochSeconds(93);
      peer.receive(snapshot(advance(current, end), 5, end));
      yield* phone.expect(Locator.tag("h2")).toHaveText("Run ended · Level 2");
      yield* phone.expect(guess).toBeAbsent();
      assert.deepEqual(phone.root.model()?.draft.picked, []);
    }).pipe(Effect.provide(test.runtime));
  }
);

it.effect("reload keeps the seat and a confirmed leave clears it", () =>
  Effect.gen(function* reload() {
    const game = playing();
    const test = room(grant("first"), grant("second"));
    yield* join.pipe(Effect.provide(test.runtime), Effect.scoped);
    const [first] = test.sockets;
    assert.ok(first);
    assert.deepEqual(first.releases, [1000]);
    assert.deepEqual(loadSeat(test.storage), { code, credential: "seat" });

    yield* Effect.gen(function* leave() {
      const phone = yield* HtmlPlay.make(Game, {
        origin,
        code,
        restore: true,
        tab: "restored",
      });

      const [, second] = test.sockets;
      assert.ok(second);
      assert.deepEqual(
        test.admissions[1],
        Admission.cases.Resume.make({ credential: "seat" })
      );
      second.receive(snapshot(game, 2, now));
      yield* phone.click("Leave");

      const action = yield* Schema.decodeUnknownEffect(commandJson)(
        second.writes[1]
      );

      assert.ok(Command.guards.Leave(action));
      assert.deepEqual(loadSeat(test.storage), { code, credential: "seat" });
      second.receive(receipt(action.id, 3, decide(game, player, action, now)));
      yield* phone.expect(HtmlLocator.label("Room code")).toExist();
      assert.equal(test.storage.length, 0);
      assert.deepEqual(second.releases, [1000]);
    }).pipe(Effect.provide(test.runtime));
  })
);

it.effect.each(["Unauthorized", "Expired", "Unknown room"] as const)(
  "retries a temporary resume failure but forgets the saved seat on %s",
  (reason) => {
    const test = room("Try again", reason);
    const seat = { code, credential: "saved" };
    test.storage.setItem("word-rally.room.v1", JSON.stringify(seat));

    return Effect.gen(function* restore() {
      const phone = yield* HtmlPlay.make(Game, {
        origin,
        code: "",
        restore: true,
        tab: "restored",
      });

      yield* phone.expect(Locator.tag("h2")).toHaveText("Reconnecting…");
      assert.deepEqual(loadSeat(test.storage), seat);
      yield* TestClock.adjust("500 millis");
      yield* phone.expect(HtmlLocator.role("alert")).toHaveText(reason);
      yield* phone.expect(HtmlLocator.label("Room code")).toExist();
      assert.equal(test.storage.length, 0);
      yield* TestClock.adjust("10 seconds");
      yield* TestHost.settle;
      const resume = Admission.cases.Resume.make({ credential: "saved" });
      assert.deepEqual(test.admissions, [resume, resume]);
      assert.equal(test.sockets.length, 0);
    }).pipe(Effect.provide(test.runtime));
  }
);

it.effect(
  "resumes with a fresh ticket, keeps a new draft and releases a displaced seat",
  () => {
    const test = room(grant("first"), grant("second"));

    return Effect.gen(function* resume() {
      const game = playing();
      const phone = yield* join;
      const [first] = test.sockets;
      assert.ok(first);
      first.receive(snapshot(game, 2, now));
      yield* phone.type(guess, "ear");
      yield* phone.click(send);
      yield* phone.type(guess, "gas");
      assert.deepEqual(phone.root.model()?.pending, [
        { id: "phone.2", word: "EAR" },
      ]);
      first.disconnect(1006);
      yield* phone
        .expect(HtmlLocator.role("status"))
        .toHaveText("Reconnecting…");
      yield* phone.expect(send).toBeDisabled();
      assert.deepEqual(phone.root.model()?.pending, []);
      assert.deepEqual(first.releases, [1000]);

      yield* TestClock.adjust("499 millis");
      yield* TestHost.settle;
      assert.equal(test.admissions.length, 1);
      yield* TestClock.adjust("1 millis");
      yield* TestHost.settle;
      assert.deepEqual(
        test.admissions[1],
        Admission.cases.Resume.make({ credential: "seat" })
      );
      const [, second] = test.sockets;
      assert.ok(second);
      assert.deepEqual(
        yield* Schema.decodeUnknownEffect(admitJson)(second.writes[0]),
        Admit.make({ version: 1, ticket: "second" })
      );
      second.receive(snapshot(game, 2, now));
      yield* phone.expect(guess).toHaveValue("GAS");
      yield* phone.expect(send).toBeDisabled(false);
      yield* phone.click(send);
      assert.equal(first.writes.length, 2);
      assert.equal(second.writes.length, 2);

      second.disconnect(4001);
      yield* phone
        .expect(HtmlLocator.role("alert"))
        .toHaveText("Seat opened elsewhere");
      assert.equal(loadSeat(test.storage), undefined);
      assert.deepEqual(second.releases, [1000]);
      yield* TestClock.adjust("10 seconds");
      yield* TestHost.settle;
      assert.equal(test.admissions.length, 2);
    }).pipe(Effect.provide(test.runtime));
  }
);
