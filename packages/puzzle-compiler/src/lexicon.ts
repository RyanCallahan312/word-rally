import {
  Array as Arr,
  Function as Fn,
  Order,
  Schema,
  String as Str,
  pipe,
} from "effect";

import { AnswerWord } from "./schema.ts";
import type { WordEntryData } from "./schema.ts";

const isAnswerWord = Schema.is(AnswerWord);
const alphabetSize = 26;
const charA = 65;

export const letterCounts = (word: string): Uint8Array => {
  const counts = new Uint8Array(alphabetSize);

  for (let i = 0; i < word.length; i += 1) {
    const code = (word.codePointAt(i) ?? 0) - charA;

    if (code >= 0 && code < alphabetSize) {
      counts[code] = (counts[code] ?? 0) + 1;
    }
  }

  return counts;
};

export const sortedBag = (word: string): string =>
  pipe(
    word,
    Arr.fromIterable,
    Arr.sortWith(Fn.identity, Order.String),
    Arr.join("")
  );

export const parseDenylist = (text: string): ReadonlySet<string> => {
  const denied = new Set<string>();

  for (const raw of text.split(/\r?\n/u)) {
    const line = Str.trim(raw);

    if (!line || line.startsWith("#")) {
      continue;
    }

    const token = Str.toUpperCase(line.split(/\s+/u)[0] ?? "");

    if (token) {
      denied.add(token);
    }
  }

  return denied;
};

export const parseWordList = (
  text: string,
  denylist?: ReadonlySet<string>
): readonly WordEntryData[] => {
  const seen = new Set<string>();
  const entries: WordEntryData[] = [];
  let rank = 0;

  for (const raw of text.split(/\r?\n/u)) {
    const line = Str.trim(raw);

    if (!line || line.startsWith("#")) {
      continue;
    }

    const word = Str.toUpperCase(line.split(/[\s,]+/u)[0] ?? "");

    if (!isAnswerWord(word) || denylist?.has(word) || seen.has(word)) {
      continue;
    }

    seen.add(word);
    entries.push({ word, rank });
    rank += 1;
  }

  return entries;
};

const uniqueCodes = (counts: Uint8Array): readonly number[] => {
  const codes: number[] = [];

  for (let i = 0; i < alphabetSize; i += 1) {
    if ((counts[i] ?? 0) > 0) {
      codes.push(i);
    }
  }

  return codes;
};

const indexWord = (entry: WordEntryData) => {
  const counts = letterCounts(entry.word);

  return {
    word: entry.word,
    rank: entry.rank,
    length: entry.word.length,
    counts,
    unique: uniqueCodes(counts),
    bag: sortedBag(entry.word),
  };
};

export type IndexedWord = ReturnType<typeof indexWord>;

export const buildIndex = (entries: readonly WordEntryData[]) => {
  const indexed: IndexedWord[] = [];
  const byWord = new Map<string, IndexedWord>();
  const byLength = new Map<number, IndexedWord[]>();

  for (const entry of entries) {
    const item = indexWord(entry);
    indexed.push(item);
    byWord.set(item.word, item);

    const bucket = byLength.get(item.length) ?? [];
    bucket.push(item);
    byLength.set(item.length, bucket);
  }

  return {
    entries: indexed,
    byWord,
    byLength,
  };
};

export type LexiconIndex = ReturnType<typeof buildIndex>;

export const fitsInCounts = (
  candidate: IndexedWord,
  available: Uint8Array
): boolean => {
  for (const code of candidate.unique) {
    if ((candidate.counts[code] ?? 0) > (available[code] ?? 0)) {
      return false;
    }
  }

  return true;
};

export const findSubWords = (
  root: string,
  index: LexiconIndex
): readonly IndexedWord[] => {
  const available = letterCounts(root);
  const maxLength = root.length;
  const matches: IndexedWord[] = [];

  for (const entry of index.entries) {
    if (entry.length <= maxLength && fitsInCounts(entry, available)) {
      matches.push(entry);
    }
  }

  return matches;
};
