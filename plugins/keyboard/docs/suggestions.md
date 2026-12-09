# Keyboard: word suggestions

The keyboard plugin's Rust half serves the suggestion strip shown over the
keys. Everything runs locally, in a few milliseconds per keystroke, with no
model: a word list and a small ranking.

## Dictionaries

One dictionary per interface language (26, `src/languages.rs`), none bundled:
each is downloaded when the user asks for it in Settings → Keyboard, and the
interface language's on its own once (see [window.md](window.md#dictionaries)).

| Source | Languages | Licence |
|---|---|---|
| [FrequencyWords](https://github.com/hermitdave/FrequencyWords) 2018, `{lang}_50k.txt` (OpenSubtitles word counts) | 24 | CC BY-SA 4.0 |
| [Leipzig Corpora Collection](https://wortschatz.uni-leipzig.de/en/download), Wikipedia 2021 30K, `*-words.txt` in a tar.gz | Irish (`ga`), Maltese (`mt`) | CC BY 4.0 |

A download (`src/store.rs`) fetches the list (5 minutes and 64 MB at most),
then `src/prepare.rs` makes the dictionary from the raw counts:

- lower case, counts of the same word merged; Romanian cedillas `ş ţ` become
  commas `ș ț`;
- only words written in the language's script (Latin, Cyrillic, Greek); a
  final apostrophe only where the language elides (fr, it, mt: `dell'`);
- single letters only when they are among the most used words (`e`, `a`, `y`);
- Italian: the accent slips subtitles are full of (perche, perchè, piu,
  perche') fold into the right spelling, `e'` becomes `è`, and a short list
  of offensive words is left out (the keyboard learns them from a user who
  types them, it never offers them unasked);
- the 45,000 most used words are kept, at least 1,000 or the download fails.

The result is an [`fst`](https://docs.rs/fst) map written atomically to
`<words dir>/<lang>.fst`, with `<lang>.json` beside it (`words`, `source`,
`downloaded_at`). The words dir is `$SHINY_KEYBOARD_WORDS_DIR`, else
`$XDG_DATA_HOME/shiny/keyboard-words`, else
`~/.local/share/shiny/keyboard-words`. A dictionary is 120 to 500 KB and is
loaded once, the first time its language is asked for.

`words/it.txt` (an Italian list made the same way) stays as the engine's test
fixture; see [words/README.md](../words/README.md).

## Engine (`src/suggest.rs`)

Two maps: word → frequency, and the same words with accents taken off (NFD
without combining marks, plus `ł đ ħ ø ı`) → the group of words sharing that
spelling. Every search runs on the folded map, so typing without accents finds
the accented word. The folded words are stored one byte per letter (each
language's alphabet numbered from 0x21), because the `fst` Levenshtein
automaton counts a two-byte letter as two edits; this also makes Greek and
Cyrillic corrections work like Latin ones. For the typed word it gathers:

| Candidates | Example | Cost |
|---|---|---|
| completions (the word itself included) | cas → casa | 0, or 0.1 per missing accent |
| corrections within 1 edit (3–4 letters) or 2 (5+) | grazei → grazie | weighted edit distance |
| corrections from each spelling with two letters swapped | prechè → perché | a swap is 0.8 |
| completions of a prefix with one typo (4+ letters) | settimna → settimana | at least 0.5 |
| words only this user typed | lite → liteaura | 0 |

The weighted distance (`typo_cost`) is Damerau–Levenshtein where a missing or
different accent costs 0.1 and a slip onto a neighbouring key 0.45. Score =
ln(frequency) + 1.6 · ln(1 + user uses) − 3.2 · cost; a completion pays 0.6, the
typed word itself, when it is a word, gets +3. The top three are returned,
in the case the user typed (`Cas` → `Casa`, `CAS` → `CASA`).

**Autocorrect** is offered only when the typed word is not a word (not in the
list, never typed by this user), the best candidate is a correction costing at
most 1.1 and it leads the runner-up by 1.0. Two letters are never corrected:
they are a word being started.

## Routes (`src/routes.rs`)

| Route | |
|---|---|
| `GET /api/keyboard/suggest?lang&word` | `{ items, autocorrect, known, available }`; a language without a dictionary answers `available: false` with an empty strip |
| `GET /api/keyboard/dictionaries` | `{ languages: [{ lang, state, bytes, words, downloaded_at, credit, error }] }`, `state` one of `missing`, `downloading`, `installed`, `failed` |
| `POST /api/keyboard/dictionaries/:lang` | starts the download in the background and answers at once with the language's state (`downloading`) |
| `DELETE /api/keyboard/dictionaries/:lang` | deletes it; the suggestions stop for that language |
| `POST /api/keyboard/learn { lang, word }` | counts one use (`keyboard_words`, per user and language) |
| `DELETE /api/keyboard/words?lang` | forgets the learned words of one language, or all |

Learned words take part in every suggestion: the ones sharing the typed word's
first letter (up to 2,000, most used first) are read per request.

## Tests

`cargo test -p shiny-keyboard-plugin` covers loading, completions, typo and
accent corrections, autocorrect, case, learned words, speed, accent folding
in every script, the preparation of each source format, the store and the
Leipzig archive. Downloading every language for real and asking each for a
few words (network, about a minute):

```
cargo test -p shiny-keyboard-plugin --release every_language -- --ignored --nocapture
```

 A sample of
real inputs with timings:

```
cargo test -p shiny-keyboard-plugin --release sample -- --ignored --nocapture
```
