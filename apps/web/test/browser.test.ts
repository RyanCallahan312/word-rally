import assert from "node:assert/strict";

import { it } from "@effect/vitest";
import { catalog } from "@word-rally/core/catalog";
import { difficulty } from "@word-rally/core/puzzle";
import type { PuzzleData } from "@word-rally/core/puzzle";
import { target } from "@word-rally/core/scoring";
import { Array as Arr, Effect, Option, Random, Schema, pipe } from "effect";

import { Meter, matchesBoard } from "./browser.ts";

const alphabet = "ABCDEFGHIJKLMNOPQRSTUVWXYZ".split("");

const playableCounts = (puzzle: PuzzleData) => {
  const counts = new Map<string, number>();

  for (const tile of puzzle.tiles) {
    if (!tile.decoy) {
      counts.set(tile.face, (counts.get(tile.face) ?? 0) + 1);
    }
  }

  return counts;
};

const multisetDiff = (
  a: ReadonlyMap<string, number>,
  b: ReadonlyMap<string, number>
) => {
  let diff = 0;

  for (const [face, countA] of a) {
    const countB = b.get(face) ?? 0;

    if (countA > countB) {
      diff += countA - countB;
    }
  }

  return diff;
};

it("guarantees zero pairwise runtime board collisions across the entire catalog", () => {
  const groups = Arr.groupBy(catalog, (puzzle) =>
    [
      String(puzzle.level),
      String(puzzle.tiles.length),
      puzzle.answers.map((word) => String(word.length)).join(","),
      String(target(puzzle.answers, puzzle.percent)),
    ].join("|")
  );

  for (const bucket of Object.values(groups)) {
    for (let i = 0; i < bucket.length; i += 1) {
      const a = bucket[i];
      assert.ok(a);
      const rule = difficulty(a.level);
      assert.ok(Option.isSome(rule));
      const countsA = playableCounts(a);
      const decoysA = a.tiles.filter((t) => t.decoy).length;

      for (let j = i + 1; j < bucket.length; j += 1) {
        const b = bucket[j];
        assert.ok(b);
        const countsB = playableCounts(b);
        const decoysB = b.tiles.filter((t) => t.decoy).length;
        const diffAB = multisetDiff(countsA, countsB);
        const diffBA = multisetDiff(countsB, countsA);

        assert.equal(
          diffAB <= rule.value.hidden + decoysB &&
            diffBA <= rule.value.hidden + decoysA,
          false,
          `Ambiguous runtime pair at level ${String(a.level)}: ${a.answers.at(-1)} vs ${b.answers.at(-1)}`
        );
      }
    }
  }
});

it.effect(
  "matches every catalog puzzle uniquely under simulated runtime hidden and decoy draws",
  () =>
    Effect.gen(function* verifyAll() {
      for (const puzzle of catalog) {
        const rule = difficulty(puzzle.level);
        assert.ok(Option.isSome(rule));
        const playable = puzzle.tiles.filter((t) => !t.decoy);
        const decoyCount = puzzle.tiles.length - playable.length;
        const used = new Set(playable.map((t) => t.face));
        const unused = alphabet.filter((letter) => !used.has(letter));
        const goal = target(puzzle.answers, puzzle.percent);
        const slotLengths = puzzle.answers.map((w) => w.length);

        for (let trial = 0; trial < 3; trial += 1) {
          const order: readonly number[] = yield* Random.shuffle(
            playable.map((_, idx) => idx)
          );

          const hidden = new Set(order.slice(0, rule.value.hidden));

          const shuffledUnused: readonly string[] =
            yield* Random.shuffle(unused);

          const decoys = shuffledUnused.slice(0, decoyCount);

          const faces: readonly string[] = yield* Random.shuffle([
            ...playable.map((tile, idx) => (hidden.has(idx) ? "?" : tile.face)),
            ...decoys,
          ]);

          const matches = pipe(
            catalog,
            Arr.filter((candidate) =>
              matchesBoard(candidate, puzzle.level, faces, slotLengths, goal)
            )
          );

          assert.deepEqual(matches, [puzzle]);
        }
      }
    }).pipe(Random.withSeed("matches-board-all-250"))
);

it.effect("decodes Meter text strictly and rejects malformed scores", () =>
  Effect.gen(function* checkMeter() {
    assert.deepEqual(yield* Schema.decodeEffect(Meter)("0 / 28"), {
      score: 0,
      goal: 28,
    });

    assert.deepEqual(yield* Schema.decodeEffect(Meter)("14 / 40"), {
      score: 14,
      goal: 40,
    });

    for (const invalid of [null, "", "abc", "-1 / 20", "10 / 2.5", "0/28"]) {
      const failed = yield* Effect.flip(
        Schema.decodeUnknownEffect(Meter)(invalid)
      );

      assert.ok(Schema.isSchemaError(failed));
    }
  })
);
