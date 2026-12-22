/**
 * This oracle owns admission, seat lifetime and delivery in src/room/admission.ts
 * and src/room/session.ts. It checks request at settlement, Frames at each delivery
 * and close, and Send at the socket, where a queued guess may already be late.
 *
 * ```ts
 * request(client, restore, none) // → Expired without a POST
 * request(client, join, saved) // → Resume, retryable on a temporary refusal
 * watch(join) // → Connecting, then only increasing board revisions per socket
 * send({ action: guess }) // → Round closed at the server deadline
 * canResume("ABCD") // → false when the owning peer is displaced
 * ```
 *
 * Why can one phone close twice, with different consequences? A ticket buys
 * one socket. A seat survives a lost socket and buys another ticket, but a
 * displaced socket loses its seat. Another watch may already own a new grant
 * for the very same code by the time the displacement arrives.
 *
 * For every entry, the seat chooses the POST and whether a temporary failure
 * can be retried. A preflight consumes that same request budget, never a second
 * POST. The wire matrix crosses every refusal with every entry and seat, checking
 * both the callback path and the actual body and observing the 20 s boundary.
 *
 * For each socket, snapshots have a high-water mark; receipts are independent.
 * A guess needs the current campaign, round and unexpired Playing interval at
 * write time. A close releases its own writer and only its own displaced seat.
 * A generated timeline advances a local clock, changes boards and sends commands.
 * An independent ledger compares frames, writes, resumability and storage.
 *
 * A pending Leave still locks the writer. Only transport ambiguity retains
 * its grant: a 4001 close revokes it as surely as an explicit Left.
 *
 * Every reconnect requires another admission after 500, 1000, 2000, 4000,
 * then 6000 ms per failure. A delivered board resets the sequence. Exhaustion
 * after thirty minutes ends the watch but keeps the seat. The ledger records
 * each request time, credential and ticket, even with storage denied.
 *
 * Limits: path-only preflight cannot authenticate a different body at the same
 * URL. A stale Expired is below the snapshot watermark; whether it should
 * override a newer live board is unspecified. No real network or browser.
 */

import { differs, oracleProperty, pass, scheduleFrom } from "@tanstack/oracles";
import type { Observation } from "@tanstack/oracles";
import {
  Admission,
  Admit,
  Code,
  Command,
  Receipt,
  Snapshot,
  messageJson,
} from "@word-rally/core/protocol";
import type { FailureData, MessageData } from "@word-rally/core/protocol";
import {
  Clock,
  Effect,
  Fiber,
  Layer,
  Option,
  Predicate,
  Schema,
  Stream,
} from "effect";
import {
  HttpClient,
  HttpClientError,
  HttpClientRequest,
  HttpClientResponse,
} from "effect/http";
import { KeyValueStore } from "effect/persistence";
import { Socket } from "effect/socket";
import { TestClock } from "effect/testing";
import { Query } from "effect/ui";
import * as fc from "fast-check";

import type { RequestData } from "#room/admission";

import { loadSubject } from "./load-subject.ts";

const sessionModule = await loadSubject(import("#room/session"));
const admissionModule = await loadSubject(import("#room/admission"));

const origin = "https://game.test";
const code = Code.make("ABCD");
const previous = Code.make("ZYXW");
const lost = "Could not reach the room";
const storageKey = "word-rally.room.v1";
const seat = { code: previous, credential: "saved" };

const grant = (ticket: string, room = code) => ({
  code: room,
  ticket,
  player: "June",
  credential: `seat-${ticket}`,
  url: `/api/rooms/${room}/socket`,
  protocols: ["game"],
});

// The wire vocabulary is deliberately independent of the production failure classifier.
const refusals = [
  "Try again",
  "Too many attempts",
  "Expired",
  "Unknown room",
  "Room full",
  "Name taken",
  "Already playing",
  "Invalid input",
  "Unauthorized",
  "Room exists",
] as const satisfies readonly FailureData[];

const outcomes = [
  ...refusals,
  "grant",
  "invalid",
  "non-JSON",
  "error grant",
  "transport",
  "timeout",
] as const;

const early = ["absent", "hit", "mismatch", "reject", "timeout"] as const;

const Launch = Schema.TaggedUnion({
  Host: { index: Schema.Int },
  Join: { index: Schema.Int, code: Code, name: Schema.String },
  Restore: {},
});

const entries = {
  Host: Launch.cases.Host.make({ index: 2 }),
  Join: Launch.cases.Join.make({ index: 1, code, name: "June" }),
  Restore: Launch.cases.Restore.make({}),
};

const matrix = (["Join", "Host", "Restore"] as const).flatMap((entry) =>
  [false, true].flatMap((saved) =>
    early.flatMap((preflight) =>
      outcomes.flatMap((outcome) => {
        let statusesToTry = [400, 401, 404, 409, 429, 500];

        if (outcome === "grant" || outcome === "invalid") {
          statusesToTry = [200];
        } else if (
          outcome === "transport" ||
          outcome === "timeout" ||
          preflight === "reject" ||
          preflight === "timeout" ||
          (!saved && entry === "Restore")
        ) {
          statusesToTry = [409];
        }

        return statusesToTry.map((status) => ({
          entry,
          saved,
          preflight,
          outcome,
          status,
        }));
      })
    )
  )
);

type AdmissionCase = (typeof matrix)[number];

const admissionLaw = "one admission budget";

const bodyOf = (req: HttpClientRequest.HttpClientRequest) =>
  Predicate.isTagged(req.body, "Uint8Array")
    ? Schema.decodeSync(Schema.fromJsonString(Schema.Json))(
        new TextDecoder().decode(req.body.body)
      )
    : null;

const transportFailure = (req: HttpClientRequest.HttpClientRequest) =>
  Effect.fail(
    new HttpClientError.HttpClientError({
      reason: new HttpClientError.TransportError({ request: req }),
    })
  );

// The path from the entry may differ from the saved seat's path.
const admissionModel = ({
  entry,
  saved,
  preflight,
  outcome,
}: AdmissionCase) => {
  if (!saved && entry === "Restore") {
    return {
      paths: [],
      posts: [],
      pending: false,
      result: { reason: "Expired", retryable: false },
    };
  }

  const freshPath =
    entry === "Host" ? "/api/rooms" : "/api/rooms/ABCD/admissions";

  const path = saved ? "/api/rooms/ZYXW/admissions" : freshPath;

  const fresh =
    entry === "Host"
      ? Admission.cases.Create.make({})
      : Admission.cases.Join.make({ name: "June" });

  const body = saved
    ? Admission.cases.Resume.make({ credential: "saved" })
    : fresh;

  const earlyResult = preflight === "reject" ? "transport" : outcome;
  const answer = preflight === "timeout" ? "timeout" : earlyResult;

  const unavailable = [
    "timeout",
    "transport",
    "invalid",
    "non-JSON",
    "error grant",
  ].includes(answer);

  return {
    paths: preflight === "absent" ? [] : [path],
    posts:
      preflight === "absent" || preflight === "mismatch"
        ? [{ method: "POST", url: origin + path, body }]
        : [],
    pending: answer === "timeout",
    result:
      answer === "grant"
        ? grant("ticket", saved ? previous : code)
        : {
            reason: unavailable ? lost : answer,
            retryable:
              saved &&
              (unavailable ||
                answer === "Try again" ||
                answer === "Too many attempts"),
          },
  };
};

// One event-loop turn drains Response.json and already-settled Promise callbacks;
// only TestClock moves the deadline. An outstanding fiber is scoped to the history.
const drain = Effect.tryPromise({
  try: async () => {
    const scheduler = scheduleFrom([]);
    const sentinel = scheduler.schedule(undefined);
    await scheduler.waitOne();
    await sentinel;
  },
  catch: String,
});

const runAdmission = async ({
  entry,
  saved,
  preflight,
  outcome,
  status,
}: AdmissionCase) => {
  const { Entry, Seat, request } = admissionModule();

  return await Effect.gen(function* admission() {
    const paths: string[] = [];
    const posts: unknown[] = [];

    const reply = () => {
      if (outcome === "non-JSON") {
        return new Response("not JSON", { status });
      }

      if (outcome === "grant" || outcome === "error grant") {
        return Response.json(grant("ticket", saved ? previous : code), {
          status,
        });
      }

      if (outcome === "invalid") {
        return Response.json({ bad: true });
      }

      return Response.json(outcome, { status });
    };

    const client = HttpClient.make((req, url) => {
      posts.push({ method: req.method, url: url.href, body: bodyOf(req) });

      if (outcome === "transport") {
        return transportFailure(req);
      }

      return outcome === "timeout"
        ? Effect.never
        : Effect.succeed(HttpClientResponse.fromWeb(req, reply()));
    }).pipe(HttpClient.mapRequest(HttpClientRequest.prependUrl(origin)));

    const held = scheduleFrom([]);

    const callback = (path: string): Promise<Response> | undefined => {
      paths.push(path);

      if (preflight === "mismatch") {
        return undefined;
      }

      if (
        preflight === "timeout" ||
        (preflight === "hit" && outcome === "timeout")
      ) {
        return held.schedule(reply());
      }

      return preflight === "reject" || outcome === "transport"
        ? Promise.reject(new Error("refused"))
        : Promise.resolve(reply());
    };

    const task = yield* request(
      client,
      yield* Schema.decodeEffect(Entry, { onExcessProperty: "error" })(
        entries[entry]
      ),
      saved ? Option.some(Seat.make(seat)) : Option.none(),
      preflight === "absent" ? undefined : callback
    ).pipe(
      Effect.match({
        onSuccess: (value) => value,
        onFailure: ({ reason, retryable }) => ({ reason, retryable }),
      }),
      Effect.forkChild({ startImmediately: true })
    );

    yield* drain;

    if (!task.pollUnsafe()) {
      yield* TestClock.adjust(19_999);
    }

    const pending = !task.pollUnsafe();

    if (pending) {
      yield* TestClock.adjust(1);
    }

    const result = task.pollUnsafe()
      ? yield* Fiber.join(task)
      : "still pending";

    yield* Effect.tryPromise({ try: held.waitIdle, catch: String });

    return { paths, posts, pending, result };
  }).pipe(Effect.provide(TestClock.layer()), Effect.runPromise);
};

const record =
  <P, A>(run: (plan: P) => Promise<A>) =>
  async (
    plan: P,
    observe: (checkpoint: string, value: Observation["value"]) => void
  ) => {
    try {
      const result = await run(plan);
      observe("settled", result);
    } catch (error) {
      if (Predicate.isError(error) && error.name === "OracleDataError") {
        throw error;
      }

      observe("error", String(error));
    }
  };

const checkValue =
  (law: string) =>
  (
    _plan: Observation["value"],
    trace: readonly Observation[],
    expected: Observation["value"]
  ) =>
    differs(
      "settled",
      law,
      trace.map((item) => item.value),
      [expected]
    ) ?? pass;

oracleProperty({
  id: "room-admission",
  owns: ["src/room/admission.ts"],
  law: {
    statement:
      "For every entry and seat, one admission settles within 20 s and only a saved seat can retry a transient refusal or unavailable transport.",
    authority:
      "protocol/wire.ts Admission and Failure; session.integration.test.ts admission timeout and temporary restore.",
    limits:
      "The callback owns path matching. Different request bodies for the same preflight path cannot be distinguished by this API.",
  },
  histories: {
    enumerated: matrix,
    states: [
      "hit",
      "mismatch",
      "reject",
      "timeout",
      "fresh temporary",
      "error grant",
      "non-JSON",
      "restore missing",
    ],
    measured: ["saved"],
  },
  label: ({ entry, saved, preflight, outcome, status }) =>
    `${entry} ${saved ? "saved" : "fresh"} ${preflight} ${outcome} ${status}`,
  model: admissionModel,
  reached: ({ entry, saved, preflight, outcome }) => {
    if (entry === "Restore" && !saved) {
      return ["restore missing"];
    }

    const seen: string[] = [];

    if (preflight !== "absent") {
      seen.push(preflight);
    }

    if (
      preflight !== "timeout" &&
      preflight !== "reject" &&
      (outcome === "non-JSON" || outcome === "error grant")
    ) {
      seen.push(outcome);
    }

    if (saved) {
      seen.push("saved");
    }

    if (
      !saved &&
      preflight === "absent" &&
      (outcome === "Try again" || outcome === "Too many attempts")
    ) {
      seen.push("fresh temporary");
    }

    return seen;
  },
  driver: record(runAdmission),
  check: checkValue(admissionLaw),
  calibrations: [
    {
      name: "retry fresh join",
      law: admissionLaw,
      history: { enumerated: 0 },
      corrupt: (trace) =>
        trace.map(({ checkpoint, value }) => ({
          checkpoint,
          value: {
            ...Schema.decodeUnknownSync(
              Schema.Record(Schema.String, Schema.Unknown)
            )(value),
            result: { reason: "Try again", retryable: true },
          },
        })),
    },
  ],
});

// The platform exposes only the public HTTP, WebSocket and storage seams.
// The callbacks capture bytes on the wire, not the Session's writer or its refs.
const decodeJson = Schema.decodeSync(Schema.fromJsonString(Schema.Json));

class Peer extends EventTarget implements Socket.WebSocketLike {
  readyState = 1;
  readonly writes: unknown[] = [];
  readonly releases: number[] = [];

  send(data: string | Uint8Array) {
    this.writes.push(
      decodeJson(
        Schema.is(Schema.String)(data) ? data : new TextDecoder().decode(data)
      )
    );
  }

  close(status = 1000) {
    this.releases.push(status);
  }

  disconnect(codeValue: number) {
    this.dispatchEvent(Object.assign(new Event("close"), { code: codeValue }));
  }

  receive(message: MessageData) {
    this.dispatchEvent(
      new MessageEvent("message", {
        data: Schema.encodeSync(messageJson)(message),
      })
    );
  }
}

const outages = ["transport", "Try again", "Too many attempts"] as const;

type Outage = (typeof outages)[number];

const platform = async (
  denied: boolean,
  failures: ReadonlySet<number>,
  restoring = false,
  opening: Bursts["opening"] = "connected",
  outage: Outage = "transport"
) => {
  const { Frames, Send, Signal, canResume, preloadLink, services } =
    sessionModule();

  await preloadLink();
  const saved = new Map<string, string>();

  if (restoring) {
    saved.set(storageKey, JSON.stringify(seat));
  }

  const storage: Storage = {
    get length() {
      return saved.size;
    },
    key: (index) => [...saved.keys()][index] ?? null,
    clear: () => {
      saved.clear();
    },
    getItem: (key) => {
      if (denied) {
        throw new DOMException("denied", "SecurityError");
      }

      return saved.get(key) ?? null;
    },
    setItem: (key, value) => {
      if (denied) {
        throw new DOMException("denied", "SecurityError");
      }

      saved.set(key, value);
    },
    removeItem: (key) => {
      saved.delete(key);
    },
  };

  const peers: Peer[] = [];
  const attempts: { at: number; body: ReturnType<typeof bodyOf> }[] = [];
  const sockets: unknown[] = [];

  const http = HttpClient.make((req) =>
    Effect.gen(function* admit() {
      const index = attempts.length;
      attempts.push({ at: yield* Clock.currentTimeMillis, body: bodyOf(req) });

      if (failures.has(index)) {
        if (outage !== "transport") {
          return HttpClientResponse.fromWeb(
            req,
            Response.json(outage, { status: 409 })
          );
        }

        return yield* transportFailure(req);
      }

      return HttpClientResponse.fromWeb(
        req,
        Response.json(grant(String(index)))
      );
    })
  );

  const layer = services(origin).pipe(
    Layer.provide([
      KeyValueStore.layerStorage(() => storage),
      Layer.succeed(HttpClient.HttpClient, http),
      Layer.succeed(Socket.WebSocketConstructor, (url, protocols) => {
        const first = attempts.length === 1;

        if (first && opening === "refused") {
          throw new DOMException("Socket refused", "SecurityError");
        }

        const peer = new Peer();

        if (first && opening === "silent") {
          peer.readyState = 0;
        }

        peers.push(peer);
        sockets.push({ url, protocols });

        return peer;
      }),
    ])
  );

  const status = Effect.gen(function* status() {
    const stored = saved.get(storageKey);

    return {
      resume: yield* canResume(""),
      matches: yield* canResume(code),
      previous: yield* canResume(previous),
      stored: stored === undefined || stored === "" ? null : decodeJson(stored),
      attempts,
      sockets,
      writes: peers.map((peer) => peer.writes),
      releases: peers.map((peer) => [...peer.releases]),
    };
  });

  const checkpoint = Effect.gen(function* checkpoint() {
    const {
      resume,
      matches,
      previous: prior,
      stored,
      releases,
    } = yield* status;

    return { resume, matches, previous: prior, stored, releases };
  });

  const subscribe = Effect.fnUntraced(function* listen(
    entry: RequestData,
    frames: unknown[]
  ) {
    const watch = yield* Frames;

    const valid = Schema.is(Frames.success);

    return yield* watch(
      yield* Schema.decodeEffect(Frames.args, { onExcessProperty: "error" })(
        entry
      )
    ).pipe(
      Stream.runForEach((signal) =>
        Effect.sync(() => {
          if (!valid(signal)) {
            frames.push({ error: "Invalid session signal" });

            return;
          }

          frames.push(
            Signal.match(signal, {
              Connecting: () => "connecting",
              Board: ({ board, time, code: roomCode, player }) => ({
                revision: board.revision,
                phase: board.phase,
                round: board.round,
                time,
                code: roomCode,
                player,
              }),
              Answer: ({ receipt }) => ({
                answer: receipt.id,
                revision: receipt.revision,
              }),
              End: ({ reason }) => ({ end: reason }),
            })
          );
        })
      ),
      Effect.forkScoped({ startImmediately: true })
    );
  });

  return { layer, peers, status, checkpoint, subscribe, Send };
};

const socketInfo = {
  url: "wss://game.test/api/rooms/ABCD/socket",
  protocols: ["game"],
};

const hello = (index: number) => Admit.make({ ticket: String(index) });
const joinBody = Admission.cases.Join.make({ name: "June" });
const displaced = "Seat opened elsewhere";
const closed = "Round closed";
const sessionLaw = "socket watermark and writer";

// Zero is the first legal revision. A receipt may have ANY revision; in
// particular, it can be ahead of a board which still has to be delivered.
const update = fc.record({
  revision: fc.integer({ min: 0, max: 8 }),
  phase: fc.constantFrom("Lobby", "Playing", "Results", "Answer", "Expired"),
  round: fc.constantFrom("day.1", "day.2"),
  span: fc.integer({ min: 1, max: 500 }),
  delay: fc.integer({ min: 0, max: 501 }),
  write: fc.constantFrom("current", "old campaign", "old round"),
});

const timeline = fc.record({
  denied: fc.boolean(),
  end: fc.constantFrom("late close", "displaced", "cancel"),
  updates: fc.array(update, { maxLength: 10 }),
});

type Timeline = typeof timeline extends fc.Arbitrary<infer T> ? T : never;

type Update = Timeline["updates"][number];

const guess = (id: string, round: string, campaign = "day") =>
  Command.cases.SubmitGuess.make({ id, round, campaign, word: "AGE" });

const actionAt = (step: Update, index: number) =>
  guess(
    String(index),
    step.write === "old round" ? "past" : step.round,
    step.write === "old campaign" ? "past" : "day"
  );

const frameAt = (step: Update, index: number) => {
  if (step.phase === "Answer") {
    return Receipt.make({
      id: String(index),
      revision: step.revision,
      outcome: "OK",
      points: 0,
      finder: null,
    });
  }

  return Snapshot.make({
    phase: step.phase,
    revision: step.revision,
    campaign: "day",
    round: step.round,
    level: 1,
    now: 9000,
    start: 8000,
    end: 9000 + step.span,
    players: [],
    tiles: [],
    slots: [],
    decoys: 0,
    target: 2,
    score: 0,
    total: 0,
  });
};

const statuses = (current: number | null, denied: boolean) => ({
  resume: current !== null,
  matches: current !== null,
  previous: false,
  stored:
    current === null || denied ? null : { code, credential: `seat-${current}` },
});

// A prefix maximum, not a receipt cursor. An outdated snapshot contributes
// neither a new deadline nor a new round. A second watch starts a new ledger.
const rejected = (
  step: Update,
  latest: { round: string; playing: boolean; deadline: number },
  now: number
) =>
  step.write !== "current" ||
  step.round !== latest.round ||
  !latest.playing ||
  now >= latest.deadline;

const afterUpdate = (ended: boolean, denied: boolean) => ({
  ...statuses(ended ? null : 0, denied),
  releases: [ended ? [1000] : []],
});

const ledger = ({ updates, end, denied }: Timeline) => {
  const frames: unknown[] = ["connecting"];
  const writes: unknown[][] = [[hello(0)]];
  const replies: unknown[] = [];
  const attempts = [{ at: 0, body: joinBody }];
  const sockets = [socketInfo];
  const releases = [[1000]];
  let now = 0;

  let latest:
    | { revision: number; round: string; deadline: number; playing: boolean }
    | undefined;

  let ended = false;
  const transitions: unknown[] = [];

  for (const [index, step] of updates.entries()) {
    if (!ended && step.phase === "Answer") {
      if (latest) {
        frames.push({ answer: String(index), revision: step.revision });
      }
    } else if (!ended && step.revision > (latest?.revision ?? -1)) {
      if (step.phase === "Expired") {
        ended = true;
        frames.push({ end: "Room closed" });
      } else {
        latest = {
          revision: step.revision,
          round: step.round,
          deadline: now + step.span,
          playing: step.phase === "Playing",
        };
        frames.push({
          revision: step.revision,
          phase: step.phase,
          round: step.round,
          time: now,
          code,
          player: "June",
        });
      }
    }

    transitions.push(afterUpdate(ended, denied));
    now += step.delay;
    const action = actionAt(step, index);
    const id = String(index);

    if (!latest || ended) {
      replies.push({ id, ok: false, reason: lost });
    } else if (rejected(step, latest, now)) {
      replies.push({ id, ok: false, reason: closed });
    } else {
      replies.push({ id, ok: true });
      writes[0]?.push(action);
    }
  }

  let current: number | null = ended ? null : 0;

  if (end === "late close") {
    frames.push("connecting", {
      revision: 0,
      phase: "Playing",
      round: "day.1",
      time: now,
      code,
      player: "June",
    });
    attempts.push({ at: now, body: joinBody });
    sockets.push(socketInfo);
    releases.push([1000]);
    current = 1;
  }

  if (!ended && end !== "cancel") {
    frames.push({ end: displaced });

    if (end === "displaced") {
      current = null;
    }
  }

  const beforeReleases = [[1000]];

  if (end === "late close") {
    beforeReleases.push([]);
    replies.push({ id: "after", ok: true });
    writes.push([hello(1), guess("after", "day.1")]);
  } else {
    replies.push({ id: "after", ok: false, reason: lost });
  }

  return {
    transitions,
    beforeCleanup: {
      ...statuses(current, denied),
      releases: beforeReleases,
    },
    frames,
    replies,
    attempts,
    sockets,
    writes,
    releases,
    ...statuses(current, denied),
  };
};

const live: Update = {
  phase: "Playing",
  revision: 0,
  round: "day.1",
  span: 100,
  delay: 99,
  write: "current",
};

const runTimeline = async ({ updates, end, denied }: Timeline) => {
  const { layer, peers, status, checkpoint, subscribe, Send } = await platform(
    denied,
    new Set()
  );

  return await Effect.runPromise(
    Effect.gen(function* play() {
      const frames: unknown[] = [];
      const replies: unknown[] = [];

      const write = Effect.fnUntraced(function* write(
        action: ReturnType<typeof guess>
      ) {
        const args = { action };

        // The command codec must admit the complete action on its way to
        // the writer. A loose guard also accepts an empty argument schema.
        yield* Schema.decodeEffect(Schema.toType(Send.args), {
          onExcessProperty: "error",
        })(args);

        const reply = yield* Schema.decodeEffect(Send.success, {
          onExcessProperty: "error",
        })(yield* Send.make(args).effect);

        if (reply.ok) {
          replies.push({ id: reply.id, ok: reply.ok });
        } else {
          replies.push({ id: reply.id, ok: reply.ok, reason: reply.reason });
        }
      });

      const transitions: unknown[] = [];
      const first = yield* subscribe(entries.Join, frames);
      yield* drain;

      for (const [index, step] of updates.entries()) {
        peers[0]?.receive(frameAt(step, index));
        yield* drain;
        transitions.push(yield* checkpoint);
        yield* TestClock.adjust(step.delay);
        yield* write(actionAt(step, index));
      }

      let beforeCleanup;

      if (end === "late close") {
        const second = yield* subscribe({ ...entries.Join, index: 2 }, frames);

        yield* drain;
        peers[1]?.receive(frameAt(live, 0));
        yield* drain;
        peers[0]?.disconnect(4001);
        yield* drain;
        yield* write(guess("after", "day.1"));
        beforeCleanup = yield* checkpoint;
        yield* Fiber.interrupt(second);
      } else {
        if (end === "displaced") {
          peers[0]?.disconnect(4001);
          yield* drain;
        }

        // Only explicit cancellation uses interrupt as the event itself.
        if (
          end === "cancel" &&
          !frames.some((frame) => Predicate.hasProperty(frame, "end"))
        ) {
          yield* Fiber.interrupt(first);
        }

        yield* write(guess("after", "day.1"));
        beforeCleanup = yield* checkpoint;
        yield* Fiber.interrupt(first);
      }

      return {
        transitions,
        beforeCleanup,
        frames,
        replies,
        ...(yield* status),
      };
    }).pipe(
      Effect.scoped,
      Effect.provide([layer, Query.layer(), TestClock.layer()])
    )
  );
};

const script = (name: string, end: Timeline["end"], ...updates: Update[]) => ({
  name,
  enters: [name],
  build: (base: Timeline): Timeline => {
    const highest = Math.max(...updates.map((step) => step.revision));
    const offset = Math.min(8 - highest, base.updates[0]?.revision ?? 0);
    const round = base.updates[0]?.round ?? live.round;

    return {
      denied: base.denied,
      end,
      updates: updates.map((step) => ({
        ...step,
        round,
        revision: step.revision + offset,
      })),
    };
  },
});

const stale = { ...live, phase: "Expired" } as const;
const newer = { ...live, revision: 2 };

oracleProperty({
  id: "room-watch",
  owns: ["src/room/session.ts"],
  law: {
    statement:
      "Only increasing snapshots replace the board; each write needs the current live round and its exact deadline, and a late displacement cannot evict a new grant.",
    authority:
      "session.integration.test.ts repeated revision, deadline at write, displacement and late-close cases; session.ts ownership invariant.",
    limits:
      "At most ten inbound frames per first watch. Stale Expired follows ordinary monotonicity; a terminal override is unspecified. Two watches, serial writes, no concurrent network callback scheduling.",
  },
  histories: {
    arbitrary: timeline,
    runs: 25,
    fixedSeeds: [42],
    states: [
      "deadline",
      "stale expiry",
      "new expiry",
      "late close",
      "displaced",
      "wrong identity",
      "receipt",
    ],
    measured: ["storage denied"],
    constructed: [
      script("deadline", "cancel", live, { ...newer, delay: 100 }),
      script("stale expiry", "cancel", newer, stale, {
        ...newer,
        phase: "Lobby",
      }),
      script("new expiry", "cancel", live, { ...stale, revision: 1 }, newer),
      script("late close", "late close", live),
      script("displaced", "displaced", live),
      script(
        "wrong identity",
        "cancel",
        { ...live, write: "old round" },
        { ...newer, write: "old campaign" }
      ),
      script(
        "receipt",
        "cancel",
        live,
        { ...live, phase: "Answer", revision: 8 },
        newer
      ),
    ],
  },
  model: ledger,
  reached: ({ updates, end, denied }) => {
    const seen = new Set<string>();
    let watermark = -1;

    if (denied) {
      seen.add("storage denied");
    }

    for (const step of updates) {
      if (step.phase === "Answer") {
        if (watermark >= 0) {
          seen.add("receipt");
        }

        continue;
      }

      if (step.phase === "Expired") {
        if (step.revision > watermark) {
          seen.add("new expiry");
          break;
        }

        seen.add("stale expiry");
      }

      if (step.revision > watermark && step.phase === "Playing") {
        if (step.delay === step.span) {
          seen.add("deadline");
        }

        if (step.write !== "current") {
          seen.add("wrong identity");
        }
      }

      watermark = Math.max(step.revision, watermark);
    }

    if (!seen.has("new expiry") && end !== "cancel") {
      seen.add(end);
    }

    return seen;
  },
  driver: record(runTimeline),
  check: checkValue(sessionLaw),
  calibrations: [
    {
      name: "lost replacement seat",
      law: sessionLaw,
      history: { constructed: "late close" },
      corrupt: (trace) =>
        trace.map(({ checkpoint, value }) => ({
          checkpoint,
          value: {
            ...Schema.decodeUnknownSync(
              Schema.Record(Schema.String, Schema.Unknown)
            )(value),
            resume: false,
          },
        })),
    },
  ],
});

// In a burst the lost socket is failure zero. The next failure is an HTTP
// refusal, so no new socket or credential exists until the burst succeeds.
const bursts = fc.record({
  kind: fc.constantFrom(...outages),
  opening: fc.constantFrom("connected", "refused", "silent"),
  denied: fc.boolean(),
  failures: fc.array(fc.integer({ min: 0, max: 7 }), {
    minLength: 1,
    maxLength: 3,
  }),
});

type Bursts = typeof bursts extends fc.Arbitrary<infer T> ? T : never;

const retryLaw = "readmission budget";

const resumeBody = (credential: string) =>
  Admission.cases.Resume.make({ credential });

const delayAt = (failure: number) => Math.min(6000, 500 * 2 ** failure);

const retryPlan = ({ denied, failures, opening, kind }: Bursts) => {
  const outage: number[] = [];
  const advances: number[] = [];
  let index = 0;

  for (const count of failures) {
    for (let offset = 1; offset <= count; offset += 1) {
      outage.push(index + offset);
    }

    index += count + 1;
    advances.push(
      Array.from({ length: count + 1 }, (_, i) => delayAt(i)).reduce(
        (a, b) => a + b,
        0
      )
    );
  }

  return { denied, failures, outage, advances, opening, kind };
};

const boardSignal = (time: number) => ({
  revision: 0,
  phase: "Playing",
  round: "day.1",
  time,
  code,
  player: "June",
});

const retryModel = ({ denied, failures, opening }: Bursts) => {
  // The grant exists before the socket opens. Even a constructor rejection
  // must spend a new ticket, but only an opened peer can send Admit.
  const frames: unknown[] = ["connecting"];
  const attempts: unknown[] = [{ at: 0, body: joinBody }];
  const writes: (ReturnType<typeof hello> | ReturnType<typeof guess>)[][] = [];
  const resumed: unknown[] = [];
  let at = opening === "silent" ? 12_000 : 0;
  let owner = 0;
  const transitions: unknown[] = [];

  if (opening === "connected") {
    frames.push(boardSignal(0));
    writes.push([hello(0)]);
  } else if (opening === "silent") {
    writes.push([]);
  }

  for (const count of failures) {
    transitions.push({
      ...statuses(owner, denied),
      releases: writes.map(() => [1000]),
      reply: { id: "after", ok: false, reason: lost },
    });

    for (let failure = 0; failure <= count; failure += 1) {
      at += delayAt(failure);
      attempts.push({ at, body: resumeBody(`seat-${owner}`) });
    }

    owner = attempts.length - 1;
    frames.push(boardSignal(at));
    const id = `resume-${resumed.length}`;
    writes.push([hello(owner), guess(id, "day.1")]);
    resumed.push({ id, ok: true });
  }

  return {
    frames,
    attempts,
    transitions,
    resumed,
    beforeCleanup: {
      ...statuses(owner, denied),
      releases: writes.map((_, i) => (i === writes.length - 1 ? [] : [1000])),
    },
    ...statuses(owner, denied),
    sockets: writes.map(() => socketInfo),
    writes,
    releases: writes.map(() => [1000]),
  };
};

const runRetry = async ({
  denied,
  outage,
  kind,
  advances,
  opening,
}: ReturnType<typeof retryPlan>) => {
  const { layer, peers, status, checkpoint, subscribe, Send } = await platform(
    denied,
    new Set(outage),
    false,
    opening,
    kind
  );

  return await Effect.runPromise(
    Effect.gen(function* reconnect() {
      const frames: unknown[] = [];
      const consumer = yield* subscribe(entries.Join, frames);
      yield* drain;

      if (opening === "connected") {
        peers[0]?.receive(frameAt(live, 0));
        yield* drain;
      } else if (opening === "silent") {
        yield* TestClock.adjust(12_000);
        yield* drain;
      }

      const transitions: unknown[] = [];

      const resumed: unknown[] = [];

      for (const [index, advance] of advances.entries()) {
        if (index > 0 || opening === "connected") {
          peers.at(-1)?.disconnect(1006);
          yield* drain;
        }

        const reply = yield* Send.make({ action: guess("after", "day.1") })
          .effect;

        transitions.push({
          ...(yield* checkpoint),
          reply: { id: reply.id, ok: reply.ok, reason: reply.reason },
        });
        yield* TestClock.adjust(advance);
        yield* drain;
        peers.at(-1)?.receive(frameAt(live, 0));
        yield* drain;

        const accepted = yield* Send.make({
          action: guess(`resume-${index}`, "day.1"),
        }).effect;

        resumed.push({ id: accepted.id, ok: accepted.ok });
      }

      const beforeCleanup = yield* checkpoint;
      yield* Fiber.interrupt(consumer);
      yield* TestClock.adjust(12_000);

      return {
        frames,
        transitions,
        resumed,
        beforeCleanup,
        ...(yield* status),
      };
    }).pipe(
      Effect.scoped,
      Effect.provide([layer, Query.layer(), TestClock.layer()])
    )
  );
};

const corruptField =
  (
    key: string,
    replacement:
      | string
      | boolean
      | number
      | readonly { id: string; ok: boolean; reason?: string }[]
  ) =>
  (trace: readonly Observation[]) =>
    trace.map(({ checkpoint, value }) => ({
      checkpoint,
      value: {
        ...Schema.decodeUnknownSync(
          Schema.Record(Schema.String, Schema.Unknown)
        )(value),
        [key]: replacement,
      },
    }));

oracleProperty({
  id: "room-readmission",
  owns: ["src/room/session.ts"],
  law: {
    statement:
      "Each lost socket spends a fresh ticket after capped exponential delays, reset by a delivered board, even without persistent storage.",
    authority:
      "session.integration.test.ts caps retries at six seconds, reconnects in memory and unmount cancels retry.",
    limits:
      "One to three bursts of up to seven transient HTTP errors; time is the TestClock time of the actual POST.",
  },
  histories: {
    arbitrary: bursts,
    runs: 25,
    fixedSeeds: [42],
    states: [...outages, "cap", "reset", "denied", "refused", "silent"],
    measured: ["immediate resume"],
    constructed: [
      {
        name: "blocked storage",
        enters: ["denied", "cap", "reset"],
        build: (base: Bursts): Bursts => ({
          ...base,
          opening: "connected",
          denied: true,
          failures: [6, base.failures[0] ?? 0],
        }),
      },
      {
        name: "fresh credential",
        enters: ["reset"],
        build: (base: Bursts): Bursts => ({
          ...base,
          opening: "connected",
          denied: false,
          failures: [2, base.failures[0] ?? 1],
        }),
      },
      ...outages.map((kind) => ({
        name: kind,
        enters: [kind],
        build: (base: Bursts): Bursts => ({
          ...base,
          kind,
          failures: [3, ...base.failures.slice(1)],
        }),
      })),
      ...(["refused", "silent"] as const).map((opening) => ({
        name: opening,
        enters: [opening],
        build: (base: Bursts): Bursts => ({ ...base, opening, failures: [0] }),
      })),
    ],
  },
  resolve: retryPlan,
  model: retryModel,
  reached: ({ denied, failures, opening, kind }) => {
    const states: string[] = [];

    if (Math.max(...failures) >= 2) {
      states.push(kind);
    }

    if (opening !== "connected") {
      states.push(opening);
    }

    if (denied) {
      states.push("denied");
    }

    if (Math.max(...failures) >= 4) {
      states.push("cap");
    }

    if (failures.slice(0, -1).some((count) => count > 0)) {
      states.push("reset");
    }

    if (failures.includes(0)) {
      states.push("immediate resume");
    }

    return states;
  },
  driver: record(runRetry),
  check: checkValue(retryLaw),
  calibrations: [
    {
      name: "lost in-memory seat",
      law: retryLaw,
      history: { constructed: "blocked storage" },
      corrupt: corruptField("resume", false),
    },
  ],
});

// The schedule admits a delay on elapsed time at the failure. Its final
// already-authorized retry may finish just beyond thirty minutes.
const budget = 30 * 60 * 1000;
const budgetLaw = "exhausted seat";

const samples = outages.flatMap((kind) =>
  [budget - 1, budget, budget + 1499, budget + 1500, budget + 60_000].map(
    (elapsed) => ({ kind, elapsed })
  )
);

type Sample = (typeof samples)[number];

const budgetModel = ({ elapsed, kind }: Sample) => {
  let count = 1;
  let last = 0;

  while (last <= budget && last + delayAt(count - 1) <= elapsed) {
    last += delayAt(count - 1);
    count += 1;
  }

  const frames: unknown[] = ["connecting"];

  if (last > budget) {
    frames.push({ end: kind === "transport" ? lost : kind });
  }

  return {
    frames,
    reply: { id: "after", ok: false, reason: lost },
    count,
    last,
    resume: true,
    matches: false,
    previous: true,
    stored: { code: "ZYXW", credential: "saved" },
    sockets: [],
    writes: [],
    releases: [],
  };
};

const runBudget = async ({ elapsed, kind }: Sample) => {
  const { layer, status, subscribe, Send } = await platform(
    false,
    new Set(Array.from({ length: 400 }, (_, index) => index)),
    true,
    "connected",
    kind
  );

  return await Effect.runPromise(
    Effect.gen(function* consume() {
      const frames: unknown[] = [];
      const consumer = yield* subscribe(entries.Restore, frames);
      yield* drain;
      yield* TestClock.adjust(elapsed);
      yield* drain;

      const reply = yield* Send.make({ action: guess("after", "day.1") })
        .effect;

      const { attempts, ...rest } = yield* status;
      yield* Fiber.interrupt(consumer);
      const last = attempts.at(-1);

      return {
        frames,
        ...rest,
        reply: { id: reply.id, ok: reply.ok, reason: reply.reason },
        count: attempts.length,
        last: last?.at ?? null,
      };
    }).pipe(
      Effect.scoped,
      Effect.provide([layer, Query.layer(), TestClock.layer()])
    )
  );
};

oracleProperty({
  id: "room-budget",
  owns: ["src/room/session.ts"],
  law: {
    statement:
      "A saved seat stops auto-resuming when the thirty-minute retry budget is exhausted and remains available for manual reload.",
    authority:
      "session.integration.test.ts exhausting the thirty-minute resume budget retains the seat for manual reload; Effect Schedule.upTo elapsed-at-step semantics.",
    limits:
      "A persistent zero-latency transport or temporary HTTP outage; elapsed time sampled immediately around the final scheduled attempt and one minute later.",
  },
  histories: {
    enumerated: samples,
    states: [...outages, "retrying", "exhausted"],
    measured: ["past cap"],
  },
  label: ({ elapsed, kind }) => `${kind} ${elapsed} ms`,
  model: budgetModel,
  reached: ({ elapsed, kind }, _trace, expected) => {
    const states = [
      kind,
      expected.frames.length === 1 ? "retrying" : "exhausted",
    ];

    if (elapsed > budget) {
      states.push("past cap");
    }

    return states;
  },
  driver: record(runBudget),
  check: checkValue(budgetLaw),
  calibrations: [
    {
      name: "seat evicted",
      law: budgetLaw,
      history: { enumerated: 4 },
      corrupt: corruptField("previous", false),
    },
  ],
});

// A successful send is not a receipt. A second write behind the same gate
// stays blocked, including when the server has already sent a stale reply.
// Unlike losing the network, displacement is proof that the old grant is gone.
const closePlan = fc.record({
  leaving: fc.boolean(),
  wire: fc.constantFrom("displace", "expire", "network", "confirm", "deny"),
  elapsed: fc.integer({ min: 0, max: 4999 }),
  staleReply: fc.boolean(),
  denied: fc.boolean(),
});

type Closing = typeof closePlan extends fc.Arbitrary<infer T> ? T : never;

const seatLaw = "displacement revokes the owning grant";
const uncertain = "Leave could not be confirmed. Reload to try reconnecting.";

const control = (leaving: boolean) =>
  leaving
    ? Command.cases.Leave.make({ id: "close", campaign: "day" })
    : Command.cases.StartCampaign.make({ id: "close", campaign: "day" });

const closeModel = ({ leaving, wire, staleReply, denied }: Closing) => {
  const frames: unknown[] = ["connecting", boardSignal(0)];

  if (staleReply) {
    frames.push({ answer: "old", revision: 1 });
  }

  const reason = {
    displace: displaced,
    expire: "Room closed",
    network: leaving ? uncertain : null,
    confirm: leaving ? "" : null,
    deny: null,
  }[wire];

  if (reason !== null) {
    frames.push({ end: reason });
  }

  if (wire === "deny" || (!leaving && wire === "confirm")) {
    frames.push({ answer: "close", revision: 1 });
  }

  // A matching nonterminal receipt clears the pending control. Loss of
  // the socket disables the writer even when the seat remains resumable.
  const unlocked = wire === "deny" || (wire === "confirm" && !leaving);

  const revoked =
    wire === "displace" || wire === "expire" || (wire === "confirm" && leaving);

  return {
    frames,
    beforeCleanup: {
      ...statuses(revoked ? null : 0, denied),
      releases: [unlocked ? [] : [1000]],
    },
    ...statuses(revoked ? null : 0, denied),
    attempts: [{ at: 0, body: joinBody }],
    sockets: [socketInfo],
    releases: [[1000]],
    writes: unlocked
      ? [[hello(0), control(leaving), guess("after", "day.1")]]
      : [[hello(0), control(leaving)]],
    replies: [
      { id: "close", ok: true },
      { id: "blocked", ok: false, reason: lost },
      unlocked
        ? { id: "after", ok: true }
        : { id: "after", ok: false, reason: lost },
    ],
  };
};

const runClose = async ({
  leaving,
  wire,
  elapsed,
  staleReply,
  denied,
}: Closing) => {
  const { layer, peers, status, checkpoint, subscribe, Send } = await platform(
    denied,
    new Set()
  );

  return await Effect.runPromise(
    Effect.gen(function* close() {
      const frames: unknown[] = [];
      const consumer = yield* subscribe(entries.Join, frames);
      yield* drain;
      const [peer] = peers;
      peer?.receive(frameAt({ ...live, span: 20_000 }, 0));
      yield* drain;
      const first = yield* Send.make({ action: control(leaving) }).effect;
      yield* drain;
      yield* TestClock.adjust(elapsed);

      if (staleReply) {
        peer?.receive(
          Receipt.make({
            id: "old",
            revision: 1,
            outcome: "OK",
            points: 0,
            finder: null,
          })
        );
        yield* drain;
      }

      const blocked = yield* Send.make({ action: guess("blocked", "day.1") })
        .effect;

      if (wire === "confirm" || wire === "deny") {
        const accepted = leaving ? "Left" : "OK";
        peer?.receive(
          Receipt.make({
            id: "close",
            revision: 1,
            outcome: wire === "deny" ? "Wrong role" : accepted,
            points: 0,
            finder: null,
          })
        );
      } else if (wire === "expire") {
        peer?.receive(frameAt({ ...stale, revision: 1 }, 1));
      } else {
        peer?.disconnect(wire === "displace" ? 4001 : 1006);
      }

      yield* drain;

      const after = yield* Send.make({ action: guess("after", "day.1") })
        .effect;

      const beforeCleanup = yield* checkpoint;
      yield* Fiber.interrupt(consumer);
      yield* TestClock.adjust(6000);

      return {
        frames,
        ...(yield* status),
        beforeCleanup,
        replies: [
          { id: first.id, ok: first.ok },
          { id: blocked.id, ok: blocked.ok, reason: blocked.reason },
          after.ok
            ? { id: after.id, ok: true }
            : { id: after.id, ok: false, reason: after.reason },
        ],
      };
    }).pipe(
      Effect.scoped,
      Effect.provide([layer, Query.layer(), TestClock.layer()])
    )
  );
};

const closeStates = [
  "displace",
  "expire",
  "network",
  "confirm",
  "deny",
] as const;

oracleProperty({
  id: "room-seat",
  owns: ["src/room/session.ts"],
  law: {
    statement:
      "Every control locks writes until a matching receipt; displacement and expiry revoke the grant even while confirming Leave, whereas an uncertain Leave retains it.",
    authority:
      "test/session.integration.test.ts displaced seat cleanup, unacknowledged Leave and control exclusion.",
    limits:
      "One grant; a stale receipt and a second write can race any response in the first 4,999 ms. Network retries are cancelled at unmount.",
  },
  histories: {
    arbitrary: closePlan,
    runs: 25,
    fixedSeeds: [42],
    states: [
      ...closeStates,
      "displaced Leave",
      "confirmed control",
      "denied Leave",
    ],
    measured: ["stale answer", "storage denied"],
    constructed: [
      ...closeStates.map((wire) => ({
        name: wire,
        enters: [wire],
        build: (base: Closing): Closing => ({
          ...base,
          wire,
          leaving: wire !== "displace",
        }),
      })),
      {
        name: "confirmed control",
        enters: ["confirmed control"],
        build: (base: Closing): Closing => ({
          ...base,
          wire: "confirm",
          leaving: false,
        }),
      },
      {
        name: "denied Leave",
        enters: ["denied Leave"],
        build: (base: Closing): Closing => ({
          ...base,
          wire: "deny",
          leaving: true,
        }),
      },
      {
        name: "displaced Leave",
        enters: ["displaced Leave"],
        build: (base: Closing): Closing => ({
          ...base,
          wire: "displace",
          leaving: true,
        }),
      },
    ],
  },
  model: closeModel,
  reached: ({ wire, leaving, denied, staleReply }) => {
    const states: string[] = [wire];

    if (wire === "confirm" && !leaving) {
      states.push("confirmed control");
    }

    if (wire === "deny" && leaving) {
      states.push("denied Leave");
    }

    if (leaving && wire === "displace") {
      states.push("displaced Leave");
    }

    if (denied) {
      states.push("storage denied");
    }

    if (staleReply) {
      states.push("stale answer");
    }

    return states;
  },
  driver: record(runClose),
  check: checkValue(seatLaw),
  calibrations: [
    {
      name: "receipt left writer locked",
      law: seatLaw,
      history: { constructed: "confirmed control" },
      corrupt: corruptField("replies", [
        { id: "close", ok: true },
        { id: "blocked", ok: false, reason: lost },
        { id: "after", ok: false, reason: lost },
      ]),
    },
    {
      name: "displacement retained grant",
      law: seatLaw,
      history: { constructed: "displace" },
      corrupt: corruptField("resume", true),
    },
  ],
});
