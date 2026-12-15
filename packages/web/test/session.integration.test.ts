import assert from "node:assert/strict";

import { it } from "@effect/vitest";
import {
  advance,
  decide,
  expire,
  lobby,
  receipt,
  snapshot,
} from "@word-rally/core/game";
import {
  Admission,
  Admit,
  Code,
  Command,
  Connection,
  Receipt,
  admitJson,
  commandJson,
  messageJson,
} from "@word-rally/core/protocol";
import type {
  AdmissionData,
  AdmissionResponse,
  MessageData,
} from "@word-rally/core/protocol";
import { make } from "@word-rally/core/puzzle";
import {
  Clock,
  DateTime,
  Deferred,
  Effect,
  Exit,
  Fiber,
  Layer,
  Option,
  Predicate,
  Result,
  Schema,
  Stream,
} from "effect";
import { HttpClient, HttpClientRequest, HttpClientResponse } from "effect/http";
import { KeyValueStore } from "effect/persistence";
import { Socket } from "effect/socket";
import { TestClock } from "effect/testing";
import { Query } from "effect/ui";
import { HtmlLocator, HtmlPlay } from "effect/ui/html/testing";
import { Locator, TestHost } from "effect/ui/testing";
import { expect } from "vitest";

import {
  Entry,
  Seat,
  request as requestAdmission,
} from "../src/room/admission.ts";
import { Game } from "../src/room/app.ts";
import {
  Frames,
  Send,
  Sent,
  Signal,
  canResume,
  services,
} from "../src/room/session.ts";

const origin = "https://game.test";
const code = Code.make("ABCD");
const player = "June";
const guess = HtmlLocator.label("Your guess");
const send = HtmlLocator.role("button", { name: "Send" });

const savedSeat = (storage: Storage) =>
  Schema.decodeUnknownEffect(Schema.fromJsonString(Schema.Json))(
    storage.getItem("word-rally.room.v1")
  );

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

const playing = decide(
  lobby("day", [{ name: player, online: true, finds: 0, points: 0 }]),
  null,
  Command.cases.StartCampaign.make({
    version: 1,
    id: "start",
    campaign: "day",
  }),
  DateTime.fromEpochSeconds(0),
  [make(2, "ORANGES", "", [0], "AGE EAR GAS RAN SON ORANGES")]
).pipe(Effect.flatMap(({ state }) => advance(state, now)));

class Peer extends EventTarget implements Socket.WebSocketLike {
  readyState = 1;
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
  const firstSocket = new Peer();

  const http = HttpClient.make((request, url) =>
    Effect.gen(function* admit() {
      assert.equal(request.method, "POST");
      assert.ok(Predicate.isTagged(request.body, "Uint8Array"));
      const body = new TextDecoder().decode(request.body.body);
      const reply = responses[admissions.length];
      assert.ok(reply, "Unexpected admission request");

      const latest = yield* Schema.decodeEffect(
        Schema.fromJsonString(Admission)
      )(body).pipe(Effect.orDie);

      admissions.push(latest);
      assert.equal(
        url.href,
        Admission.guards.Create(latest)
          ? `${origin}/api/rooms`
          : `${origin}/api/rooms/ABCD/admissions`
      );

      const status = Schema.is(Connection)(reply) ? 200 : 409;

      return HttpClientResponse.fromWeb(
        request,
        Response.json(reply, { status })
      );
    })
  );

  let denyNextOpen = false;

  const failNextOpen = () => {
    denyNextOpen = true;
  };

  const platform = Layer.mergeAll(
    KeyValueStore.layerStorage(() => storage),
    Layer.succeed(HttpClient.HttpClient, http),
    Layer.succeed(Socket.WebSocketConstructor, (url, protocols) => {
      assert.equal(url, "wss://game.test/api/rooms/ABCD/socket");
      assert.deepEqual(protocols, ["game"]);

      if (denyNextOpen) {
        denyNextOpen = false;
        throw new DOMException("Network unavailable", "NetworkError");
      }

      const socket = sockets.length === 0 ? firstSocket : new Peer();
      sockets.push(socket);

      return socket;
    })
  );

  const runtime = Layer.merge(
    services(origin).pipe(Layer.provide(platform)),
    Query.layer()
  ).pipe(Layer.provideMerge(TestHost.layer()));

  return { admissions, sockets, storage, runtime, failNextOpen, firstSocket };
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
  "a failed join preserves the previous room’s seat until a new grant arrives",
  () => {
    const test = room("Unknown room", grant("fresh"));
    const previous = { code: "WXYZ", credential: "previous" };
    test.storage.setItem("word-rally.room.v1", JSON.stringify(previous));

    return Effect.gen(function* switchRooms() {
      assert.equal(yield* canResume(previous.code), true);
      assert.equal(yield* canResume(code), false);
      const phone = yield* join;
      yield* phone.expect(HtmlLocator.role("alert")).toHaveText("Unknown room");
      assert.equal(yield* canResume(previous.code), true);
      assert.deepEqual(yield* savedSeat(test.storage), previous);
      assert.equal(test.sockets.length, 0);

      yield* phone.click("Join game");
      const fresh = Admission.cases.Join.make({ name: player });
      assert.deepEqual(test.admissions, [fresh, fresh]);
      assert.equal(yield* canResume(previous.code), false);
      assert.equal(yield* canResume(code), true);
      assert.deepEqual(yield* savedSeat(test.storage), {
        code,
        credential: "seat",
      });
    }).pipe(Effect.provide(test.runtime));
  }
);

it.effect(
  "sends a guess over the room socket and renders the discovery and reveal",
  () => {
    const test = room(grant("first"));

    return Effect.gen(function* score() {
      const game = yield* playing;
      const phone = yield* join;
      const [peer] = test.sockets;
      assert.ok(peer);
      assert.deepEqual(test.admissions, [
        Admission.cases.Join.make({ name: player }),
      ]);

      assert.deepEqual(yield* savedSeat(test.storage), {
        code,
        credential: "seat",
      });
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

      const result = yield* decide(game, player, action, now);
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
      const game = yield* playing;
      const phone = yield* join;
      const [peer] = test.sockets;
      assert.ok(peer);
      const late = DateTime.fromEpochSeconds(92);
      const current = yield* advance(game, late);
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
      peer.receive(snapshot(yield* advance(current, end), 5, end));
      yield* phone.expect(Locator.tag("h2")).toHaveText("Run ended · Level 2");
      yield* phone.expect(guess).toBeAbsent();
      assert.deepEqual(phone.root.model()?.draft.picked, []);
    }).pipe(Effect.provide(test.runtime));
  }
);

it.effect("reload keeps the seat and a confirmed leave clears it", () =>
  Effect.gen(function* reload() {
    const game = yield* playing;
    const test = room(grant("first"), grant("second"));
    yield* join.pipe(Effect.provide(test.runtime), Effect.scoped);
    const [first] = test.sockets;
    assert.ok(first);
    assert.deepEqual(first.releases, [1000]);
    assert.deepEqual(yield* savedSeat(test.storage), {
      code,
      credential: "seat",
    });

    yield* Effect.gen(function* leave() {
      assert.equal(yield* canResume(""), true);
      assert.equal(yield* canResume("WXYZ"), false);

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
      assert.deepEqual(yield* savedSeat(test.storage), {
        code,
        credential: "seat",
      });
      second.receive(
        receipt(action.id, 3, yield* decide(game, player, action, now))
      );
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
      assert.deepEqual(yield* savedSeat(test.storage), seat);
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
      const game = yield* playing;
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
      assert.equal(test.storage.length, 0);
      assert.deepEqual(second.releases, [1000]);
      yield* TestClock.adjust("10 seconds");
      yield* TestHost.settle;
      assert.equal(test.admissions.length, 2);
    }).pipe(Effect.provide(test.runtime));
  }
);

it.effect(
  "caps retries at six seconds and resets the delay after a live board",
  () => {
    const test = room(
      grant("first"),
      "Try again",
      "Too many attempts",
      "Try again",
      "Try again",
      grant("second"),
      grant("third")
    );

    return Effect.gen(function* backoff() {
      const phone = yield* join;
      const [first] = test.sockets;
      assert.ok(first);
      first.receive(snapshot(yield* playing, 2, now));
      yield* phone.expect(guess).toExist();
      first.disconnect(1006);
      yield* phone
        .expect(HtmlLocator.role("status"))
        .toHaveText("Reconnecting…");

      const nextAttempt = Effect.fnUntraced(function* nextAttempt(
        delay: number
      ) {
        const count = test.admissions.length;
        yield* TestClock.adjust(delay - 1);
        yield* TestHost.settle;
        assert.equal(test.admissions.length, count);
        yield* TestClock.adjust(1);
        yield* TestHost.settle;
        assert.equal(test.admissions.length, count + 1);
        assert.deepEqual(
          test.admissions[count],
          Admission.cases.Resume.make({ credential: "seat" })
        );
      });

      yield* Effect.forEach([500, 1000, 2000, 4000, 6000], nextAttempt, {
        discard: true,
      });
      const [, second] = test.sockets;
      assert.ok(second);
      second.receive(snapshot(yield* playing, 2, now));
      yield* phone.type(guess, "ear");
      yield* phone.expect(send).toBeDisabled(false);
      second.disconnect(1006);
      yield* phone.expect(send).toBeDisabled();
      yield* nextAttempt(500);
      assert.equal(test.sockets.length, 3);
    }).pipe(Effect.provide(test.runtime));
  }
);

it.effect("unmount cancels a pending resume and releases the socket once", () =>
  Effect.gen(function* unmount() {
    const test = room(grant("first"), grant("unused"));
    yield* Effect.gen(function* mounted() {
      const phone = yield* join;
      const [peer] = test.sockets;
      assert.ok(peer);
      peer.receive(snapshot(yield* playing, 2, now));
      yield* phone.expect(guess).toExist();
      peer.disconnect(1006);
      yield* phone
        .expect(HtmlLocator.role("status"))
        .toHaveText("Reconnecting…");
      assert.deepEqual(peer.releases, [1000]);
    }).pipe(Effect.provide(test.runtime), Effect.scoped);

    yield* TestClock.adjust("10 seconds");
    assert.equal(test.admissions.length, 1);
    assert.equal(test.sockets.length, 1);
    assert.deepEqual(test.sockets[0]?.releases, [1000]);
    assert.deepEqual(yield* savedSeat(test.storage), {
      code,
      credential: "seat",
    });
  })
);

it.effect("reconnects in memory when the browser denies seat storage", () => {
  const test = room(grant("first"), grant("next"));
  test.storage.setItem = () => {
    throw new DOMException("Storage full", "QuotaExceededError");
  };

  return Effect.gen(function* reconnect() {
    const phone = yield* join;
    const [peer] = test.sockets;
    assert.ok(peer);
    peer.receive(snapshot(yield* playing, 2, now));
    yield* phone.expect(guess).toExist();
    assert.equal(test.storage.length, 0);
    peer.disconnect(1006);
    yield* phone.expect(HtmlLocator.role("status")).toHaveText("Reconnecting…");
    yield* TestClock.adjust("500 millis");
    yield* TestHost.settle;
    assert.deepEqual(
      test.admissions[1],
      Admission.cases.Resume.make({ credential: "seat" })
    );
    const [, second] = test.sockets;
    assert.ok(second);
    second.receive(snapshot(yield* playing, 2, now));
    yield* phone.type(guess, "ear");
    yield* phone.expect(send).toBeDisabled(false);
  }).pipe(Effect.provide(test.runtime));
});

it.effect(
  "a malformed seat cannot trigger a new room or a fresh join on restore",
  () => {
    const test = room();
    test.storage.setItem("word-rally.room.v1", "invalid");

    return Effect.gen(function* invalid() {
      assert.equal(yield* canResume(code), false);

      const phone = yield* HtmlPlay.make(Game, {
        origin,
        code,
        restore: true,
        tab: "restored",
      });

      yield* phone.expect(HtmlLocator.role("alert")).toHaveText("Expired");
      assert.equal(test.storage.length, 0);
      assert.deepEqual(test.admissions, []);
    }).pipe(Effect.provide(test.runtime));
  }
);

const leaveButton = HtmlLocator.role("button", { name: "Leave" });

const reply = (id: string, outcome: "Left" | "Slow down") =>
  Receipt.make({ id, revision: 2, outcome, points: 0, finder: null });

it.effect(
  "a silent admission times out once and a healthy lobby stays connected",
  () => {
    const test = room(grant("first"), grant("next"));

    return Effect.gen(function* silent() {
      const phone = yield* join;
      const [first] = test.sockets;
      assert.ok(first);
      yield* TestClock.adjust("11999 millis");
      assert.deepEqual(first.releases, []);
      yield* TestClock.adjust("1 millis");
      yield* TestHost.settle;
      assert.deepEqual(first.releases, [1000]);
      assert.equal(test.admissions.length, 1);
      yield* TestClock.adjust("500 millis");
      yield* TestHost.settle;

      assert.deepEqual(
        test.admissions[1],
        Admission.cases.Resume.make({ credential: "seat" })
      );
      const [, second] = test.sockets;
      assert.ok(second);
      assert.deepEqual(
        yield* Schema.decodeUnknownEffect(admitJson)(second.writes[0]),
        Admit.make({ ticket: "next" })
      );

      yield* TestClock.adjust("11999 millis");
      second.receive(snapshot(lobby("day"), 2, now));
      yield* phone.expect(leaveButton).toBeDisabled(false);
      yield* TestClock.adjust("2 minutes");
      yield* TestHost.settle;
      assert.equal(test.admissions.length, 2);
      assert.deepEqual(first.releases, [1000]);
      assert.deepEqual(second.releases, []);
      yield* phone.expect(leaveButton).toBeDisabled(false);
    }).pipe(Effect.provide(test.runtime));
  }
);

it.effect("unmount during first-board wait cancels the timer and retry", () =>
  Effect.gen(function* cancel() {
    const test = room(grant("first"));
    yield* join.pipe(Effect.provide(test.runtime), Effect.scoped);
    yield* TestClock.adjust("30 seconds");
    assert.deepEqual(test.sockets[0]?.releases, [1000]);
    assert.equal(test.admissions.length, 1);
  })
);

it.effect(
  "a lost leave acknowledgement stops retries and retains the seat",
  () => {
    const test = room(grant("first"));

    return Effect.gen(function* disconnect() {
      const phone = yield* join;
      const [peer] = test.sockets;
      assert.ok(peer);
      const board = snapshot(yield* playing, 2, now);
      peer.receive(board);
      yield* phone.type(guess, "ear");
      yield* phone.click(leaveButton);
      yield* phone.expect(leaveButton).toBeDisabled();
      yield* phone.expect(send).toBeDisabled();
      yield* phone.submit(Locator.tag("form"));

      // A command already queued by the UI can still reach the session after Leave.
      const action = Command.cases.SubmitGuess.make({
        id: "after-leave",
        campaign: board.campaign,
        round: board.round,
        word: "EAR",
      });

      assert.deepEqual(
        yield* Send.make({ action }).effect,
        Sent.Sent({
          id: action.id,
          ok: false,
          reason: "Could not reach the room",
        })
      );
      assert.equal(peer.writes.length, 2);
      assert.deepEqual(phone.root.model()?.pending, []);
      peer.disconnect(1006);
      yield* phone
        .expect(HtmlLocator.role("alert"))
        .toHaveText(
          "Leave could not be confirmed. Reload to try reconnecting."
        );
      yield* TestClock.adjust("10 seconds");
      yield* TestHost.settle;
      assert.equal(test.admissions.length, 1);
      assert.deepEqual(peer.releases, [1000]);
      assert.equal(yield* canResume(code), true);
      assert.deepEqual(yield* savedSeat(test.storage), {
        code,
        credential: "seat",
      });
    }).pipe(Effect.provide(test.runtime));
  }
);

it.effect(
  "only the current Leave receipt can reject or confirm a departure",
  () => {
    const test = room(grant("first"));

    return Effect.gen(function* reject() {
      const phone = yield* join;
      const [peer] = test.sockets;
      assert.ok(peer);
      const game = yield* playing;
      peer.receive(snapshot(game, 2, now));
      yield* phone.click(leaveButton);

      const action = yield* Schema.decodeUnknownEffect(commandJson)(
        peer.writes[1]
      );

      peer.receive(reply("stale", "Left"));
      peer.receive(snapshot(game, 3, now));
      yield* TestHost.settle;
      yield* phone.expect(leaveButton).toBeDisabled();
      peer.receive(reply(action.id, "Slow down"));
      yield* phone.expect(HtmlLocator.role("status")).toHaveText("Slow down");
      yield* TestClock.adjust("6 seconds");
      yield* phone.expect(leaveButton).toBeDisabled(false);
      peer.receive(reply(action.id, "Left"));
      yield* TestHost.settle;
      assert.deepEqual(peer.releases, []);

      yield* phone.click(leaveButton);

      const retry = yield* Schema.decodeUnknownEffect(commandJson)(
        peer.writes[2]
      );

      assert.notEqual(retry.id, action.id);
      peer.receive(reply(retry.id, "Left"));
      yield* phone.expect(HtmlLocator.label("Room code")).toExist();
      assert.deepEqual(peer.releases, [1000]);
      assert.equal(test.storage.length, 0);
    }).pipe(Effect.provide(test.runtime));
  }
);

it.effect(
  "an unanswered leave ends locally without pretending it was accepted",
  () => {
    const test = room(grant("first"));

    return Effect.gen(function* silentLeave() {
      const phone = yield* join;
      const [peer] = test.sockets;
      assert.ok(peer);
      peer.receive(snapshot(lobby("day"), 1, now));
      yield* phone.click(leaveButton);
      yield* TestClock.adjust("4999 millis");
      assert.deepEqual(peer.releases, []);
      yield* TestClock.adjust("1 millis");
      yield* phone
        .expect(HtmlLocator.role("alert"))
        .toHaveText(
          "Leave could not be confirmed. Reload to try reconnecting."
        );
      assert.deepEqual(peer.releases, [1000]);
      assert.equal(test.admissions.length, 1);
      assert.equal(yield* canResume(code), true);
    }).pipe(Effect.provide(test.runtime));
  }
);

it.effect.each([39, 40, 42])(
  "checks the server deadline again at write time after %i ms between ticks",
  (elapsed) => {
    const test = room(grant("first"));

    return Effect.gen(function* cutoff() {
      const phone = yield* join;
      const [peer] = test.sockets;
      assert.ok(peer);
      peer.receive(snapshot(yield* playing, 2, DateTime.makeUnsafe(92_960)));
      yield* phone.type(guess, "ear");
      yield* TestClock.adjust(elapsed);
      yield* phone.submit(Locator.tag("form"));
      yield* TestHost.settle;

      if (elapsed < 40) {
        assert.equal(peer.writes.length, 2);
        assert.deepEqual(phone.root.model()?.pending, [
          { id: "phone.2", word: "EAR" },
        ]);
      } else {
        assert.equal(peer.writes.length, 1);
        assert.deepEqual(phone.root.model()?.pending, []);
        yield* phone
          .expect(HtmlLocator.role("status"))
          .toHaveText("Round closed");
      }
    }).pipe(Effect.provide(test.runtime));
  }
);

const hostGame = lobby("day", [
  { name: player, online: true, points: 0, finds: 0 },
]);

const restoreHost = (storage: Storage) => {
  storage.setItem(
    "word-rally.room.v1",
    JSON.stringify({ code, credential: "seat" })
  );

  return HtmlPlay.make(Game, { origin, code, restore: true, tab: "host" });
};

const startButton = HtmlLocator.role("button", { name: "Start game →" });

it.effect(
  "an unacknowledged host command resumes the seat without resending it",
  () => {
    const test = room(
      { ...grant("first"), player: null },
      { ...grant("second"), player: null }
    );

    const mount = restoreHost(test.storage);

    return Effect.gen(function* hostTimeout() {
      const display = yield* mount;
      const [peer] = test.sockets;
      assert.ok(peer);
      peer.receive(snapshot(hostGame, 1, now));
      yield* display.click(startButton);
      yield* display.expect(startButton).toBeDisabled();

      const start = yield* Schema.decodeUnknownEffect(commandJson)(
        peer.writes[1]
      );

      assert.ok(Command.guards.StartCampaign(start));
      peer.receive(reply(start.id, "Left"));
      yield* TestHost.settle;
      yield* TestClock.adjust("4999 millis");
      assert.deepEqual(peer.releases, []);
      yield* TestClock.adjust("1 millis");
      yield* TestHost.settle;
      assert.deepEqual(peer.releases, [1000]);
      yield* TestClock.adjust("500 millis");
      yield* TestHost.settle;

      const [, resumed] = test.sockets;
      assert.ok(resumed);
      resumed.receive(snapshot(hostGame, 1, now));
      yield* display.expect(startButton).toBeDisabled(false);
      assert.equal(resumed.writes.length, 1);
      assert.deepEqual(
        test.admissions[1],
        Admission.cases.Resume.make({ credential: "seat" })
      );
    }).pipe(Effect.provide(test.runtime));
  }
);

it.effect(
  "a host denial survives an immediate roster update and cancels the timeout",
  () => {
    const test = room({ ...grant("first"), player: null });

    const mount = restoreHost(test.storage);

    return Effect.gen(function* hostDenial() {
      const display = yield* mount;
      const [peer] = test.sockets;
      assert.ok(peer);
      peer.receive(snapshot(hostGame, 1, now));
      yield* display.click(startButton);

      const start = yield* Schema.decodeUnknownEffect(commandJson)(
        peer.writes[1]
      );

      peer.receive(reply(start.id, "Slow down"));
      peer.receive(snapshot(hostGame, 2, now));
      yield* TestHost.settle;
      yield* display.expect(HtmlLocator.role("status")).toHaveText("Slow down");
      yield* TestClock.adjust("6 seconds");
      yield* display.expect(startButton).toBeDisabled(false);
      assert.equal(display.root.model()?.board?.revision, 2);
      assert.deepEqual(peer.releases, []);
    }).pipe(Effect.provide(test.runtime));
  }
);

it.effect(
  "creates a room from home and forgets the seat on a server expiration",
  () => {
    const test = room({ ...grant("host"), player: null });

    return Effect.gen(function* create() {
      const host = yield* HtmlPlay.make(Game, {
        origin,
        code: "",
        tab: "host",
        restore: false,
      });

      yield* host.click("Host a game →");
      const [peer] = test.sockets;
      assert.ok(peer);
      assert.deepEqual(test.admissions, [Admission.cases.Create.make({})]);
      peer.receive(snapshot(hostGame, 1, now));
      yield* host.expect(startButton).toBeDisabled(false);
      peer.receive(snapshot(yield* expire(hostGame), 2, now));
      yield* host.expect(HtmlLocator.role("alert")).toHaveText("Room closed");
      yield* host.expect(HtmlLocator.label("Room code")).toExist();
      yield* TestClock.adjust("20 seconds");
      assert.equal(test.storage.length, 0);
      assert.deepEqual(peer.releases, [1000]);
      assert.equal(test.admissions.length, 1);
    }).pipe(Effect.provide(test.runtime));
  }
);

it.effect(
  "an invalid grant URL ends the attempt without opening a socket or keeping a broken seat",
  () => {
    const test = room({ ...grant("broken"), url: "ws://[" });

    return Effect.gen(function* invalid() {
      const phone = yield* join;
      yield* phone
        .expect(HtmlLocator.role("alert"))
        .toHaveText("Could not reach the room");
      yield* TestClock.adjust("10 seconds");
      assert.equal(test.sockets.length, 0);
      assert.equal(test.admissions.length, 1);
      assert.equal(test.storage.length, 0);
    }).pipe(Effect.provide(test.runtime));
  }
);

it.effect(
  "a corrupt frame resumes with a new ticket rather than displacing the seat",
  () => {
    const test = room(grant("first"), grant("next"));

    return Effect.gen(function* malformed() {
      const phone = yield* join;
      const [peer] = test.sockets;
      assert.ok(peer);
      peer.receive(snapshot(yield* playing, 2, now));
      yield* phone.expect(guess).toExist();
      peer.dispatchEvent(new MessageEvent("message", { data: "invalid" }));
      yield* phone
        .expect(HtmlLocator.role("status"))
        .toHaveText("Reconnecting…");
      assert.deepEqual(peer.releases, [1000]);
      yield* TestClock.adjust("500 millis");
      yield* TestHost.settle;
      assert.deepEqual(
        test.admissions[1],
        Admission.cases.Resume.make({ credential: "seat" })
      );
      const [, resumed] = test.sockets;
      assert.ok(resumed);
      resumed.receive(snapshot(yield* playing, 3, now));
      yield* phone.type(guess, "ear");
      yield* phone.expect(send).toBeDisabled(false);
    }).pipe(Effect.provide(test.runtime));
  }
);

it.effect.each(["campaign", "round"] as const)(
  "a guess queued in a previous %s cannot reach the active socket",
  (field) => {
    const test = room(grant("first"));

    const stale = Send.toLayer(
      Send.useSync(
        (write) =>
          ({ action }) =>
            write({ action: { ...action, [field]: "previous" } })
      )
    ).pipe(Layer.provideMerge(test.runtime));

    return Effect.gen(function* queued() {
      const phone = yield* join;
      const [peer] = test.sockets;
      assert.ok(peer);
      peer.receive(snapshot(yield* playing, 2, now));
      yield* phone.type(guess, "ear");
      yield* phone.click(send);
      yield* phone
        .expect(HtmlLocator.role("status"))
        .toHaveText("Round closed");
      assert.equal(peer.writes.length, 1);
      assert.deepEqual(phone.root.model()?.pending, []);
    }).pipe(Effect.provide(stale));
  }
);

it.effect.each([false, true])(
  "an admission times out at 20 seconds and retries only a saved seat (saved %s)",
  (saved) => {
    const client = HttpClient.make(() => Effect.never).pipe(
      HttpClient.mapRequest(HttpClientRequest.prependUrl(origin))
    );

    const entry = Entry.cases.Join.make({ name: player, code, index: 1 });

    const seat = saved
      ? Option.some(Seat.make({ code, credential: "old" }))
      : Option.none();

    return Effect.gen(function* timeout() {
      const attempt = yield* requestAdmission(client, entry, seat).pipe(
        Effect.flip,
        Effect.forkChild
      );

      yield* TestClock.adjust("19999 millis");
      assert.equal(attempt.pollUnsafe(), undefined);
      yield* TestClock.adjust("1 millis");
      const failure = yield* Fiber.join(attempt);
      assert.equal(failure.reason, "Could not reach the room");
      assert.equal(failure.retryable, saved);
    });
  }
);

it.effect(
  "a browser socket constructor failure requires a fresh ticket before retry",
  () => {
    const test = room(grant("first"), grant("second"));
    test.failNextOpen();

    return Effect.gen(function* browserFailure() {
      const phone = yield* join;
      yield* phone.expect(Locator.tag("h2")).toHaveText("Reconnecting…");
      assert.equal(test.sockets.length, 0);
      yield* TestClock.adjust("500 millis");
      yield* TestHost.settle;
      assert.deepEqual(
        test.admissions[1],
        Admission.cases.Resume.make({ credential: "seat" })
      );
      const [peer] = test.sockets;
      assert.ok(peer);
      assert.deepEqual(
        yield* Schema.decodeUnknownEffect(admitJson)(peer.writes[0]),
        Admit.make({ ticket: "second" })
      );
      peer.receive(snapshot(yield* playing, 2, now));
      yield* phone.expect(guess).toExist();
    }).pipe(Effect.provide(test.runtime));
  }
);

it.effect(
  "the transport refuses a second control command while the first is awaiting confirmation",
  () => {
    const test = room(grant("first"));

    const raced = Send.toLayer(
      Send.useSync(
        (write) =>
          ({ action }) =>
            write({ action }).pipe(Effect.andThen(write({ action })))
      )
    ).pipe(Layer.provideMerge(test.runtime));

    return Effect.gen(function* secondControl() {
      const phone = yield* join;
      const [peer] = test.sockets;
      assert.ok(peer);
      peer.receive(snapshot(yield* playing, 2, now));
      yield* phone.click(leaveButton);
      yield* phone
        .expect(HtmlLocator.role("status"))
        .toHaveText("Could not reach the room");
      assert.equal(peer.writes.length, 2);
    }).pipe(Effect.provide(raced));
  }
);

it.effect(
  "a queued guess released after a disconnect cannot write to the old peer",
  () =>
    Effect.gen(function* delayDispatch() {
      const test = room(grant("first"));
      const proceed = yield* Deferred.make<true>();
      const finished = yield* Deferred.make<typeof Sent.Type>();

      const delayed = Send.toLayer(
        Send.useSync(
          (write) => (args) =>
            Deferred.await(proceed).pipe(
              Effect.andThen(write(args)),
              Effect.tap((result) => Deferred.succeed(finished, result))
            )
        )
      ).pipe(Layer.provideMerge(test.runtime));

      yield* Effect.gen(function* disconnect() {
        const phone = yield* join;
        const [peer] = test.sockets;
        assert.ok(peer);
        peer.receive(snapshot(yield* playing, 2, now));
        yield* phone.type(guess, "ear");
        yield* phone.click(send);
        assert.deepEqual(phone.root.model()?.pending, [
          { id: "phone.2", word: "EAR" },
        ]);
        peer.disconnect(1006);
        yield* phone
          .expect(HtmlLocator.role("status"))
          .toHaveText("Reconnecting…");
        assert.deepEqual(peer.releases, [1000]);
        yield* Deferred.succeed(proceed, true);
        yield* TestHost.settle;
        assert.ok(yield* Deferred.isDone(finished));
        assert.deepEqual(
          yield* Deferred.await(finished),
          Sent.Sent({
            id: "phone.2",
            ok: false,
            reason: "Could not reach the room",
          })
        );
        assert.equal(peer.writes.length, 1);
        assert.deepEqual(phone.root.model()?.pending, []);
        yield* phone
          .expect(HtmlLocator.role("status"))
          .toHaveText("Reconnecting…");
      }).pipe(Effect.provide(delayed));
    })
);

it.effect(
  "a socket still connecting at twelve seconds is disposed before readmission",
  () => {
    const test = room(grant("first"), grant("second"));
    test.firstSocket.readyState = 0;

    return Effect.gen(function* stalled() {
      const phone = yield* join;
      yield* TestClock.adjust("11999 millis");
      assert.deepEqual(test.firstSocket.writes, []);
      assert.deepEqual(test.firstSocket.releases, []);
      yield* TestClock.adjust("1 millis");
      yield* phone.expect(Locator.tag("h2")).toHaveText("Reconnecting…");
      assert.deepEqual(test.firstSocket.releases, [1000]);
      yield* TestClock.adjust("500 millis");
      yield* TestHost.settle;
      const [, resumed] = test.sockets;
      assert.ok(resumed);
      assert.deepEqual(
        yield* Schema.decodeUnknownEffect(admitJson)(resumed.writes[0]),
        Admit.make({ ticket: "second" })
      );
      assert.equal(test.firstSocket.writes.length, 0);
      resumed.receive(snapshot(yield* playing, 2, now));
      yield* phone.expect(guess).toExist();
    }).pipe(Effect.provide(test.runtime));
  }
);

it.effect(
  "a fatal board update rejects late controls and guesses, releases its socket and preserves the original defect",
  () => {
    const test = room(grant("first"));

    return Effect.gen(function* failedMachine() {
      const watch = yield* Frames;
      const clock = yield* Clock.Clock;
      const ready = yield* Deferred.make<undefined>();
      const release = yield* Deferred.make<undefined>();
      const fault = yield* Deferred.make<undefined>();
      const defect = new Error("Cannot timestamp the next board");
      const game = yield* playing;
      const peer = test.firstSocket;
      const joinRoom = Entry.cases.Join.make({ name: player, code, index: 1 });

      // Why: Hold the first board at the UI boundary while the machine processes another.
      const consumer = yield* watch(joinRoom).pipe(
        Stream.runForEach((signal) =>
          Signal.is("Board")(signal)
            ? Deferred.succeed(ready, undefined).pipe(
                Effect.andThen(Deferred.await(release))
              )
            : Effect.void
        ),
        Effect.provideService(Clock.Clock, {
          ...clock,
          currentTimeMillis: Deferred.isDone(ready).pipe(
            Effect.flatMap((seen) =>
              seen
                ? Deferred.succeed(fault, undefined).pipe(
                    Effect.andThen(Effect.fail(defect).pipe(Effect.orDie))
                  )
                : clock.currentTimeMillis
            )
          ),
        }),
        Effect.forkChild
      );

      yield* TestHost.settle;
      peer.receive(snapshot(game, 1, now));
      yield* Deferred.await(ready);
      peer.receive(snapshot(game, 2, now));
      yield* Deferred.await(fault);
      yield* TestHost.settle;

      const { campaign, round } = snapshot(game, 1, now);

      for (const action of [
        Command.cases.Leave.make({ id: "late-leave", campaign }),
        Command.cases.SubmitGuess.make({
          id: "late-guess",
          campaign,
          round,
          word: "EAR",
        }),
      ]) {
        assert.deepEqual(
          yield* Send.make({ action }).effect,
          Sent.Sent({
            id: action.id,
            ok: false,
            reason: "Could not reach the room",
          })
        );
      }

      assert.equal(peer.writes.length, 1);
      yield* Deferred.succeed(release, undefined);
      const exit = yield* Fiber.await(consumer);
      const failure = Exit.findDefect(exit);
      assert.ok(Result.isSuccess(failure));
      assert.equal(failure.success, defect);
      assert.deepEqual(peer.releases, [1000]);
      assert.equal(yield* canResume(code), true);
      assert.equal(test.admissions.length, 1);
    }).pipe(Effect.provide(test.runtime));
  }
);

it.effect(
  "a guess suspended at the deadline check settles after disconnect without reusing either ticket",
  () => {
    const test = room(grant("first"), grant("second"));

    return Effect.gen(function* pendingWrite() {
      const phone = yield* join;
      const original = test.firstSocket;
      const board = snapshot(yield* playing, 2, now);
      original.receive(board);
      yield* phone.expect(guess).toExist();
      const clock = yield* Clock.Clock;
      const checking = yield* Deferred.make<undefined>();
      const proceed = yield* Deferred.make<undefined>();

      const action = Command.cases.SubmitGuess.make({
        campaign: board.campaign,
        round: board.round,
        id: "in-flight",
        word: "EAR",
      });

      const pending = yield* Send.make({ action }).effect.pipe(
        Effect.provideService(Clock.Clock, {
          ...clock,
          currentTimeMillis: Deferred.succeed(checking, undefined).pipe(
            Effect.andThen(Deferred.await(proceed)),
            Effect.andThen(clock.currentTimeMillis)
          ),
        }),
        Effect.forkChild
      );

      yield* Deferred.await(checking);
      original.disconnect(1006);
      yield* phone
        .expect(HtmlLocator.role("status"))
        .toHaveText("Reconnecting…");
      assert.deepEqual(original.releases, [1000]);
      yield* TestClock.adjust("500 millis");
      yield* TestHost.settle;
      const [, replacement] = test.sockets;
      assert.ok(replacement);
      replacement.receive({ ...board, revision: 3 });
      yield* TestHost.settle;
      yield* Deferred.succeed(proceed, undefined);
      yield* TestHost.settle;
      assert.ok(
        pending.pollUnsafe(),
        "A disposed socket must never wait for another open"
      );
      assert.deepEqual(
        yield* Fiber.join(pending),
        Sent.Sent({
          id: action.id,
          ok: false,
          reason: "Could not reach the room",
        })
      );
      assert.equal(original.writes.length, 1);
      assert.equal(replacement.writes.length, 1);
      assert.equal(test.admissions.length, 2);
      yield* phone.type(guess, "gas");
      yield* phone.click(send);
      assert.equal(replacement.writes.length, 2);
    }).pipe(Effect.provide(test.runtime));
  }
);

it.effect(
  "once the board is unmounted a queued command cannot find the old campaign or its writer",
  () => {
    const test = room(grant("first"));

    return Effect.gen(function* staleWriter() {
      yield* Effect.gen(function* mounted() {
        const phone = yield* join;
        test.firstSocket.receive(snapshot(yield* playing, 2, now));
        yield* phone.expect(guess).toExist();
      }).pipe(Effect.scoped);
      yield* TestHost.settle;
      assert.deepEqual(test.firstSocket.releases, [1000]);

      const action = Command.cases.Leave.make({
        campaign: "another-game",
        id: "after-unmount",
      });

      assert.deepEqual(
        yield* Send.make({ action }).effect,
        Sent.Sent({
          id: action.id,
          ok: false,
          reason: "Could not reach the room",
        })
      );
      assert.equal(test.firstSocket.writes.length, 1);
      assert.equal(yield* canResume(code), true);
    }).pipe(Effect.provide(test.runtime));
  }
);

const failWrite = () => {
  throw new DOMException("The peer has closed", "InvalidStateError");
};

it.effect(
  "an admission write failure retries the seat once with a fresh ticket",
  () => {
    const test = room(grant("first"), grant("retry"));
    test.firstSocket.send = failWrite;

    return Effect.gen(function* admissionFailed() {
      const phone = yield* join;
      yield* phone.expect(Locator.tag("h2")).toHaveText("Reconnecting…");
      assert.deepEqual(test.firstSocket.releases, [1000]);
      yield* TestClock.adjust("500 millis");
      yield* TestHost.settle;
      assert.deepEqual(test.admissions, [
        Admission.cases.Join.make({ name: player }),
        Admission.cases.Resume.make({ credential: "seat" }),
      ]);
      const [, resumed] = test.sockets;
      assert.ok(resumed);
      assert.deepEqual(
        yield* Schema.decodeUnknownEffect(admitJson)(resumed.writes[0]),
        Admit.make({ ticket: "retry" })
      );
      resumed.receive(snapshot(yield* playing, 2, now));
      yield* phone.expect(guess).toExist();
    }).pipe(Effect.provide(test.runtime));
  }
);

it.effect(
  "a failed guess write settles only that guess and leaves the next guess usable",
  () => {
    const test = room(grant("first"));

    return Effect.gen(function* writeFailure() {
      const phone = yield* join;
      const peer = test.firstSocket;
      peer.receive(snapshot(yield* playing, 2, now));
      yield* phone.type(guess, "ear");
      const write = peer.send.bind(peer);
      peer.send = failWrite;
      yield* phone.click(send);
      yield* phone
        .expect(HtmlLocator.role("status"))
        .toHaveText("Could not reach the room");
      assert.deepEqual(phone.root.model()?.pending, []);
      assert.equal(peer.writes.length, 1);
      peer.send = write;
      yield* phone.type(guess, "son");
      yield* phone.click(send);
      assert.equal(peer.writes.length, 2);
      assert.deepEqual(phone.root.model()?.pending, [
        { id: "phone.3", word: "SON" },
      ]);
    }).pipe(Effect.provide(test.runtime));
  }
);

it.effect(
  "a failed Leave write ends locally and retains the unconfirmed seat",
  () => {
    const test = room(grant("first"));

    return Effect.gen(function* failedLeave() {
      const phone = yield* join;
      const peer = test.firstSocket;
      peer.receive(snapshot(yield* playing, 2, now));
      yield* phone.expect(guess).toExist();
      peer.send = failWrite;
      yield* phone.click(leaveButton);
      yield* phone
        .expect(HtmlLocator.role("alert"))
        .toHaveText(
          "Leave could not be confirmed. Reload to try reconnecting."
        );
      assert.deepEqual(peer.releases, [1000]);
      assert.equal(yield* canResume(code), true);
      yield* TestClock.adjust("20 seconds");
      assert.equal(test.admissions.length, 1);
    }).pipe(Effect.provide(test.runtime));
  }
);

it.effect(
  "a displaced phone's late close cannot revoke a replacement host's seat or writer",
  () => {
    const test = room(grant("first"), {
      ...grant("second"),
      credential: "replacement",
      player: null,
    });

    return Effect.gen(function* handoff() {
      const phone = yield* join;
      test.firstSocket.receive(snapshot(yield* playing, 2, now));
      yield* phone.expect(guess).toExist();

      const host = yield* HtmlPlay.make(Game, {
        origin,
        code: "",
        tab: "display",
        restore: false,
      });

      yield* host.click("Host a game →");
      const [, active] = test.sockets;
      assert.ok(active);
      active.receive(snapshot(hostGame, 1, now));
      yield* host.expect(startButton).toBeDisabled(false);
      test.firstSocket.disconnect(4001);
      yield* phone
        .expect(HtmlLocator.role("alert"))
        .toHaveText("Seat opened elsewhere");
      assert.deepEqual(test.firstSocket.releases, [1000]);
      assert.deepEqual(yield* savedSeat(test.storage), {
        code,
        credential: "replacement",
      });
      yield* host.click(startButton);

      const action = yield* Schema.decodeUnknownEffect(commandJson)(
        active.writes[1]
      );

      assert.ok(Command.guards.StartCampaign(action));
      assert.equal(test.firstSocket.writes.length, 1);
    }).pipe(Effect.provide(test.runtime));
  }
);

it.effect(
  "exhausting the thirty-minute resume budget retains the seat for manual reload",
  () => {
    const test = room(
      ...Array.from({ length: 320 }, () => "Try again" as const)
    );

    const mount = restoreHost(test.storage);

    return Effect.gen(function* exhausted() {
      const host = yield* mount;
      yield* TestClock.adjust("29 minutes");
      yield* host.expect(Locator.tag("h2")).toHaveText("Reconnecting…");
      yield* TestClock.adjust("70 seconds");
      yield* host.expect(HtmlLocator.role("alert")).toHaveText("Try again");
      const count = test.admissions.length;
      assert.ok(count > 1);
      assert.equal(yield* canResume(code), true);
      assert.deepEqual(yield* savedSeat(test.storage), {
        code,
        credential: "seat",
      });
      yield* TestClock.adjust("1 minute");
      assert.equal(test.admissions.length, count);
      assert.deepEqual(test.sockets, []);
    }).pipe(Effect.provide(test.runtime));
  }
);

it.effect(
  "the send service confirms the exact written command while score credit waits for the actor",
  () => {
    const test = room(grant("first"));
    const writes: (typeof Sent.Type)[] = [];

    const observed = Send.toLayer(
      Send.useSync(
        (write) => (args) =>
          write(args).pipe(
            Effect.tap((result) => Effect.sync(() => writes.push(result)))
          )
      )
    ).pipe(Layer.provideMerge(test.runtime));

    return Effect.gen(function* sent() {
      const phone = yield* join;
      const game = yield* playing;
      const peer = test.firstSocket;
      peer.receive(snapshot(game, 2, now));
      yield* phone.type(guess, "ear");
      yield* phone.click(send);

      const command = yield* Schema.decodeUnknownEffect(commandJson)(
        peer.writes[1]
      );

      assert.ok(Command.guards.SubmitGuess(command));
      assert.deepEqual(writes, [Sent.Sent({ id: command.id, ok: true })]);
      assert.deepEqual(phone.root.model()?.pending, [
        { id: command.id, word: "EAR" },
      ]);
      yield* phone.expect(Locator.text("June · 0 pts")).toExist();
      const result = yield* decide(game, player, command, now);
      peer.receive(receipt(command.id, 3, result));
      peer.receive(snapshot(result.state, 3, now));
      yield* phone.expect(Locator.text("June · 3 pts")).toExist();
      assert.deepEqual(phone.root.model()?.pending, []);
    }).pipe(Effect.provide(observed));
  }
);
