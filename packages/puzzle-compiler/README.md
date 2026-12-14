# `puzzle-compiler`

Offline puzzle generator and LLM quality-review compiler for Word Rally.

## Pipeline

1. **Algorithmic candidate generation** (`bun run --cwd packages/puzzle-compiler candidates`):
   - Reads the curated frequency-ranked 4–9 letter English lexicon in `data/words.txt` and `data/denylist.txt`.
   - Finds 5–9 letter root words with at least 8 valid 4+ letter sub-anagrams (heavy on 6, 7, and 8 letter roots, with a few 5 and 9 letter roots).
   - Assigns progressive 5-level difficulty (5–6 tiles → 6–7 → 7–8 with 1 decoy → 8–9 with 1 decoy → 9 tiles with 0–2 decoys), chooses low-friction decoy letters and discoverable hidden tiles, enforces unique letter bags and per-level visible signatures, and validates every candidate against `@word-rally/core/puzzle`.
   - Writes `data/candidates.json` (including reserve candidates so review drops backfill cleanly).

2. **One-time offline LLM quality pass** (`bun run --cwd packages/puzzle-compiler prompts`):
   - Splits `data/candidates.json` into token-efficient review batches under `data/prompts/`.
   - Review verdicts (`keep`, `drop`, or `trim` with `removeWords`) are stored in `data/reviews.json`.

3. **Compile verified catalog** (`bun run compile:puzzles`):
   - Decodes `data/candidates.json` and `data/reviews.json` with Effect Schema.
   - Applies verdicts, re-validates every puzzle against `@word-rally/core/puzzle` and the `>= 8` 4+ letter answer invariant, and emits `packages/core/src/puzzle/catalog.ts`.
   - Use `--strict-review` to require every emitted puzzle to be explicitly approved (`keep` or `trim`) in `data/reviews.json`.
