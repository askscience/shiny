# Keyboard: word suggestions

The keyboard plugin's Rust half serves the suggestion strip shown over the
keys. Everything runs locally, in a few milliseconds per keystroke, with no
model: a word list and a small ranking.

## Data

`words/it.txt`: about 40,000 Italian words with their frequency, derived from
FrequencyWords (OpenSubtitles 2018, CC BY-SA 4.0); see
[words/README.md](../words/README.md) and `words/build_it.py` for how it is
cleaned. The list is compiled into the plugin binary and loaded into an
[`fst`](https://docs.rs/fst) map the first time Italian is asked for.

## Engine (`src/suggest.rs`)

Two maps: word → frequency, and the same words with accents taken off →
the group of words sharing that spelling. Every search runs on the folded map,
so typing without accents finds the accented word and the automata only see
plain letters. For the typed word it gathers:

| Candidates | Example | Cost |
|---|---|---|
| completions (the word itself included) | cas → casa | 0, or 0.25 per missing accent |
| corrections within 1 edit (3–4 letters) or 2 (5+) | grazei → grazie | weighted edit distance |
| corrections from each spelling with two letters swapped | prechè → perché | a swap is 0.8 |
| completions of a prefix with one typo (4+ letters) | settimna → settimana | at least 0.5 |
| words only this user typed | lite → liteaura | 0 |

The weighted distance (`typo_cost`) is Damerau–Levenshtein where a missing or
different accent costs 0.25 and a slip onto a neighbouring key 0.45. Score =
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
| `GET /api/keyboard/suggest?lang&word` | `{ items, autocorrect, known }`; a language without a list answers with an empty strip |
| `POST /api/keyboard/learn { lang, word }` | counts one use (`keyboard_words`, per user and language) |
| `DELETE /api/keyboard/words?lang` | forgets the learned words of one language, or all |

Learned words take part in every suggestion: the ones sharing the typed word's
first letter (up to 2,000, most used first) are read per request.

## Tests

`cargo test -p shiny-keyboard-plugin` covers loading, completions, typo and
accent corrections, autocorrect, case, learned words and speed. A sample of
real inputs with timings:

```
cargo test -p shiny-keyboard-plugin --release sample -- --ignored --nocapture
```
