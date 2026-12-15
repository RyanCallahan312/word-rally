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
  Layer,
  Order,
  Queue,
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

const post = Effect.fn("Integration.admit")(function* post(
  origin: string,
  body: AdmissionData,
  code?: string
) {
  const path = code ? `/api/rooms/${code}/admissions` : "/api/rooms";

  const request = yield* HttpClientRequest.post(origin + path, {
    headers: { origin },
  }).pipe(HttpClientRequest.bodyJson(body));

  return yield* HttpClient.execute(request).pipe(
    Effect.flatMap(HttpClientResponse.schemaBodyJson(AdmissionResponse))
  );
});

const admit = Effect.fnUntraced(function* admit(
  origin: string,
  body: AdmissionData,
  code?: string
) {
  const response = yield* post(origin, body, code);

  if (!Schema.is(Connection)(response)) {
    return yield* failed(response);
  }

  return response;
});

const open = Effect.fn("Integration.open")(function* open(
  origin: string,
  grant: ConnectionData,
  authenticate = true
) {
  const url = new URL(grant.url, origin.replace("http", "ws"));

  const socket = yield* Socket.makeWebSocket(
    url.href,
    grant.protocols.length
      ? { protocols: [...grant.protocols] }
      : { headers: { origin } }
  );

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

  if (authenticate) {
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
  authenticate = true
) {
  const peer = yield* open(origin, grant, authenticate);
  yield* peer.receive.pipe(
    Effect.flip,
    Effect.filterOrFail(Socket.isSocketError, () =>
      failed("An unadmitted socket saw a frame")
    )
  );
});

const join = (name: string) => Admission.cases.Join.make({ name });

const run = Effect.fn("Integration.run")(function* run<E, R>(
  direct: string,
  relay: string,
  restart: Effect.Effect<void, E, R>
) {
  const host = yield* admit(direct, Admission.cases.Create.make({}));
  const { code } = host;
  const display = yield* open(direct, host);
  const lobby = yield* display.board();

  const first = yield* admit(direct, join("June"), code);
  const second = yield* admit(relay, join("Jay"), code);
  yield* check(
    !second.protocols.length && second.url.startsWith("/api/"),
    "Relay leaked a gateway grant"
  );
  const a = yield* open(direct, first);
  const b = yield* open(relay, second);
  yield* b.board();
  yield* display.board((s) => s.players.length === 2);
  yield* Console.log("Lobby reached over direct and relayed sockets");
  yield* reject(direct, first);
  yield* reject(direct, host, false);
  const other = yield* admit(direct, Admission.cases.Create.make({}));
  yield* reject(direct, { ...other, ticket: host.ticket });
  yield* reject(direct, { ...other, protocols: host.protocols });

  const invalid = yield* post(
    direct,
    Admission.cases.Resume.make({ credential: host.credential }),
    other.code
  );

  yield* check(
    Schema.is(Schema.Literal("Expired"))(invalid),
    "Accepted wrong room credential"
  );

  const otherDisplay = yield* open(direct, other);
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

  const others = yield* Effect.forEach(
    ["Mae", "Ray", "Nico", "Lex", "Ava", "Lee"],
    (name, index) => {
      const origin = index % 2 ? direct : relay;

      return admit(origin, join(name), code).pipe(
        Effect.flatMap((grant) => open(origin, grant))
      );
    },
    { concurrency: 6 }
  );

  const phones = [a, b, ...others];
  yield* display.board((s) => s.players.filter((p) => p.online).length === 8);
  const overflow = yield* post(relay, join("Nine"), code);
  yield* check(
    Schema.is(Schema.Literal("Room full"))(overflow),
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
    initial.slots.every((slot) => !slot.word && !slot.points),
    "Unsolved answer visible to host"
  );
  const rack = sorted(playing.tiles.map((t) => t.face));

  const matches = catalog.filter(
    (p) => p.level === 1 && sorted(p.tiles.map((t) => t.face)) === rack
  );

  yield* check(matches.length === 1, `Ambiguous level 1 rack ${rack}`);
  const [puzzle] = matches;
  const word = puzzle?.answers[0];

  if (!puzzle || !word) {
    return yield* failed("Unexpected rack");
  }

  yield* check(
    playing.slots.every((slot) => !slot.word && !slot.points),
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
  const recovered = yield* resume(direct, first);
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
  const transferred = yield* resume(relay, second);
  const matching = yield* transferred.board((s) => s.score > 0);
  yield* check(
    scored.score === points(word) &&
      matching.score === scored.score &&
      scored.slots.filter((s) => s.finder).length === 1 &&
      once.finder === scored.slots.find((s) => s.finder)?.finder,
    "Simultaneous guesses diverged"
  );
  yield* Console.log(
    "Eight phones credited one discovery across reconnect. Restarting the runner."
  );
  yield* restart;
  const restored = yield* resume(direct, host);
  const active = yield* resume(relay, first);
  const rejoined = yield* resume(direct, second);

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
  yield* check(
    again.revision === once.revision && again.outcome === once.outcome,
    "Lost original receipt"
  );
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
    (s) => s.slots.every((slot) => slot.finder) && s.slots.length > 0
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
  yield* Console.log(
    "Restored both seats and deadline, replayed receipt and completed a perfect round"
  );
});

export const verifyGame = <E, R>(
  direct: string,
  relay: string,
  restart: Effect.Effect<void, E, R>
) =>
  run(direct, relay, restart).pipe(
    Effect.scoped,
    Effect.provide(
      Layer.merge(FetchHttpClient.layer, BunSocket.layerWebSocketConstructor)
    ),
    Effect.timeout("100 seconds")
  );
