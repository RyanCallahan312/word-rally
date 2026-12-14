# Puzzle Compiler Data

- `words.txt`: Everyday 4–9 letter English words ordered by corpus frequency, built by intersecting the public-domain [ENABLE1](https://github.com/dolph/dictionary) dictionary with Peter Norvig's MIT-licensed Google Trillion Word frequency list (`30k.txt`) and stripping words listed in `denylist.txt`.
- `denylist.txt`: Words excluded from puzzle roots and answers (NSFW terms, profanity, slurs, and any custom blocks).
- `reviews.json`: Offline LLM quality review verdicts (`keep`, `drop`, or `trim`) applied deterministically during compilation.
