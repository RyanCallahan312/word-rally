import { BunSocket } from "@effect/platform-bun";
import { catalog } from "@word-rally/core/catalog";
import {
  Admission,
  AdmissionResponse,
  Admit,
  Command,
  Connection,
  Receipt,
  Snapshot,
  admitJson,
  commandJson,
  messageJson,
} from "@word-rally/core/protocol";
import type {
  AdmissionData,
  CommandData,
  ConnectionData,
  MessageData,
  SnapshotData,
} from "@word-rally/core/protocol";
import { points } from "@word-rally/core/scoring";
import {
  Array as Arr,
  Console,
  Effect,
  Equal,
  Layer,
  Order,
  Queue,
  Result,
  Schema,
} from "effect";
import {
  FetchHttpClient,
  HttpClient,
  HttpClientRequest,
  HttpClientResponse,
} from "effect/http";
import { Socket } from "effect/socket";

import { LocalError } from "#local/session";

const failed = (message: string) => new LocalError({ message });

const check = (ok: boolean, message: string) =>
  ok ? Effect.void : Effect.fail(failed(message));

const post = Effect.fn("Integration.post")(function* post(
  origin: string,
  body: AdmissionData,
  code?: string
) {
  const path =
    code !== undefined && code !== ""
      ? `/api/rooms/${code}/admissions`
      : "/api/rooms";

  const request = yield* HttpClientRequest.post(origin + path, {
    headers: { origin },
  }).pipe(HttpClientRequest.bodyJson(body));

  const response = yield* HttpClient.execute(request);

  return {
    status: response.status,
    body: yield* response.pipe(
      HttpClientResponse.schemaBodyJson(AdmissionResponse)
    ),
  };
});

const probeSocket = Effect.fn("Integration.probeSocket")(function* probeSocket(
  origin: string,
  code: string
) {
  const url = `${origin}/api/rooms/${code}/socket`;

  // Why: Effect's fetch client rejects upgrade headers before sending them.
  const send = yield* FetchHttpClient.Fetch;

  const response = yield* Effect.tryPromise({
    try: async (signal) =>
      await send(url, {
        signal,
        headers: {
          connection: "Upgrade",
          origin,
          "sec-websocket-key": "dGhlIHNhbXBsZSBub25jZQ==",
          "sec-websocket-version": "13",
          upgrade: "websocket",
        },
      }),
    catch: () => failed("Unknown room socket probe failed"),
  });

  return {
    status: response.status,
    body: yield* HttpClientResponse.fromWeb(
      HttpClientRequest.get(url),
      response
    ).pipe(HttpClientResponse.schemaBodyJson(Schema.String)),
  };
});

const admit = Effect.fnUntraced(function* admit(
  origin: string,
  body: AdmissionData,
  code?: string
) {
  const { status, body: response } = yield* post(origin, body, code);

  if (!Schema.is(Connection)(response)) {
    return yield* failed(response);
  }

  const path = `/api/rooms/${response.code}/socket`;

  yield* check(
    status === 200 && response.protocols.length === 0 && response.url === path,
    "Admission grant escaped the same-origin room socket"
  );
  yield* check(
    code === undefined || response.code === code,
    "Admission grant named another room"
  );

  return response;
});

const open = Effect.fn("Integration.open")(function* open(
  origin: string,
  grant: ConnectionData,
  authenticate?: boolean
) {
  const url = new URL(grant.url, origin.replace("http", "ws"));

  const socket = yield* Socket.makeWebSocket(url.href, {
    headers: { origin },
  });

  const reader = yield* socket.reader;
  const writer = yield* socket.writer;
  const queue = yield* Queue.unbounded<MessageData>();

  const receive = Effect.gen(function* receive() {
    if ((yield* Queue.size(queue)) === 0) {
      for (const data of yield* reader.pull) {
        const value = Schema.is(Schema.String)(data)
          ? data
          : new TextDecoder().decode(data);

        yield* Queue.offer(
          queue,
          yield* Schema.decodeEffect(messageJson)(value)
        );
      }
    }

    return yield* Queue.take(queue);
  });

  const send = (command: CommandData) =>
    Schema.encodeEffect(commandJson)(command).pipe(
      Effect.flatMap((frame) => writer.write(frame))
    );

  const board = (accept: (s: SnapshotData) => boolean = () => true) =>
    receive.pipe(
      Effect.repeat({
        until: (frame) => Schema.is(Snapshot)(frame) && accept(frame),
      }),
      Effect.filterOrFail(Schema.is(Snapshot), () => failed("Expected board"))
    );

  const receipt = receive.pipe(
    Effect.repeat({ until: Schema.is(Receipt) }),
    Effect.filterOrFail(Schema.is(Receipt), () => failed("Expected receipt"))
  );

  if (authenticate !== false) {
    const frame = yield* Schema.encodeEffect(admitJson)(
      Admit.make({ ticket: grant.ticket, version: 1 })
    );

    yield* writer.write(frame);
  }

  return {
    send,
    board,
    receipt,
    receive,
    close: writer.write(new Socket.CloseEvent(1000)),
  };
});

const sorted = (letters: readonly string[]) =>
  Arr.sort(letters, Order.String).join("");

const isPlaying = Schema.is(Schema.Literal("Playing"));

const resume = (origin: string, grant: ConnectionData) =>
  admit(
    origin,
    Admission.cases.Resume.make({ credential: grant.credential }),
    grant.code
  ).pipe(Effect.flatMap((next) => open(origin, next)));

const reject = Effect.fnUntraced(function* reject(
  origin: string,
  grant: ConnectionData,
  authenticate?: boolean
) {
  const peer = yield* open(origin, grant, authenticate);

  const result = yield* peer.receive.pipe(
    Effect.result,
    Effect.timeout("10 seconds")
  );

  yield* check(
    Result.isFailure(result) &&
      Socket.isSocketError(result.failure) &&
      Schema.is(Socket.SocketCloseError)(result.failure.reason) &&
      result.failure.reason.code === 4003,
    "Unadmitted socket was not closed for an admission failure"
  );
});

const join = (name: string) => Admission.cases.Join.make({ name });

const run = Effect.fn("Integration.run")(function* run<E, R>(
  origin: string,
  restart: Effect.Effect<void, E, R>
) {
  const unknown = "XXXX";
  const missing = yield* post(origin, join("Nobody"), unknown);
  yield* check(
    missing.status === 404 &&
      Schema.is(Schema.Literal("Unknown room"))(missing.body),
    "Unknown room accepted a join"
  );
  const missingSocket = yield* probeSocket(origin, unknown);
  yield* check(
    missingSocket.status === 404 &&
      Schema.is(Schema.Literal("Unknown room"))(missingSocket.body),
    "Unknown room accepted a socket"
  );

  const host = yield* admit(origin, Admission.cases.Create.make({}));
  const { code } = host;
  const display = yield* open(origin, host);
  const lobby = yield* display.board();
  yield* check(
    Schema.is(Schema.Literal("Lobby"))(lobby.phase) &&
      lobby.players.length === 0,
    "New room did not open on an empty lobby"
  );

  const connect = Effect.fnUntraced(function* connect(name: string) {
    const grant = yield* admit(origin, join(name), code);
    const peer = yield* open(origin, grant);
    const board = yield* peer.board();
    yield* check(
      Schema.is(Schema.Literal("Lobby"))(board.phase) &&
        board.players.some((player) => player.name === name && player.online),
      `${name} did not see their own seat`
    );

    return { grant, peer };
  });

  const [{ grant: first, peer: a }, { grant: second, peer: b }, ...joined] =
    yield* Effect.all(
      [
        connect("June"),
        connect("Jay"),
        connect("Mae"),
        connect("Ray"),
        connect("Nico"),
        connect("Lex"),
        connect("Ava"),
        connect("Lee"),
      ],
      { concurrency: 8 }
    );

  const others = joined.map(({ peer }) => peer);
  const phones = [a, b, ...others];
  yield* display.board((s) => s.players.filter((p) => p.online).length === 8);
  yield* Console.log("Lobby reached over same-origin sockets");
  yield* reject(origin, first);
  yield* reject(origin, host, false);
  const other = yield* admit(origin, Admission.cases.Create.make({}));
  // Why: An unused ticket from another room must be refused without being spent.
  yield* reject(origin, { ...host, ticket: other.ticket });

  const invalid = yield* post(
    origin,
    Admission.cases.Resume.make({ credential: host.credential }),
    other.code
  );

  yield* check(
    Schema.is(Schema.Literal("Expired"))(invalid.body),
    "Accepted wrong room credential"
  );

  const otherDisplay = yield* open(origin, other);
  const otherLobby = yield* otherDisplay.board();
  yield* otherDisplay.send(
    Command.cases.Leave.make({
      campaign: otherLobby.campaign,
      version: 1,
      id: "close-other",
    })
  );
  yield* check(
    Schema.is(Schema.Literal("Left"))((yield* otherDisplay.receipt).outcome),
    "Wrong-actor attempt consumed the second room ticket"
  );

  const base = { campaign: lobby.campaign, version: 1 as const };

  const overflow = yield* post(origin, join("Nine"), code);
  yield* check(
    Schema.is(Schema.Literal("Room full"))(overflow.body),
    "Accepted a ninth player"
  );

  const start = Command.cases.StartCampaign.make({ ...base, id: "start" });
  yield* a.send(start);
  yield* check(
    Schema.is(Schema.Literal("Wrong role"))((yield* a.receipt).outcome),
    "Phone started campaign"
  );
  yield* display.send(start);
  const countdown = yield* display.board((s) => s.start > 0);
  yield* check(
    countdown.slots.length + countdown.tiles.length === 0,
    "Countdown leaked puzzle"
  );
  const playing = yield* a.board((s) => isPlaying(s.phase));
  const initial = yield* display.board((s) => isPlaying(s.phase));
  yield* check(
    initial.slots.every((slot) => (slot.word ?? "") === "" && !slot.points),
    "Unsolved answer visible to host"
  );
  const rack = sorted(playing.tiles.map((t) => t.face));

  const matches = catalog.filter(
    (p) => p.level === 1 && sorted(p.tiles.map((t) => t.face)) === rack
  );

  yield* check(matches.length === 1, `Ambiguous level 1 rack ${rack}`);
  const [puzzle] = matches;
  const word = puzzle?.answers[0];

  if (!puzzle || word === undefined || word === "") {
    return yield* failed("Unexpected rack");
  }

  yield* check(
    playing.slots.every((slot) => (slot.word ?? "") === "" && !slot.points),
    "Unsolved answer visible"
  );

  const guess = (candidate: string, id: string) =>
    Command.cases.SubmitGuess.make({
      ...base,
      round: playing.round,
      word: candidate,
      id,
    });

  const race = guess(word, "race");
  yield* Effect.forEach(phones, (peer) => peer.send(race), {
    concurrency: 8,
    discard: true,
  });
  yield* a.close;
  const recovered = yield* resume(origin, first);
  yield* recovered.send(race);
  const once = yield* recovered.receipt;

  const responses = yield* Effect.forEach(
    [b, ...others],
    (peer) => peer.receipt,
    {
      concurrency: 7,
    }
  );

  const replies = [once, ...responses];
  yield* check(
    replies.filter((reply) => reply.points > 0).length === 1 &&
      replies.reduce((sum, reply) => sum + reply.points, 0) === points(word) &&
      replies.every(
        (reply) => reply.finder === once.finder && reply.id === race.id
      ),
    "Eight racing phones disagreed on the award"
  );
  const scored = yield* display.board((s) => s.score > 0);
  const transferred = yield* resume(origin, second);
  const matching = yield* transferred.board((s) => s.score > 0);
  yield* check(
    scored.score === points(word) &&
      matching.score === scored.score &&
      Equal.equals(matching.slots, scored.slots) &&
      scored.slots.filter((s) => (s.finder ?? "") !== "").length === 1 &&
      once.finder === scored.slots.find((s) => (s.finder ?? "") !== "")?.finder,
    "Simultaneous guesses diverged"
  );
  yield* Console.log(
    "Eight phones credited one discovery across reconnect. Restarting workerd."
  );
  yield* restart;
  const restored = yield* resume(origin, host);
  const active = yield* resume(origin, first);
  const rejoined = yield* resume(origin, second);

  const saved = yield* restored.board(
    (s) => s.players.filter((p) => p.online).length === 2
  );

  yield* check(
    saved.end === playing.end &&
      saved.score === scored.score &&
      saved.round === playing.round,
    "Lost deadline or score"
  );
  yield* active.send(race);
  const again = yield* active.receipt;
  yield* check(Equal.equals(again, once), "Lost original receipt");
  yield* active.send(guess("XXX", "race"));
  yield* check(
    Schema.is(Schema.Literal("Conflict"))((yield* active.receipt).outcome),
    "Reused command id"
  );

  for (const [index, candidate] of puzzle.answers.slice(1).entries()) {
    const player = index % 2 ? active : rejoined;
    yield* player.send(guess(candidate, candidate));
    yield* check(
      (yield* player.receipt).points === points(candidate),
      "Wrong award"
    );
  }

  const result = yield* restored.board(
    (s) =>
      s.slots.every((slot) => (slot.finder ?? "") !== "") && s.slots.length > 0
  );

  yield* check(
    Schema.is(Schema.Literal("Results"))(result.phase) &&
      result.score === puzzle.answers.reduce((sum, w) => sum + points(w), 0),
    "Perfect round did not finish"
  );
  yield* restored.send(Command.cases.Leave.make({ ...base, id: "leave" }));
  yield* check(
    Schema.is(Schema.Literal("Left"))((yield* restored.receipt).outcome),
    "Leave not acknowledged"
  );

  return yield* Console.log(
    "Restored both seats and deadline, replayed receipt and completed a perfect round"
  );
});

export const verifyGame = <E, R>(
  origin: string,
  restart: Effect.Effect<void, E, R>
) =>
  run(origin, restart).pipe(
    Effect.scoped,
    Effect.provide(
      Layer.merge(FetchHttpClient.layer, BunSocket.layerWebSocketConstructor)
    ),
    Effect.timeout("100 seconds")
  );
