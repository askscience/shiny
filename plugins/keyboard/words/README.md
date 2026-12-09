# Keyboard word lists

The keyboard plugin bundles no dictionary: each language's is downloaded on
request and prepared by `src/prepare.rs` (see
[docs/suggestions.md](../docs/suggestions.md#dictionaries)).

`it.txt` is the engine's test fixture: one Italian word per line with how
often it is used (`word frequency`, most used first), made the same way.

## Sources and licences

- **FrequencyWords** by Hermit Dave
  (<https://github.com/hermitdave/FrequencyWords>, `content/2018/<lang>/<lang>_50k.txt`),
  word counts of the OpenSubtitles 2018 corpus, licensed
  [CC BY-SA 4.0](https://creativecommons.org/licenses/by-sa/4.0/). `it.txt`
  and the downloaded dictionaries made from it are shared under the same
  licence.
- **Leipzig Corpora Collection** (<https://wortschatz.uni-leipzig.de/en/download>),
  Wikipedia 2021 30K corpora for Irish and Maltese, licensed
  [CC BY 4.0](https://creativecommons.org/licenses/by/4.0/).
