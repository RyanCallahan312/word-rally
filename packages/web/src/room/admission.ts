import {
  Admission,
  Code,
  Connection,
  Failure,
  Grant,
  Nickname,
} from "@word-rally/core/protocol";
import type { AdmissionData } from "@word-rally/core/protocol";
import { Effect, Option, Schema, Struct } from "effect";
import type { HttpClient } from "effect/http";
import { HttpClientRequest, HttpClientResponse } from "effect/http";

export const Entry = Schema.TaggedUnion({
  Host: { index: Schema.Int },
  Join: { index: Schema.Int, code: Code, name: Nickname },
  Restore: {},
});

export type RequestData = typeof Entry.Type;

export const Seat = Grant.mapFields(Struct.pick(["code", "credential"]));

export class Offline extends Schema.TaggedError<
  Offline,
  { readonly brand: unique symbol }
>()("Offline", { reason: Schema.String, retryable: Schema.Boolean }) {}

export const unavailable = (retryable: boolean) =>
  new Offline({ reason: "Could not reach the room", retryable });

const temporary = Schema.is(Failure.pick(["Try again", "Too many attempts"]));

const decode = HttpClientResponse.matchStatus({
  200: HttpClientResponse.schemaBodyJson(Connection),
  orElse: HttpClientResponse.schemaBodyJson(Failure),
});

export const request = Effect.fn("Room.admission")(function* request(
  client: HttpClient.HttpClient,
  entry: RequestData,
  seat: Option.Option<typeof Seat.Type>
) {
  const post = (action: AdmissionData, code?: typeof Code.Type) =>
    HttpClientRequest.post(
      code ? `/api/rooms/${code}/admissions` : "/api/rooms"
    ).pipe(
      HttpClientRequest.schemaBodyJson(Admission)(action),
      Effect.flatMap(client.execute),
      Effect.flatMap(decode),
      Effect.timeout("20 seconds"),
      Effect.mapError(() => unavailable(Option.isSome(seat)))
    );

  const grant = yield* Option.match(seat, {
    onSome: ({ code, credential }) =>
      post(Admission.cases.Resume.make({ credential }), code),
    onNone: () =>
      Entry.match(entry, {
        Host: () => post(Admission.cases.Create.make({})),
        Join: ({ code, name }) =>
          post(Admission.cases.Join.make({ name }), code),
        Restore: () =>
          Effect.fail(new Offline({ reason: "Expired", retryable: false })),
      }),
  });

  if (Schema.is(Failure)(grant)) {
    return yield* new Offline({
      reason: grant,
      retryable: Option.isSome(seat) && temporary(grant),
    });
  }

  return grant;
});
