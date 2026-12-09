# Keyboard word lists

`it.txt` is one Italian word per line with how often it is used
(`word frequency`, most used first). The keyboard plugin builds its
suggestion dictionary from it at start-up (`src/suggest.rs`).

## Source and licence

Derived from **FrequencyWords** by Hermit Dave
(<https://github.com/hermitdave/FrequencyWords>, `content/2018/it/it_50k.txt`),
word counts of the OpenSubtitles 2018 corpus, licensed
[CC BY-SA 4.0](https://creativecommons.org/licenses/by-sa/4.0/). The derived
list is shared under the same licence.

`build_it.py` makes `it.txt` from the original: it keeps Italian words only,
drops a short list of offensive words (the keyboard learns them from a user
who types them, it never offers them unasked), and folds the accent slips
subtitles are full of (perche, perchè, piu, perche') into the right spelling.
