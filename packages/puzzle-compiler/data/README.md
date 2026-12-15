# Puzzle Compiler Data

- `words.txt`: Everyday 4–9 letter English words ordered by corpus frequency, built by intersecting the public-domain [ENABLE1](https://github.com/dolph/dictionary) dictionary with Peter Norvig's MIT-licensed Google Trillion Word frequency list (`30k.txt`) and stripping words listed in `denylist.txt`. Used to select recognizable everyday root words.
- `enable1.txt`: Public-domain [ENABLE1](https://github.com/dolph/dictionary) US Scrabble word list filtered to 3–9 uppercase letters (105,145 words). Used to enumerate every valid Scrabble sub-word from each puzzle's playable tiles (minus `denylist.txt`).
- `denylist.txt`: Words excluded from puzzle roots and answers (NSFW terms, profanity, slurs, and any custom blocks).
- `reviews.json`: Offline LLM quality review verdicts (`keep`, `drop`, or `trim`) applied deterministically during compilation.
