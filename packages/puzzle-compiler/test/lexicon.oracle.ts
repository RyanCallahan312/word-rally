/**
 * This oracle owns src/lexicon.ts: normalized answer ranks, indexed bags
 * and exact sub-word membership, checked at each public return.
 *
 * ```ts
 * parseDenylist(" bad extra") // → a set containing BAD
 * parseWordList("star,5\nSTAR\nrat") // → STAR at rank 0, RAT at rank 1
 * letterCounts("EEL") // → two Es and one L, zero elsewhere
 * sortedBag("LEE") // → "EEL"
 * buildIndex(entries) // → ranked bags with word and length lookups
 * fitsInCounts(eel, letterCounts("LEAST")) // → false
 * findSubWords("LEAST", index) // → includes SEA but not EEL when both are indexed
 * ```
 *
 * Every letter of EEL occurs in LEAST. Which tile pays for the second E?
 * A bag keeps copies distinct; an answer spends one copy per letter.
 * Rank belongs to the surviving spelling, not its physical line.
 *
 * For every file pair, ignore blank and # comment lines, uppercase first
 * fields and densely rank distinct unblocked 3–9 letter A–Z answers from
 * zero in first appearance order. Whitespace ends either field; commas
 * also end word fields (compiler.test.ts, mini and denied). data/README.md
 * separates ENABLE answers from root selection.
 * For every dictionary, bags preserve all occurrences in A–Z order with
 * exact counts (ignoring non-A–Z characters) and distinct offsets, and both lookups retain each ranked
 * entry (compiler.test.ts, STARE and STREAM).
 * For every rack, individual fits and the complete answer collection must
 * agree with spending tiles without reuse: data/README.md requires “every
 * valid Scrabble sub-word”. An anagram can spend the last tile.
 *
 * We extract fields from whole lines and rank after set subtraction.
 * Direct ranked inputs keep parser errors from masking lost index entries.
 * Alphabet scans predict bags; deleting letters from a fresh rack predicts
 * membership without counts. Repeated racks put exact fits beside one-copy
 * shortages. We compare returned data, not identity or discovery order.
 *
 * Bounded ASCII lines exercise file syntax, not corpus scale or Unicode.
 * Deny commas have no documented field policy. Index inputs are unique
 * valid answers; malformed indexes and arbitrary buffers are not compiler inputs.
 */
import { differs, oracleProperty, pass } from "@tanstack/oracles";
import { Result, Schema } from "effect";
import * as fc from "fast-check";

import {
  buildIndex,
  findSubWords,
  fitsInCounts,
  letterCounts,
  parseDenylist,
  parseWordList,
  sortedBag,
} from "#lexicon";
import type { IndexedWord } from "#lexicon";
import { WordEntry } from "#schema";
import type { WordEntryData } from "#schema";

const alphabet = "ABCDEFGHIJKLMNOPQRSTUVWXYZ".split("");
const letters = fc.constantFrom(...alphabet);
const answer = fc.string({ unit: letters, minLength: 3, maxLength: 9 });
const budget = { runs: 100, fixedSeeds: [1503] };

const ranked = (words: readonly string[]) =>
  words.map((word, rank) => ({ word, rank }));

// The mini and denied examples distinguish first fields from whole lines.
// Scan anchored fields rather than splitting and trimming like the parser.
const fields = (lines: readonly string[], pattern: RegExp) =>
  new Set(
    lines.flatMap(
      (line) => line.match(pattern)?.groups?.["field"]?.toUpperCase() ?? []
    )
  );

const raw =
  "abcdefghijklmnopqrstuvwxyzABCDEFGHIJKLMNOPQRSTUVWXYZ# \t0123456789-.".split(
    ""
  );

const files = fc.record({
  denied: fc.array(
    fc.string({ unit: fc.constantFrom(...raw), maxLength: 25 }),
    { maxLength: 24 }
  ),
  words: fc.array(
    fc.oneof(
      answer,
      fc.string({ unit: fc.constantFrom(...raw, ","), maxLength: 25 })
    ),
    { maxLength: 24 }
  ),
  newline: fc.constantFrom("\n", "\r\n"),
});

const normalization = "normalized answer ranks";
const mixed = "blocked and duplicate fields between survivors";

const edges = [
  "dense ranks",
  "answer boundaries",
  "comment and blank",
  "blocked spelling",
  "duplicate spelling",
];

const wordPattern = /^\s*(?!#)(?<field>[^\s,]+)/u;

oracleProperty({
  id: "lexicon normalization",
  work: { ratio: 1.04 },
  owns: ["src/lexicon.ts#parseDenylist", "src/lexicon.ts#parseWordList"],
  law: {
    statement:
      "For every file pair, ignore blank and # lines, uppercase first fields, and densely rank distinct unblocked 3–9 letter A–Z answers from zero in first appearance order.",
    authority:
      "data/README.md enable1.txt and denylist.txt; src/schema.ts AnswerWord; test/compiler.test.ts mini and denied examples.",
    limits:
      "Up to 24 ASCII lines per file of at most 25 characters, LF or CRLF. No comma convention specified for deny fields.",
  },
  histories: {
    ...budget,
    arbitrary: files,
    states: [...edges, "empty files"],
    measured: ["CRLF"],
    constructed: [
      {
        name: mixed,
        enters: edges,
        build: (base) => ({
          ...base,
          denied: [
            " # cat",
            "",
            " BAD extra",
            "bad",
            "bannedword",
            ...base.denied
              .filter((line) => !/^\s*(?:cat|abcdefghi)(?:\s|$)/iu.test(line))
              .slice(0, 19),
          ],
          words: [
            " cat,, 100",
            " #dog",
            "",
            "BAD",
            "cat",
            "AT",
            "a-b",
            "ABCDEFGHIJ",
            "abcdefghi\t90",
            "DOG",
            ...base.words.slice(0, 14),
          ],
        }),
      },
      {
        name: "empty",
        enters: ["empty files"],
        build: (base) => ({ ...base, words: [], denied: [] }),
      },
    ],
  },
  // ENABLE eligibility and exclusion precede rank assignment.
  model: ({ denied, words }) => {
    const blocks = fields(denied, /^\s*(?!#)(?<field>\S+)/u);

    const eligible = [...fields(words, wordPattern)].filter((word) =>
      /^[A-Z]{3,9}$/u.test(word)
    );

    return {
      blocks,
      entries: ranked(eligible.filter((word) => !blocks.has(word))),
      unrestricted: ranked(eligible),
    };
  },
  reached: (
    { denied, words, newline },
    _,
    { entries, blocks, unrestricted }
  ) => {
    const lengths = new Set(entries.map((entry) => entry.word.length));
    const states: string[] = [];

    if (!words.length && !denied.length) {
      states.push("empty files");
    }

    if (
      entries.some(
        ({ word, rank }) => !fields([words[rank] ?? ""], wordPattern).has(word)
      )
    ) {
      states.push("dense ranks");
    }

    if (lengths.has(3) && lengths.has(9)) {
      states.push("answer boundaries");
    }

    if (
      words.includes("") &&
      words.some((line) => line.trim().startsWith("#"))
    ) {
      states.push("comment and blank");
    }

    if (unrestricted.some(({ word }) => blocks.has(word))) {
      states.push("blocked spelling");
    }

    if (
      entries.some(
        ({ word }) =>
          words.filter((line) => fields([line], wordPattern).has(word)).length >
          1
      )
    ) {
      states.push("duplicate spelling");
    }

    if (newline === "\r\n") {
      states.push("CRLF");
    }

    return states;
  },
  // Check the deny set itself, not just its intersection with this file.
  driver: ({ denied, words, newline }, observe) => {
    try {
      const blocks = parseDenylist(denied.join(newline));
      const text = words.join(newline);
      observe("files", {
        blocks,
        entries: parseWordList(text, blocks),
        unrestricted: parseWordList(text),
      });
    } catch (error) {
      observe("files", String(error));
    }
  },
  check: (_, trace, expected) =>
    differs("files", normalization, trace[0]?.value, expected) ?? pass,
  calibrations: [
    {
      name: "ignore denylist",
      law: normalization,
      history: { constructed: mixed },
      driver: ({ denied, words, newline }, observe) => {
        const blocks = parseDenylist(denied.join(newline));
        const unrestricted = parseWordList(words.join(newline));
        observe("files", { blocks, entries: unrestricted, unrestricted });
      },
    },
  ],
});

// A small second alphabet invites collisions without excluding rare letters.
const racks = fc.record({
  root: fc.oneof(
    fc.string({ unit: letters, minLength: 4, maxLength: 9 }),
    fc.string({ unit: fc.constantFrom("A", "Z"), minLength: 4, maxLength: 9 })
  ),
  words: fc.uniqueArray(
    fc.oneof(
      answer,
      fc.string({ unit: fc.constantFrom("A", "Z"), minLength: 3, maxLength: 9 })
    ),
    { maxLength: 24 }
  ),
});

interface Rack {
  root: string;
  words: string[];
}

const repeated = "one tile short";

const rackEdges = [
  "exact bag",
  "copy shortage",
  "longer word",
  "proper subset",
  "shared length",
  "missing letter",
];

const histories = {
  ...budget,
  arbitrary: racks,
  states: [...rackEdges, "empty dictionary", "nine copies"],
  measured: ["repeated root"],
  constructed: [
    {
      name: repeated,
      enters: rackEdges,
      build: (base: Rack) => ({
        ...base,
        root: "AAAZZ",
        words: [
          ...new Set([
            "ZAAZA",
            "AAAZZ",
            "AAAAZ",
            "AZA",
            "ZZZ",
            "AAAZZZ",
            "ZAB",
            ...base.words,
          ]),
        ].slice(0, 24),
      }),
    },
    {
      name: "full rack",
      enters: ["nine copies"],
      build: (base: Rack) => ({
        ...base,
        root: "ZZZZZZZZZ",
        words: [...new Set(["ZZZ", "ZZZZZZZZZ", ...base.words])].slice(0, 24),
      }),
    },
    {
      name: "no entries",
      enters: ["empty dictionary"],
      build: (base: Rack) => ({ ...base, words: [] }),
    },
  ],
};

// Each character consumes its own occurrence, never a shared presence bit.
const spends = (root: string, word: string) => {
  let remaining = root;

  for (const tile of word) {
    if (!remaining.includes(tile)) {
      return false;
    }

    remaining = remaining.replace(tile, "");
  }

  return true;
};

const rackReach = ({ root, words }: Rack) => {
  const states: string[] = [];

  if (words.some((word) => word.length === root.length && spends(root, word))) {
    states.push("exact bag");
  }

  if (
    words.some(
      (word) =>
        word.length <= root.length &&
        word.split("").every((tile) => root.includes(tile)) &&
        !spends(root, word)
    )
  ) {
    states.push("copy shortage");
  }

  if (words.some((word) => word.length > root.length)) {
    states.push("longer word");
  }

  if (words.some((word) => word.length < root.length && spends(root, word))) {
    states.push("proper subset");
  }

  if (new Set(words.map((word) => word.length)).size < words.length) {
    states.push("shared length");
  }

  if (
    words.some((word) => word.split("").some((tile) => !root.includes(tile)))
  ) {
    states.push("missing letter");
  }

  if (!words.length) {
    states.push("empty dictionary");
  }

  if (new Set(root).size === 1 && root.length === 9) {
    states.push("nine copies");
  }

  if (new Set(root).size < root.length) {
    states.push("repeated root");
  }

  return states;
};

// Alphabet columns give the sorted bag and STARE's zero-based offsets
// without relying on a production count buffer.
const tiles = (word: string) => {
  const columns = alphabet.map((tile) =>
    word.split("").filter((letter) => letter === tile)
  );

  return {
    counts: columns.map((column) => column.length),
    bag: columns.flat().join(""),
  };
};

const indexed = ({ word, rank }: WordEntryData) => ({
  word,
  rank,
  length: word.length,
  ...tiles(word),
  unique: alphabet.flatMap((tile, index) =>
    word.includes(tile) ? [index] : []
  ),
});

const snapshot = (entry: IndexedWord) => ({
  ...entry,
  counts: [...entry.counts],
});

const indexViews = (index: ReturnType<typeof buildIndex>) => ({
  entries: index.entries.map(snapshot),
  byWord: new Map(
    [...index.byWord].map(([key, entry]) => [key, snapshot(entry)])
  ),
  byLength: new Map(
    [...index.byLength].map(([key, entries]) => [key, entries.map(snapshot)])
  ),
});

const bags = "exact indexed bags";

const authority =
  "data/README.md enable1.txt playable tiles; test/compiler.test.ts STARE, STREAM and unique offsets.";

const limits =
  "4–9 uppercase rack letters; up to 24 distinct 3–9 letter uppercase answers with dense ranks. No malformed indexes or arbitrary count buffers.";

oracleProperty({
  id: "lexicon bags",
  work: { ratio: 1 },
  owns: [
    "src/lexicon.ts#letterCounts",
    "src/lexicon.ts#sortedBag",
    "src/lexicon.ts#buildIndex",
  ],
  law: {
    statement:
      "For every dictionary, bags and counts preserve all occurrences and both lookups retain every ranked entry with its length and distinct A–Z offsets.",
    authority,
    limits,
  },
  histories,
  reached: rackReach,
  model: ({ root, words }) => {
    const entries = ranked(words).map(indexed);
    const lengths = new Set(words.map((word) => word.length));

    return {
      rack: tiles(root),
      bracketed: tiles(root).counts,
      entries,
      byWord: new Map(entries.map((entry) => [entry.word, entry])),
      byLength: new Map(
        [...lengths].map((length) => [
          length,
          entries.filter((entry) => entry.length === length),
        ])
      ),
    };
  },
  // Copy typed counts independently so a stale bucket cannot hide behind
  // a correct entry in another view.
  driver: ({ root, words }, observe) => {
    try {
      const index = buildIndex(ranked(words));
      observe("index", {
        rack: { bag: sortedBag(root), counts: [...letterCounts(root)] },
        bracketed: [...letterCounts(`@${root}[`)],
        ...indexViews(index),
      });
    } catch (error) {
      observe("index", String(error));
    }
  },
  check: (_, trace, expected) =>
    differs("index", bags, trace[0]?.value, expected) ?? pass,
  calibrations: [
    {
      name: "collapse repeated rack letters",
      law: bags,
      history: { constructed: repeated },
      driver: ({ root, words }, observe) => {
        const index = buildIndex(ranked(words));
        observe("index", {
          rack: tiles([...new Set(root)].join("")),
          bracketed: [...letterCounts(`@${root}[`)],
          ...indexViews(index),
        });
      },
    },
  ],
});

const membership = "exact tile spending";

oracleProperty({
  id: "lexicon subwords",
  owns: ["src/lexicon.ts#fitsInCounts", "src/lexicon.ts#findSubWords"],
  law: {
    statement:
      "For every rack and dictionary, each fit and the complete sub-word collection use each available tile at most once per answer.",
    authority,
    limits,
  },
  histories,
  reached: rackReach,
  model: ({ root, words }) => ({
    fits: words.map((word) => spends(root, word)),
    matches: ranked(words)
      .filter(({ word }) => spends(root, word))
      .map(indexed),
  }),
  // Rank sorting ignores discovery order but still exposes duplicate
  // matches and changes to the ranked word returned to a solver.
  driver: ({ root, words }, observe) => {
    try {
      const index = buildIndex(ranked(words));
      observe("search", {
        fits: index.entries.map((entry) =>
          fitsInCounts(entry, letterCounts(root))
        ),
        matches: findSubWords(root, index)
          .map(snapshot)
          .toSorted((a, b) => a.rank - b.rank),
      });
    } catch (error) {
      observe("search", String(error));
    }
  },
  check: (_, trace, expected) =>
    differs("search", membership, trace[0]?.value, expected) ?? pass,
  calibrations: [
    {
      name: "reuse the same tile",
      law: membership,
      history: { constructed: repeated },
      driver: ({ root, words }, observe) => {
        const index = buildIndex(ranked(words));
        observe("search", {
          fits: words.map((word) =>
            word.split("").every((tile) => root.includes(tile))
          ),
          matches: findSubWords(root, index)
            .map(snapshot)
            .toSorted((a, b) => a.rank - b.rank),
        });
      },
    },
  ],
});

const decodeWordEntry = Schema.decodeUnknownResult(WordEntry);

// Isolate each malformed field so one rejection cannot hide another.
oracleProperty({
  id: "ranked answer decoding",
  owns: [
    "src/schema.ts#WordEntry",
    "src/schema.ts#AnswerWord",
    "src/schema.ts#NonNegativeInt",
  ],
  law: {
    statement:
      "For every strict WordEntry decode, require a 3–9 letter uppercase A–Z word and nonnegative integer rank, rejecting missing, malformed or extra fields.",
    authority: "src/schema.ts WordEntry and Effect onExcessProperty: error.",
    limits:
      "Single-field faults on plain records; no diagnostics or error ordering.",
  },
  histories: {
    ...budget,
    arbitrary: fc.record({ word: answer, rank: fc.nat(1000) }),
    states: ["lower bound", "upper bound"],
    constructed: [
      {
        name: "lower bound",
        enters: ["lower bound"],
        build: (base) => ({ ...base, rank: 0, word: base.word.slice(0, 3) }),
      },
      {
        name: "upper bound",
        enters: ["upper bound"],
        build: (base) => ({ ...base, word: base.word.padEnd(9, "Z") }),
      },
    ],
  },
  resolve: (base) => ({
    base,
    valid: [base],
    invalid: [
      { word: base.word },
      { rank: base.rank },
      { ...base, word: "AB" },
      { ...base, word: "ABCDEFGHIJ" },
      { ...base, word: base.word.toLowerCase() },
      { ...base, word: "A-B" },
      { ...base, word: 42 },
      { ...base, rank: -1 },
      { ...base, rank: 0.5 },
      { ...base, rank: "0" },
      { ...base, unexpected: true },
    ],
  }),
  reached: ({ base }) => {
    const states: string[] = [];

    if (base.word.length === 3 && base.rank === 0) {
      states.push("lower bound");
    }

    if (base.word.length === 9) {
      states.push("upper bound");
    }

    return states;
  },
  model: ({ valid, invalid }) => [
    ...valid.map(() => true),
    ...invalid.map(() => false),
  ],
  driver: ({ valid, invalid }, observe) => {
    observe(
      "return",
      [...valid, ...invalid].map((input) =>
        Result.isSuccess(decodeWordEntry(input, { onExcessProperty: "error" }))
      )
    );
  },
  check: (_, trace, expected) =>
    differs("return", "ranked answer", trace[0]?.value, expected) ?? pass,
  calibrations: [
    {
      name: "accept malformed ranked answer",
      law: "ranked answer",
      history: { constructed: "lower bound" },
      corrupt: (_, { valid, invalid }) => [
        { checkpoint: "return", value: [...valid, ...invalid].map(() => true) },
      ],
    },
  ],
});
