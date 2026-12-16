import assert from "node:assert/strict";

import { it } from "@effect/vitest";
import { Effect, Redacted, Schema } from "effect";
import { expect } from "vitest";

import { poolName } from "../src/rooms/game-room.ts";
import { probeRoom, RoomConnection, WrongRoom } from "../src/rooms/probe.ts";

const connection = RoomConnection.make({
  endpoint: "https://fixture.invalid",
  namespace: "test",
  pool: poolName,
  token: Redacted.make("private-token"),
});

it.effect("looks up the requested GameRoom on the supplied connection", () =>
  Effect.gen(function* checkRoom() {
    const info = yield* probeRoom(connection, "PING", (actor, target, code) => {
      expect(actor.LogicalId).toBe("GameRoom");
      expect(target).toBe(connection);
      expect(code).toBe("PING");

      return Effect.succeed({ roomCode: code });
    });

    expect(info).toEqual({ roomCode: "PING" });
  })
);

it.effect("rejects a different room without exposing its code", () =>
  Effect.gen(function* checkMismatch() {
    const error = yield* probeRoom(connection, "PING", () =>
      Effect.succeed({ roomCode: "OTHER" })
    ).pipe(Effect.flip);

    assert.ok(Schema.is(WrongRoom)(error));
    expect(error.cause).toBeUndefined();
    expect(error.message).toBe("Rivet did not return the requested room.");
    expect(JSON.stringify(error)).not.toContain("OTHER");
  })
);

it.effect("redacts the schema failure for a malformed room", () =>
  Effect.gen(function* checkMalformed() {
    const error = yield* probeRoom(connection, "PING", () =>
      Effect.succeed({ roomCode: "" })
    ).pipe(Effect.flip);

    assert.ok(Schema.is(WrongRoom)(error));
    assert.ok(Redacted.isRedacted(error.cause));
    expect(Schema.isSchemaError(Redacted.value(error.cause))).toBe(true);
    expect(JSON.stringify(error)).toContain("<redacted>");
  })
);
