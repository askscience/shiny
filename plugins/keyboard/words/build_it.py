#!/usr/bin/env python3
"""Build plugins/keyboard/words/it.txt from FrequencyWords' it_50k.txt.

    curl -sSfLO https://raw.githubusercontent.com/hermitdave/FrequencyWords/master/content/2018/it/it_50k.txt
    python3 plugins/keyboard/words/build_it.py it_50k.txt > plugins/keyboard/words/it.txt

The list counts words in film subtitles, which often drop or bend accents
("perche", "perchè", "piu"). Those spellings are folded into the right one so
the keyboard suggests (and corrects to) "perché", "più":

- of the accented spellings of one word, the most used absorbs the others
  (perchè → perché, caffé → caffè);
- an unaccented spelling is folded into the accented one when that is used
  at least a quarter as often (piu → più, citta → città), unless both are
  words (papa, meta, menu) or it is a short word with its own meaning
  (ne/né, se/sé, da/dà);
- an apostrophe written for the accent folds the same way (perche' → perché).
"""
import re
import sys

KEEP = 40000
WORD = re.compile(r"^[a-zàèéìíòóùç]+'?$")
SINGLES = set("aeèioò")
ACCENT = {'à': 'a', 'è': 'e', 'é': 'e', 'ì': 'i', 'í': 'i', 'ò': 'o', 'ó': 'o', 'ù': 'u', 'ú': 'u'}
BOTH_WORDS = {'papa', 'meta', 'menu', 'pero', 'mori', 'rene', 'merce', 'ali', 'andre'}
ALIASES = {"e'": 'è', 'pò': "po'"}
# Never offered unasked (a user who types them teaches them to the keyboard).
OFFENSIVE = {
    'cazzo', 'cazzi', 'cazzate', 'cazzata', 'cazzone', 'merda', 'merde', 'stronzo', 'stronza',
    'stronzi', 'stronze', 'stronzate', 'puttana', 'puttane', 'puttanate', 'troia', 'troie',
    'vaffanculo', 'fanculo', 'fottuto', 'fottuta', 'fottuti', 'fottere', 'fottiti', 'fottuto',
    'scopare', 'scopato', 'coglione', 'coglioni', 'cogliona', 'figa', 'fica', 'minchia',
    'frocio', 'froci', 'negro', 'negri', 'troione', 'bastardo', 'bastarda', 'bastardi',
    'culo', 'incazzato', 'incazzata', 'cazzo\'', 'sfigato', 'zoccola', 'zoccole',
}
# An apostrophe standing in for the accent: perche' → perché, piu' → più.
APOSTROPHE_ACCENT = {'a': 'à', 'e': 'è', 'i': 'ì', 'o': 'ò', 'u': 'ù'}


def plain(w):
    return w[:-1] + ACCENT[w[-1]] if w and w[-1] in ACCENT else w


def main(path):
    freq = {}
    order = []
    for line in open(path, encoding='utf-8'):
        parts = line.split()
        if len(parts) != 2:
            continue
        w, f = parts[0], int(parts[1])
        w = ALIASES.get(w, w)
        if not WORD.match(w) or (len(w) == 1 and w not in SINGLES) or w in OFFENSIVE:
            continue
        if w not in freq:
            order.append(w)
        freq[w] = freq.get(w, 0) + f

    # Accented spellings of one word: the most used absorbs the rest.
    groups = {}
    for w in order:
        if w[-1] in ACCENT:
            groups.setdefault(plain(w), []).append(w)
    for base, forms in groups.items():
        forms.sort(key=lambda w: -freq[w])
        main_form = forms[0]
        for other in forms[1:]:
            freq[main_form] += freq.pop(other)
        # The bare spelling folds in when the accented one is common.
        if (base in freq and len(base) >= 3 and base not in BOTH_WORDS
                and freq[main_form] * 4 >= freq[base]):
            freq[main_form] += freq.pop(base)

    # perche' / piu': fold into the accented word when there is one.
    for w in list(freq):
        if len(w) > 2 and w.endswith("'") and w[-2] in APOSTROPHE_ACCENT:
            stem = w[:-2]
            target = next((stem + a for a in ACCENT if ACCENT[a] == w[-2] and stem + a in freq), None)
            if target:
                freq[target] += freq.pop(w)

    words = sorted(freq.items(), key=lambda kv: -kv[1])[:KEEP]
    out = sys.stdout
    for w, f in words:
        out.write(f"{w} {f}\n")


if __name__ == '__main__':
    main(sys.argv[1] if len(sys.argv) > 1 else 'it_50k.txt')
