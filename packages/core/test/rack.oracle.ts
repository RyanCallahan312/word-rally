/**
 * This oracle owns src/puzzle/rack.ts: the five levels, fresh and restored
 * admission and the physical copies a discovery reveals. Check each schema,
 * lookup, constructed puzzle, match, reveal and public projection.
 *
 * ```ts
 * difficulty(3) // → 7–8 tiles, one hidden, one decoy, 75 seconds, 45%
 * Schema.is(Difficulty)(rule) // → false when hidden and decoys cannot fit
 * Schema.is(RoundPuzzle)(saved) // → may pass with fewer hidden tiles than Puzzle
 * make(1, "STREAM", "", [], "steam art mat star arm stream") // → ART MAT ARM STAR STEAM STREAM
 * matchTiles(letters, "LET") // → visible T before a hidden T
 * project(reveal(tiles, []), false, true) // → decoy flags but still masked faces
 * ```
 *
 * Why can't STEAM, TEAM and EAST between them cover both Es of STEAME?
 * Coverage is the largest demand in any one answer. Physical selection
 * instead ranks occurrences again after each discovery.
 *
 * For every integer level, lookup gives exactly the corresponding row of
 * puzzle.boundaries.test.ts's five-level table or none outside it.
 * For every rule, Difficulty admits ordered integral bounds with sizes 3–9,
 * nonnegative decoys and hidden fitting the smallest rack even with maximum
 * decoys, positive integral seconds and integral 1–100 percent.
 * For every candidate, both schemas require level size, time, target and
 * decoy counts, visible decoys disjoint from playable faces, and 6–16
 * distinct uppercase answers of length 3–9 covering exactly the playable
 * bag. Extras obey the same spelling and capacity but cannot overlap or
 * supply missing coverage. Puzzle needs the full hidden count; RoundPuzzle
 * permits discoveries down to zero (puzzle.boundaries.test.ts).
 * For every catalog row, make admits only fresh boards, preserving rack
 * order and folding whitespace and case before stable length ordering.
 * For every physical match, each letter spends a distinct copy, visible
 * first then rack order. Failure spends nothing. Reveal unmasks selected
 * indices or all when omitted. Finish shows all faces, scores and decoys;
 * otherwise hidden values stay null and only an explicit reveal flag marks
 * decoys (campaign.model.test.ts and puzzle boundaries).
 *
 * Near-valid rows isolate constraints; ranked occurrence lists predict
 * every step including after partial discovery and complete reveal.
 * Identity and wording beyond the three tested error phrases are free. Redundant hidden
 * indices, absent decoy selectors, repeated decoy faces and fractional
 * lookup have no specified validation policy. Matching concerns physical
 * faces, not legality (campaign.test.ts exercises matchTiles directly).
 */
import type { Observation } from "@tanstack/oracles";
import { differs, oracleProperty, pass } from "@tanstack/oracles";
import { Option, Result, Schema, SchemaIssue } from "effect";
import * as fc from "fast-check";

import type * as Rack from "../src/puzzle/rack.ts";
import type { PieceData, PuzzleData } from "../src/puzzle/rack.ts";
import { wordValue } from "./support/letter-values.ts";

// A broken module load or thrown call is an observation too. In
// particular, neither can stand in for a legitimate schema rejection.
const drive =
  <Plan>(
    run: (
      rack: typeof Rack,
      plan: Plan,
      observe: (checkpoint: string, value: Observation["value"]) => void
    ) => void
  ) =>
  async (
    plan: Plan,
    observe: (checkpoint: string, value: Observation["value"]) => void
  ) => {
    try {
      const rack = await import("../src/puzzle/rack.ts");
      run(rack, plan, observe);
    } catch (error) {
      observe("error", String(error));
    }
  };

const mark = (entered: boolean, name: string) => (entered ? [name] : []);
const budget = { fixedSeeds: [2606], runs: 100 };

const authority =
  "test/puzzle.boundaries.test.ts: settings, construction, answer and restore boundaries";

const integer = (min: number, max: number) => fc.integer({ min, max });

// The independent table in puzzle.boundaries fixes each row.
const settings = [
  {
    minSize: 5,
    maxSize: 6,
    minDecoys: 0,
    maxDecoys: 0,
    hidden: 0,
    seconds: 90,
    percent: 35,
  },
  {
    minSize: 6,
    maxSize: 7,
    minDecoys: 0,
    maxDecoys: 0,
    hidden: 1,
    seconds: 90,
    percent: 40,
  },
  {
    minSize: 7,
    maxSize: 8,
    minDecoys: 1,
    maxDecoys: 1,
    hidden: 1,
    seconds: 75,
    percent: 45,
  },
  {
    minSize: 8,
    maxSize: 9,
    minDecoys: 1,
    maxDecoys: 1,
    hidden: 2,
    seconds: 75,
    percent: 50,
  },
  {
    minSize: 9,
    maxSize: 9,
    minDecoys: 0,
    maxDecoys: 2,
    hidden: 2,
    seconds: 60,
    percent: 55,
  },
];

const indices = [0, 1, 2, 3, 4, 5, 6];

oracleProperty({
  id: "rack.level",
  owns: ["src/puzzle/rack.ts"],
  law: {
    statement:
      "For every integer level the indexed rule agrees with the five-level table, with no rule outside it.",
    authority,
    limits: "Safe integers only; fractional rounding is unspecified.",
  },
  histories: {
    ...budget,
    arbitrary: fc.maxSafeInteger(),
    states: ["inside", "outside"],
    measured: ["negative"],
    constructed: indices.map((level) => ({
      name: `level ${level}`,
      enters: [settings[level - 1] ? "inside" : "outside"],
      build: () => level,
    })),
  },
  reached: (level) => [
    settings[level - 1] ? "inside" : "outside",
    ...mark(level < 0, "negative"),
  ],
  model: (level) => ({ table: settings, rule: settings[level - 1] }),
  driver: drive((rack, level, observe) => {
    observe("lookup", {
      table: rack.levels,
      rule: Option.getOrUndefined(rack.difficulty(level)),
    });
  }),
  check: (_, trace, expected) =>
    differs("lookup", "level", trace[0]?.value, expected) ?? pass,
  calibrations: [
    {
      name: "wrap after level five",
      law: "level",
      history: { constructed: "level 6" },
      driver: drive((rack, _, observe) => {
        observe("lookup", {
          table: rack.levels,
          rule: Option.getOrUndefined(rack.difficulty(1)),
        });
      }),
    },
  ],
});

type Rule = typeof Rack.Difficulty.Type;

const fits = (rule: Rule) =>
  Object.values(rule).every(Number.isSafeInteger) &&
  rule.minSize >= 3 &&
  rule.maxSize <= 9 &&
  rule.minSize <= rule.maxSize &&
  rule.minDecoys >= 0 &&
  rule.minDecoys <= rule.maxDecoys &&
  rule.hidden >= 0 &&
  rule.hidden + rule.maxDecoys <= rule.minSize &&
  rule.seconds >= 1 &&
  rule.percent >= 1 &&
  rule.percent <= 100;

const exact = {
  minSize: 3,
  maxSize: 9,
  minDecoys: 0,
  maxDecoys: 2,
  hidden: 1,
  seconds: 1,
  percent: 100,
};

const edges: readonly Partial<Rule>[] = [
  exact,
  { minSize: 3, maxSize: 3, minDecoys: 2, maxDecoys: 2, hidden: 1, percent: 1 },
  { minSize: 4, maxSize: 3, maxDecoys: 2, hidden: 1 },
  { minDecoys: 3, maxDecoys: 2 },
  { minSize: 3, maxDecoys: 2, hidden: 2 },
  { hidden: -1 },
  { minDecoys: -1 },
  { minDecoys: 0, maxDecoys: -1 },
  { seconds: 0 },
  { percent: 0 },
  { percent: 101 },
  { minSize: 2, hidden: 0 },
  { maxSize: 10 },
  { minSize: 9, maxSize: 9, maxDecoys: 9, hidden: 0 },
  { seconds: 1.5 },
  { percent: 1.5 },
];

const numeric = (max: number) => fc.oneof(integer(-1, max), fc.constant(1.5));
const bound = numeric(10);

// Keep independent valid dimensions when isolating one boundary.
const preserve = (value: number, min: number, max: number) =>
  Number.isSafeInteger(value) && value >= min && value <= max ? value : min;

const validRule = (base: Rule, edge: Partial<Rule>): Rule => {
  const minSize = edge.minSize ?? preserve(base.minSize, 3, 9);
  const maxDecoys = edge.maxDecoys ?? preserve(base.maxDecoys, 0, minSize);

  return {
    minSize,
    maxSize: preserve(base.maxSize, Math.max(3, minSize), 9),
    minDecoys: preserve(base.minDecoys, 0, maxDecoys),
    maxDecoys,
    hidden: preserve(base.hidden, 0, minSize - maxDecoys),
    seconds: preserve(base.seconds, 1, 100),
    percent: preserve(base.percent, 1, 100),
  };
};

oracleProperty({
  id: "rack.bounds",
  owns: ["src/puzzle/rack.ts"],
  law: {
    statement:
      "For every rule ordered integer size and decoy intervals must accommodate the hidden count, with positive time and 1–100 percent.",
    authority,
    limits: "Numeric fields, sampling small integers and fractions.",
  },
  histories: {
    ...budget,
    arbitrary: fc.record({
      minSize: bound,
      maxSize: bound,
      minDecoys: bound,
      maxDecoys: bound,
      hidden: bound,
      seconds: numeric(100),
      percent: numeric(101),
    }),
    states: ["fits", "invalid", "non-integer"],
    measured: ["exact capacity"],
    constructed: edges.map((edge, i) => ({
      name: `bounds ${i}`,
      enters: [
        fits({ ...exact, ...edge }) ? "fits" : "invalid",
        ...mark(
          Object.values(edge).some((n) => !Number.isInteger(n)),
          "non-integer"
        ),
      ],
      build: (base: Rule): Rule => ({ ...validRule(base, edge), ...edge }),
    })),
  },
  reached: (rule) => [
    fits(rule) ? "fits" : "invalid",
    ...mark(
      Object.values(rule).some((n) => !Number.isInteger(n)),
      "non-integer"
    ),
    ...mark(rule.hidden + rule.maxDecoys === rule.minSize, "exact capacity"),
  ],
  model: fits,
  driver: drive((rack, rule, observe) => {
    observe("bounds", Schema.is(rack.Difficulty)(rule));
  }),
  check: (_, trace, expected) =>
    differs("bounds", "capacity", trace[0]?.value, expected) ?? pass,
  calibrations: [
    {
      name: "reserve another slot",
      history: { constructed: "bounds 0" },
      law: "capacity",
      corrupt: () => [{ checkpoint: "bounds", value: false }],
    },
  ],
});

// A word outside the rack alphabet contributes demand against zero copies.
const count = (text: string, face: string) => text.split(face).length - 1;

// Only well-formed fields reach the board filters. Puzzle boundaries
// specifies these three phrases, not the surrounding diagnostic text.
const diagnostic = (
  board: Pick<PuzzleData, "level" | "tiles" | "answers" | "extras">,
  matches: boolean,
  valid: boolean,
  full: boolean
) => {
  const words = [board.answers, board.extras ?? []];

  if (
    !settings[board.level - 1] ||
    board.tiles.some((tile) => !/^[A-Z]$/u.test(tile.face)) ||
    board.answers.length < 6 ||
    board.answers.length > 16 ||
    words.some(
      (group) =>
        group.length !== new Set(group).size ||
        group.some((word) => !/^[A-Z]{3,9}$/u.test(word))
    )
  ) {
    return null;
  }

  if (!matches) {
    return "level rules";
  }

  if (!valid) {
    return "no decoys";
  }

  return full ? null : "hidden tiles";
};

const admission = ({
  level,
  seconds,
  percent,
  tiles,
  answers,
  extras = [],
}: PuzzleData) => {
  const rule = settings[level - 1];

  const playable = tiles
    .filter((t) => !t.decoy)
    .map((t) => t.face)
    .join("");

  const decoys = tiles.length - playable.length;
  const hidden = tiles.filter((t) => t.hidden).length;
  const words = [...answers, ...extras];

  const matches =
    rule !== undefined &&
    seconds === rule.seconds &&
    percent === rule.percent &&
    tiles.length >= rule.minSize &&
    tiles.length <= rule.maxSize &&
    decoys >= rule.minDecoys &&
    decoys <= rule.maxDecoys &&
    hidden <= rule.hidden;

  const valid =
    matches &&
    tiles.every(
      (t) =>
        /^[A-Z]$/u.test(t.face) &&
        !(t.decoy && (t.hidden || playable.includes(t.face)))
    ) &&
    answers.length >= 6 &&
    answers.length <= 16 &&
    new Set(words).size === words.length &&
    words.every((word) => /^[A-Z]{3,9}$/u.test(word)) &&
    [...new Set(playable + words.join(""))].every((face) => {
      const supply = count(playable, face);

      return (
        Math.max(...answers.map((word) => count(word, face))) === supply &&
        extras.every((word) => count(word, face) <= supply)
      );
    });

  return {
    fresh: valid && hidden === rule.hidden,
    restored: valid,
    diagnostic: diagnostic(
      { level, tiles, answers, extras },
      matches,
      valid,
      hidden === rule?.hidden
    ),
  };
};

// Six permutations let the rest of the bag change independently. A
// seventh word normally covers the entire rack.
const changes = [
  "none",
  "short",
  "long",
  "few decoys",
  "many decoys",
  "hidden decoy",
  "collision",
  "revealed",
  "partly revealed",
  "too hidden",
  "clock",
  "target",
  "unused copy",
  "overdraw",
  "foreign",
  "decoy answer",
  "short extra",
  "long extra",
  "lowercase extra",
  "bad face",
  "extra decoy",
  "extra overdraw",
  "overlap",
  "duplicate extra",
  "duplicate",
  "five",
  "six",
  "sixteen",
  "seventeen",
  "short word",
  "long word",
  "lowercase",
  "no extras",
  "blank extras",
  "split coverage",
] as const;

const faceArb = fc.constantFrom(..."ABCDEFGHIJKLMNOPQRSTUVWXYZ");

const rowArb = fc.record({
  level: integer(0, 6),
  wide: fc.boolean(),
  decoys: integer(0, 2),
  alphabet: fc.uniqueArray(faceArb, { minLength: 12, maxLength: 12 }),
  change: fc.constantFrom(...changes),
  spacing: fc.constantFrom(" ", "\n  ", " \t"),
  lower: fc.boolean(),
});

type Draw<A> = A extends fc.Arbitrary<infer Value> ? Value : never;

type Row = Draw<typeof rowArb>;

const extraWords = (
  change: Row["change"],
  spell: (positions: string) => string,
  letters: string,
  trapLetters: string
) => {
  const extras = [spell("001"), spell("010")];

  switch (change) {
    case "short extra": {
      extras.push(spell("01"));
      break;
    }

    case "long extra": {
      extras.push(letters.slice(0, 10));
      break;
    }

    case "lowercase extra": {
      extras.push(spell("100").toLowerCase());
      break;
    }

    case "extra decoy": {
      extras.push(trapLetters + spell("01"));
      break;
    }

    case "extra overdraw": {
      extras.push(spell("000"));
      break;
    }

    case "overlap": {
      extras.push(spell("201"));
      break;
    }

    default: {
      break;
    }
  }

  return extras;
};

const vocabulary = (
  change: Row["change"],
  letters: string,
  bag: string,
  trapLetters: string
) => {
  const spell = (positions: string) =>
    [...positions].map((i) => letters.charAt(Number(i))).join("");

  const permutations = ["012", "021", "102", "120", "201", "210"].map(spell);

  const answers = [
    change === "unused copy" ? bag.slice(1) : bag,
    ...permutations,
  ];

  const extras = extraWords(change, spell, letters, trapLetters);

  switch (change) {
    case "split coverage": {
      answers.splice(0, 1, bag.slice(0, 4), bag.slice(2));
      break;
    }

    case "duplicate": {
      answers.push(spell("012"));
      break;
    }

    case "five": {
      answers.length = 5;
      break;
    }

    case "six": {
      answers.length = 6;
      break;
    }

    case "overdraw": {
      answers.push(spell("000"));
      break;
    }

    case "foreign": {
      answers.push(letters.slice(-1) + spell("01"));
      break;
    }

    case "decoy answer": {
      answers.push(trapLetters + spell("01"));
      break;
    }

    case "duplicate extra": {
      extras.push(spell("010"));
      break;
    }

    case "short word": {
      answers.push(spell("01"));
      break;
    }

    case "long word": {
      answers.push(letters.slice(0, 10));
      break;
    }

    case "lowercase": {
      answers.push(spell("100").toLowerCase());
      break;
    }

    case "sixteen":
    case "seventeen": {
      answers.push(
        ...[
          "100",
          "002",
          "020",
          "200",
          "0012",
          "0021",
          "0102",
          "0120",
          "0201",
        ].map(spell)
      );

      if (change === "seventeen") {
        answers.push(spell("0210"));
      }

      break;
    }

    default: {
      break;
    }
  }

  return { answers, extras };
};

const board = ({ level, wide, alphabet, decoys, change }: Row): PuzzleData => {
  const rule = settings[level - 1] ?? exact;
  const letters = alphabet.join("");

  let size = wide ? rule.maxSize : rule.minSize;

  if (change === "short") {
    size = rule.minSize - 1;
  }

  if (change === "long") {
    size = rule.maxSize + 1;
  }

  let traps = level === 5 ? decoys : rule.minDecoys;

  if (change === "few decoys") {
    traps = Math.max(0, rule.minDecoys - 1);
  }

  if (change === "many decoys") {
    traps = rule.maxDecoys + 1;
  }

  let { hidden } = rule;

  if (change === "revealed") {
    hidden = 0;
  }

  if (change === "partly revealed") {
    hidden = 1;
  }

  if (change === "too hidden") {
    hidden += 1;
  }

  const bag = (
    letters.slice(0, 3) +
    letters.charAt(0) +
    letters.slice(3)
  ).slice(0, size - traps);

  const trapLetters = letters.slice(9, 9 + traps);

  const faces =
    change === "bad face" && trapLetters
      ? `${bag}?${trapLetters.slice(1)}`
      : bag + trapLetters;

  const tiles = [...faces].map((face, i) => ({
    face: change === "collision" && i === bag.length ? bag.charAt(0) : face,
    hidden:
      change === "hidden decoy"
        ? i >= bag.length || i < hidden - 1
        : i < hidden,
    decoy: i >= bag.length,
  }));

  const { answers, extras } = vocabulary(change, letters, bag, trapLetters);

  const base = {
    level,
    tiles,
    answers,
    seconds: rule.seconds + Number(change === "clock"),
    percent: rule.percent + Number(change === "target"),
  };

  return change === "no extras"
    ? base
    : { ...base, extras: change === "blank extras" ? [] : extras };
};

const constructionLevel = (base: Row, change: Row["change"]) => {
  switch (change) {
    case "many decoys": {
      return 5;
    }

    case "few decoys": {
      return base.level === 3 ? 3 : 4;
    }

    case "bad face":
    case "collision":
    case "hidden decoy":
    case "extra decoy":
    case "decoy answer": {
      return base.level === 3 || (base.level === 5 && base.decoys > 0)
        ? base.level
        : 4;
    }

    case "partly revealed": {
      return base.level === 5 ? 5 : 4;
    }

    case "revealed": {
      return base.level >= 2 && base.level <= 5 ? base.level : 2;
    }

    default: {
      return settings[base.level - 1] ? base.level : 4;
    }
  }
};

const rows = changes.map((change) => ({
  name: change,
  enters: [change],
  build: (base: Row): Row => ({
    ...base,
    change,
    level: constructionLevel(base, change),
  }),
}));

const boundaries = indices.flatMap((level) =>
  [false, true].map((wide) => ({
    name: `${level} ${wide ? "max" : "min"}`,
    enters: ["none"],
    build: (base: Row): Row => ({
      ...base,
      level,
      wide,
      change: "none",
      decoys: level === 5 ? Number(wide) * 2 : base.decoys,
    }),
  }))
);

// Observe the raw catalog input before make folds the case of extra words.
const rowStates = (row: Row) => {
  const { tiles, extras = [] } = board(row);

  switch (row.change) {
    case "short extra": {
      return mark(
        extras.some((word) => word.length === 2),
        row.change
      );
    }

    case "long extra": {
      return mark(
        extras.some((word) => word.length === 10),
        row.change
      );
    }

    case "lowercase extra": {
      return mark(
        extras.some((word) => /^[a-z]{3}$/u.test(word)),
        row.change
      );
    }

    case "bad face": {
      return mark(
        tiles.some((tile) => tile.decoy && tile.face === "?"),
        row.change
      );
    }

    default: {
      return [row.change];
    }
  }
};

const histories = {
  ...budget,
  arbitrary: rowArb,
  states: changes,
  measured: ["fresh", "restore only", "rejected"],
  constructed: [...rows, ...boundaries],
};

const classify = ({ fresh, restored }: ReturnType<typeof admission>) => {
  if (fresh) {
    return "fresh";
  }

  return restored ? "restore only" : "rejected";
};

oracleProperty({
  id: "rack.admission",
  work: { ratio: 1 },
  owns: ["src/puzzle/rack.ts"],
  law: {
    statement:
      "For every board answers exactly cover playable multiplicities, extras are disjoint and playable, and level constraints hold with fewer hidden tiles permitted only on restore.",
    authority,
    limits:
      "Dense boards with typed flags, distinct decoy faces and bounded spelling perturbations, no dictionary check.",
  },
  histories,
  model: (row) => admission(board(row)),
  reached: (row, _, expected) => [...rowStates(row), classify(expected)],
  driver: drive((rack, row, observe) => {
    const candidate = board(row);
    const result = Schema.decodeResult(rack.Puzzle)(candidate);
    observe("schemas", {
      diagnostic: Result.isFailure(result)
        ? (["hidden tiles", "no decoys", "level rules"].find((phrase) =>
            result.failure.message.includes(phrase)
          ) ?? null)
        : null,
      fresh: Schema.is(rack.Puzzle)(candidate),
      restored: Schema.is(rack.RoundPuzzle)(candidate),
    });
  }),
  check: (_, trace, expected) =>
    differs("schemas", "admission", trace[0]?.value, expected) ?? pass,
  calibrations: [
    {
      name: "restore as fresh",
      law: "admission",
      history: { constructed: "partly revealed" },
      corrupt: () => [
        {
          checkpoint: "schemas",
          value: { diagnostic: null, fresh: true, restored: true },
        },
      ],
    },
  ],
});

// Predict from the underlying words without parsing serialized text.
const ordered = (words: readonly string[]) =>
  words
    .map((word) => word.toUpperCase())
    .toSorted((a, b) => a.length - b.length);

const selected = (row: Row): PuzzleData => {
  const { answers, extras, tiles, ...rest } = board(row);
  const faces = new Set(tiles.filter((t) => t.decoy).map((t) => t.face));

  const base = {
    ...rest,
    seconds: settings[row.level - 1]?.seconds ?? 0,
    percent: settings[row.level - 1]?.percent ?? 0,
    answers: ordered(answers),
    tiles: tiles.map((t) => ({ ...t, decoy: faces.has(t.face) })),
  };

  return extras?.length ? { ...base, extras: ordered(extras) } : base;
};

const schemaFailure = Schema.is(
  Schema.Struct({ cause: Schema.declare(SchemaIssue.isIssue) })
);

oracleProperty({
  id: "rack.make",
  owns: ["src/puzzle/rack.ts"],
  law: {
    statement:
      "For every catalog row make returns the normalized fresh puzzle in stable length order or rejects an invalid board with a schema failure.",
    authority,
    limits:
      "ASCII words, whitespace separators and canonical selectors; no policy for redundant indices or unused selectors.",
  },
  histories,
  model: (row) => {
    const candidate = selected(row);

    return admission(candidate).fresh ? candidate : null;
  },
  reached: (row) => [...rowStates(row), classify(admission(selected(row)))],
  driver: drive((rack, row, observe) => {
    const { level, tiles, answers, extras } = board(row);

    const text = (words: readonly string[]) => {
      const raw = row.spacing + words.join(row.spacing) + row.spacing;

      return row.lower ? raw.toLowerCase() : raw;
    };

    try {
      observe(
        "make",
        rack.make(
          level,
          tiles.map((t) => t.face).join(""),
          tiles
            .filter((t) => t.decoy)
            .map((t) => t.face)
            .join(""),
          tiles.flatMap((t, i) => (t.hidden ? [i] : [])),
          text(answers),
          extras ? text(extras) : undefined
        )
      );
    } catch (error) {
      observe("make", schemaFailure(error) ? null : String(error));
    }
  }),
  check: (_, trace, expected) =>
    differs("make", "construction", trace[0]?.value, expected) ?? pass,
  calibrations: [
    {
      name: "reject normalized text",
      law: "construction",
      history: { constructed: "none" },
      corrupt: () => [{ checkpoint: "make", value: null }],
    },
  ],
});

// Rank by occurrence in the word, not a mutable taken bitmap. The
// next step re-ranks newly visible copies at their original id.
const occurrences = (tiles: readonly PieceData[], word: string) => {
  const ids = [...word].map((face, i) => {
    const copies = tiles
      .flatMap((tile, id) => (tile.face === face ? [{ ...tile, id }] : []))
      .toSorted((a, b) => Number(a.hidden) - Number(b.hidden));

    return copies[count(word.slice(0, i), face)]?.id;
  });

  return ids.every((id) => id !== undefined) ? ids : null;
};

const play = fc.record({
  tiles: fc.array(
    fc.record({ face: faceArb, hidden: fc.boolean(), decoy: fc.boolean() }),
    { maxLength: 9 }
  ),
  words: fc.array(fc.string({ unit: faceArb, maxLength: 10 }), {
    minLength: 1,
    maxLength: 6,
  }),
});

type Play = Draw<typeof play>;

const views = [
  [false, false],
  [false, true],
  [true, false],
  [true, true],
  [false],
  [true],
] as const;

const expectedViews = (tiles: readonly PieceData[]) =>
  views.map(([finished, revealed]) =>
    tiles.map(({ face, hidden, decoy }, id) => {
      const visible = finished || !hidden;

      return {
        id,
        face: visible ? face : "?",
        value: visible ? wordValue(face) : null,
        decoy: decoy && Boolean(finished || revealed),
      };
    })
  );

const history = ({ tiles, words }: Play) => {
  const exposed = new Set<number>();

  const current = () =>
    tiles.map((t, id) => ({ ...t, hidden: t.hidden && !exposed.has(id) }));

  return [...words, undefined].map((word) => {
    const used =
      word === undefined
        ? tiles.map((_, i) => i)
        : occurrences(current(), word);

    for (const id of used ?? []) {
      exposed.add(id);
    }

    const after = current();

    return { used, after, views: expectedViews(after) };
  });
};

oracleProperty({
  id: "rack.discovery",
  work: { ratio: 1.01 },
  owns: ["src/puzzle/rack.ts"],
  law: {
    statement:
      "For every physical match sequence, visible copies precede hidden copies in index order, only matched tiles reveal until full reveal, and each view masks faces, values and decoy flags independently.",
    authority:
      "test/campaign.test.ts exact multiplicity; test/campaign.model.test.ts expectedTiles; test/puzzle.boundaries.test.ts projection; test/campaign.test.ts direct physical matching.",
    limits:
      "Dense arrays up to nine pieces, uppercase words up to ten letters, up to six matches then full reveal; no guess legality.",
  },
  histories: {
    ...budget,
    arbitrary: play,
    states: ["repeat", "decoy", "miss", "empty", "partial"],
    measured: ["full rack"],
    constructed: [
      {
        name: "rank changes",
        enters: ["repeat", "decoy", "miss", "empty", "partial"],
        build: ({ tiles, words }): Play => {
          const face = tiles[0]?.face ?? "A";
          const other = face === "Z" ? "X" : "Z";

          return {
            tiles: [
              ...[true, true, false, false].map((hidden) => ({
                face,
                hidden,
                decoy: false,
              })),
              { face: other, hidden: false, decoy: true },
              ...tiles
                .slice(5)
                .filter((tile) => tile.face !== face && tile.face !== other),
            ],
            words: [
              "",
              face.repeat(5),
              face.repeat(3),
              face,
              other + face.repeat(4),
              ...words.slice(5),
            ],
          };
        },
      },
    ],
  },
  reached: ({ tiles, words }, _, steps) => [
    ...mark(
      words.some((w) => new Set(w).size < w.length),
      "repeat"
    ),
    ...mark(
      tiles.some((t) => t.decoy && words.some((w) => w.includes(t.face))),
      "decoy"
    ),
    ...mark(
      steps.some((s) => s.used === null),
      "miss"
    ),
    ...mark(words.includes(""), "empty"),
    ...mark(
      steps.some(
        (s) =>
          s.after.some((t) => t.hidden) &&
          s.after.some((t, i) => !t.hidden && tiles[i]?.hidden)
      ),
      "partial"
    ),
    ...mark(tiles.length === 9, "full rack"),
  ],
  model: history,
  driver: drive((rack, { tiles, words }, observe) => {
    let current: readonly PieceData[] = tiles;

    for (const word of [...words, undefined]) {
      const used =
        word === undefined
          ? current.map((_, i) => i)
          : Option.getOrNull(rack.matchTiles(current, word));

      current =
        word === undefined
          ? rack.reveal(current)
          : rack.reveal(current, used ?? []);
      const after = current;
      observe("step", {
        used,
        after: current,
        views: views.map(([finished, revealed]) =>
          revealed === undefined
            ? rack.project(after, finished)
            : rack.project(after, finished, revealed)
        ),
      });
    }
  }),
  check: (_, trace, expected) =>
    differs(
      "step",
      "discovery",
      trace.map((o) => o.value),
      expected
    ) ?? pass,
  calibrations: [
    {
      name: "omit the final reveal",
      law: "discovery",
      history: { constructed: "rank changes" },
      corrupt: (trace) => trace.slice(0, -1),
    },
  ],
});
