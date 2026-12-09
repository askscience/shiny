//! Word suggestions for the virtual keyboard.
//!
//! A [`Lexicon`] is one language's word list (word → frequency) held as an
//! `fst::Map`: a compact, sorted automaton that answers "every word starting
//! with `cas`" and "every word within one or two edits of `csa`" in well under
//! a millisecond. [`Lexicon::suggest`] merges three kinds of candidates for the
//! word being typed and ranks them:
//!
//! - **completions**: words that start with what was typed (`cas` → `casa`);
//! - **corrections**: whole words a typo or two away (`csa` → `casa`), where a
//!   slip onto a neighbouring key costs less than any other edit;
//! - **typo completions**: completions of a corrected prefix (`csaa` → `casale`),
//!   only for prefixes long enough to mean something.
//!
//! The score is the word's log frequency, plus what the user's own typing
//! taught (`user` counts), minus a cost per edit. When the typed word is not a
//! word at all and the best candidate is a cheap correction that clearly leads,
//! it is offered as the `autocorrect` the keyboard applies on space.

use std::collections::HashMap;

use fst::automaton::{Automaton, Levenshtein, Str};
use fst::{IntoStreamer, Map, MapBuilder, Streamer};

/// How many suggestions the keyboard strip shows.
pub const STRIP: usize = 3;

/// Per-edit cost, in log-frequency units (e ≈ 2.7× rarer per unit).
const EDIT_COST: f32 = 3.2;
/// A substitution onto a neighbouring key: a slip, not a different word.
const NEIGHBOUR_COST: f32 = 0.45;
/// A completion is a guess at the rest of the word: it must be a little more
/// frequent than the word typed so far to beat it.
const COMPLETION_COST: f32 = 0.6;
/// The typed word itself, when it is a word: kept visible and preferred.
const EXACT_BONUS: f32 = 3.0;
/// Weight of the user's own uses of a word.
const USER_WEIGHT: f32 = 1.6;
/// Frequency one use of a word only the user knows is worth.
const USER_ONLY_FREQ: u64 = 2000;
/// Autocorrect needs this much score over the runner-up.
const AUTOCORRECT_MARGIN: f32 = 1.0;

/// QWERTY rows (the Italian layout adds è and ù at the ends).
const ROWS: [&str; 3] = ["qwertyuiopè", "asdfghjklù", "zxcvbnm"];

pub struct Lexicon {
    /// word → frequency.
    map: Map<Vec<u8>>,
    /// The same words without accents → index into `groups`. Every search
    /// runs here: the automata then only ever see plain letters, and typing
    /// without accents finds the accented word (perche → perché).
    folded: Map<Vec<u8>>,
    /// The words sharing one folded spelling (papa, papà), with frequencies.
    groups: Vec<Vec<(String, u64)>>,
}

#[derive(Debug, Clone, PartialEq, serde::Serialize)]
pub struct Suggestions {
    /// Best first, at most [`STRIP`].
    pub items: Vec<String>,
    /// The word to put in place of the typed one when space is pressed.
    pub autocorrect: Option<String>,
    /// The typed word is a word (in the list or taught by the user).
    pub known: bool,
}

fn build_map(entries: impl Iterator<Item = (String, u64)>) -> Map<Vec<u8>> {
    let mut builder = MapBuilder::memory();
    for (k, v) in entries {
        // Callers pass sorted, unique keys, so insert cannot fail.
        let _ = builder.insert(k, v);
    }
    let bytes = builder.into_inner().unwrap_or_default();
    Map::new(bytes).unwrap_or_default()
}

impl Lexicon {
    /// Build from lines of `word frequency`. Words are lower-cased; a word
    /// listed twice keeps its higher count.
    pub fn from_list(text: &str) -> Lexicon {
        let mut words: Vec<(String, u64)> = text
            .lines()
            .filter_map(|line| {
                let mut it = line.split_whitespace();
                let w = it.next()?.to_lowercase();
                let f = it.next()?.parse::<u64>().ok()?;
                Some((w, f))
            })
            .collect();
        words.sort_by(|a, b| a.0.cmp(&b.0).then(b.1.cmp(&a.1)));
        words.dedup_by(|a, b| a.0 == b.0);

        let mut by_fold: Vec<(String, (String, u64))> =
            words.iter().map(|(w, f)| (fold(w), (w.clone(), *f))).collect();
        by_fold.sort_by(|a, b| a.0.cmp(&b.0));
        let mut groups: Vec<Vec<(String, u64)>> = Vec::new();
        let mut keys: Vec<(String, u64)> = Vec::new();
        for (k, entry) in by_fold {
            if keys.last().map(|(last, _)| last) == Some(&k) {
                if let Some(g) = groups.last_mut() {
                    g.push(entry);
                }
            } else {
                keys.push((k, groups.len() as u64));
                groups.push(vec![entry]);
            }
        }

        Lexicon {
            map: build_map(words.into_iter()),
            folded: build_map(keys.into_iter()),
            groups,
        }
    }

    pub fn len(&self) -> usize {
        self.map.len()
    }

    pub fn is_empty(&self) -> bool {
        self.map.is_empty()
    }

    pub fn freq(&self, word: &str) -> Option<u64> {
        self.map.get(word.to_lowercase())
    }

    /// Every word whose folded spelling the automaton accepts.
    fn each<A: Automaton>(&self, aut: A, mut f: impl FnMut(&str, u64)) {
        let mut stream = self.folded.search(aut).into_stream();
        while let Some((_, idx)) = stream.next() {
            if let Some(group) = self.groups.get(idx as usize) {
                for (w, freq) in group {
                    f(w, *freq);
                }
            }
        }
    }

    /// Suggestions for `typed` (the letters before the caret). `user` maps
    /// lower-case words to how often this user typed them; words only the
    /// user knows take part too.
    pub fn suggest(&self, typed: &str, user: &HashMap<String, u32>) -> Suggestions {
        let lower = typed.to_lowercase();
        let plain = fold(&lower);
        let n = lower.chars().count();
        if n == 0 {
            return Suggestions { items: Vec::new(), autocorrect: None, known: false };
        }
        let known = self.map.contains_key(&lower) || user.contains_key(&lower);

        // word → (score, edit cost); the best way to reach each word wins.
        let mut best: HashMap<String, (f32, f32)> = HashMap::new();
        let mut offer = |word: &str, freq: u64, cost: f32, extra: f32| {
            let boost = user.get(word).map_or(0.0, |&c| USER_WEIGHT * (1.0 + c as f32).ln());
            let score = (1.0 + freq as f32).ln() + boost + extra - EDIT_COST * cost;
            let slot = best.entry(word.to_string()).or_insert((f32::MIN, cost));
            if score > slot.0 {
                *slot = (score, cost);
            }
        };
        let head = |w: &str| -> String { w.chars().take(n).collect() };

        // Completions, the typed word itself included (accents aside:
        // perch → perché costs only the accent).
        self.each(Str::new(&plain).starts_with(), |w, f| {
            if w == lower {
                offer(w, f, 0.0, EXACT_BONUS);
            } else {
                let cost = typo_cost(&lower, &head(w));
                let extra = if w.chars().count() == n { 0.0 } else { -COMPLETION_COST };
                offer(w, f, cost, extra);
            }
        });

        // Corrections: whole words a few edits away. 
        // Two letters are a word being started, not a typo to fix.
        let reach = match n {
            0..=2 => 0,
            3..=4 => 1,
            _ => 2,
        };
        let mut correction = |w: &str, f: u64| {
            if w == lower {
                return;
            }
            let cost = typo_cost(&lower, w);
            if cost <= reach as f32 {
                offer(w, f, cost, 0.0);
            }
        };
        if reach > 0 {
            if let Ok(lev) = Levenshtein::new(&plain, reach) {
                self.each(&lev, &mut correction);
            }
        }

        // Two letters typed the wrong way round count as one slip, but as two
        // edits to the automaton: search from each swapped spelling as well,
        // so a swap plus one more slip (comunqeu → comunque) stays in reach.
        if n >= 4 {
            let chars: Vec<char> = plain.chars().collect();
            for i in 0..chars.len().saturating_sub(1) {
                if chars[i] == chars[i + 1] {
                    continue;
                }
                let mut swapped = chars.clone();
                swapped.swap(i, i + 1);
                let swapped: String = swapped.into_iter().collect();
                if let Ok(lev) = Levenshtein::new(&swapped, 1) {
                    self.each(&lev, &mut correction);
                }
            }
        }

        // Completions of a prefix with one typo, once the prefix says enough.
        if n >= 4 {
            if let Ok(lev) = Levenshtein::new(&plain, 1) {
                self.each(lev.starts_with(), |w, f| {
                    if fold(w).starts_with(&plain) {
                        return; // already a plain completion
                    }
                    let cost = typo_cost(&lower, &head(w)).max(0.5);
                    offer(w, f, cost, -COMPLETION_COST);
                });
            }
        }

        // Words only this user typed.
        for (w, &c) in user {
            if w.starts_with(&lower) && !self.map.contains_key(w) {
                let extra = if *w == lower { EXACT_BONUS } else { -COMPLETION_COST };
                // Not in the list: count each use as a mid-frequency word's
                // worth, so a name typed a few times soon shows up.
                offer(w, USER_ONLY_FREQ * u64::from(c), 0.0, extra);
            }
        }

        let mut ranked: Vec<(String, f32, f32)> =
            best.into_iter().map(|(w, (s, c))| (w, s, c)).collect();
        ranked.sort_by(|a, b| b.1.total_cmp(&a.1).then_with(|| a.0.cmp(&b.0)));

        let autocorrect = match ranked.as_slice() {
            [first, rest @ ..] if !known && n >= 2 && first.2 > 0.0 && first.2 <= 1.1 => {
                let margin = rest.first().map_or(f32::MAX, |second| first.1 - second.1);
                (margin >= AUTOCORRECT_MARGIN).then(|| match_case(typed, &first.0))
            }
            _ => None,
        };

        let items = ranked.into_iter().take(STRIP).map(|(w, _, _)| match_case(typed, &w)).collect();
        Suggestions { items, autocorrect, known }
    }
}

/// A word with its accents taken off: perché → perche.
fn fold(w: &str) -> String {
    w.chars().map(base).collect()
}

/// Where a key sits on the keyboard, for the neighbour discount.
fn key_pos(c: char) -> Option<(i32, i32)> {
    ROWS.iter().enumerate().find_map(|(r, row)| {
        row.chars().position(|k| k == c).map(|col| (r as i32, col as i32))
    })
}

fn neighbours(a: char, b: char) -> bool {
    match (key_pos(a), key_pos(b)) {
        // Rows are staggered: a key touches two keys in the rows around it.
        // Each row sits a little to the right of the one above, so a key
        // touches the keys at its own column and one to the left in the row
        // below (w: a, s), and at its own column and one to the right above.
        (Some((ra, ca)), Some((rb, cb))) => match rb - ra {
            0 => (ca - cb).abs() == 1,
            1 => ca - cb == 0 || ca - cb == 1,
            -1 => cb - ca == 0 || cb - ca == 1,
            _ => false,
        },
        _ => false,
    }
}

/// Accents are the same key to the eye: e/è/é, a/à, …
fn base(c: char) -> char {
    match c {
        'à' | 'á' => 'a',
        'è' | 'é' => 'e',
        'ì' | 'í' => 'i',
        'ò' | 'ó' => 'o',
        'ù' | 'ú' => 'u',
        _ => c,
    }
}

/// Edit distance (Damerau: a swap of two letters is one edit) where a slip
/// onto a neighbouring key or a missing accent costs less than a full edit.
pub fn typo_cost(typed: &str, word: &str) -> f32 {
    let a: Vec<char> = typed.chars().collect();
    let b: Vec<char> = word.chars().collect();
    let (n, m) = (a.len(), b.len());
    let mut d = vec![vec![0f32; m + 1]; n + 1];
    for (i, row) in d.iter_mut().enumerate() {
        row[0] = i as f32;
    }
    for (j, cell) in d[0].iter_mut().enumerate() {
        *cell = j as f32;
    }
    for i in 1..=n {
        for j in 1..=m {
            let sub = if a[i - 1] == b[j - 1] {
                0.0
            } else if base(a[i - 1]) == base(b[j - 1]) {
                0.25
            } else if neighbours(a[i - 1], b[j - 1]) {
                NEIGHBOUR_COST
            } else {
                1.0
            };
            let mut v = (d[i - 1][j] + 1.0).min(d[i][j - 1] + 1.0).min(d[i - 1][j - 1] + sub);
            if i > 1 && j > 1 && a[i - 1] == b[j - 2] && a[i - 2] == b[j - 1] {
                v = v.min(d[i - 2][j - 2] + 0.8);
            }
            d[i][j] = v;
        }
    }
    d[n][m]
}

/// Give `word` the case the user typed: `Cas` → `Casa`, `CAS` → `CASA`.
fn match_case(typed: &str, word: &str) -> String {
    let letters: Vec<char> = typed.chars().filter(|c| c.is_alphabetic()).collect();
    if letters.len() > 1 && letters.iter().all(|c| c.is_uppercase()) {
        return word.to_uppercase();
    }
    if letters.first().is_some_and(|c| c.is_uppercase()) {
        let mut cs = word.chars();
        return match cs.next() {
            Some(f) => f.to_uppercase().chain(cs).collect(),
            None => String::new(),
        };
    }
    word.to_string()
}

#[cfg(test)]
mod tests {
    use super::*;

    fn it() -> Lexicon {
        Lexicon::from_list(include_str!("../words/it.txt"))
    }

    fn none() -> HashMap<String, u32> {
        HashMap::new()
    }

    #[test]
    fn loads_the_italian_list() {
        let lx = it();
        assert!(lx.len() > 30_000);
        assert!(lx.freq("casa").is_some());
        assert!(lx.freq("dell'").is_some());
    }

    #[test]
    fn completes_a_prefix() {
        let s = it().suggest("cas", &none());
        assert!(s.items.iter().any(|w| w == "casa"), "{s:?}");
        assert_eq!(s.items.len(), STRIP);
    }

    #[test]
    fn keeps_a_real_word_first_and_never_autocorrects_it() {
        let s = it().suggest("casa", &none());
        assert_eq!(s.items[0], "casa", "{s:?}");
        assert!(s.known);
        assert_eq!(s.autocorrect, None);
    }

    #[test]
    fn corrects_typos() {
        let lx = it();
        for (typo, want) in [("csa", "casa"), ("prechè", "perché"), ("comunqeu", "comunque"), ("grazei", "grazie"), ("bello", "bello"), ("amcio", "amico")] {
            let s = lx.suggest(typo, &none());
            assert!(s.items.iter().any(|w| w == want), "{typo}: {s:?}");
        }
    }

    #[test]
    fn autocorrects_a_clear_slip() {
        let s = it().suggest("grazei", &none());
        assert_eq!(s.autocorrect.as_deref(), Some("grazie"), "{s:?}");
    }

    #[test]
    fn a_missing_accent_is_nearly_free() {
        assert!(typo_cost("perche", "perché") < 0.5);
        let s = it().suggest("perche", &none());
        assert_eq!(s.items[0], "perché", "{s:?}");
    }

    #[test]
    fn neighbouring_keys_cost_less() {
        assert!(typo_cost("cqsa", "casa") < typo_cost("cpsa", "casa"));
    }

    #[test]
    fn follows_the_typed_case() {
        let s = it().suggest("Cas", &none());
        assert!(s.items.iter().all(|w| w.starts_with('C')), "{s:?}");
        let s = it().suggest("CAS", &none());
        assert!(s.items.iter().all(|w| w.chars().all(|c| !c.is_lowercase())), "{s:?}");
    }

    #[test]
    fn learns_the_users_words() {
        let mut user = none();
        user.insert("liteaura".into(), 3);
        let s = it().suggest("litea", &user);
        assert_eq!(s.items[0], "liteaura", "{s:?}");
        let s = it().suggest("lite", &user);
        assert!(s.items.iter().any(|w| w == "liteaura"), "{s:?}");
        let s = it().suggest("liteaura", &user);
        assert!(s.known && s.autocorrect.is_none(), "{s:?}");
    }

    #[test]
    fn empty_and_unknown_input() {
        let lx = it();
        assert!(lx.suggest("", &none()).items.is_empty());
        let s = lx.suggest("xqzw", &none());
        assert!(!s.known);
    }

    #[test]
    fn is_fast_enough_for_every_keystroke() {
        let lx = it();
        let t = std::time::Instant::now();
        for w in ["c", "ca", "cas", "casz", "comunqeu", "prechè", "sfortunatamenet"] {
            let _ = lx.suggest(w, &none());
        }
        assert!(t.elapsed().as_millis() < 300, "{:?}", t.elapsed());
    }
}

#[cfg(test)]
mod sample {
    /// `cargo test -p shiny-keyboard-plugin --release sample -- --ignored --nocapture`
    #[test]
    #[ignore]
    fn print_samples() {
        let lx = super::Lexicon::from_list(include_str!("../words/it.txt"));
        let none = std::collections::HashMap::new();
        for w in ["c", "ca", "cas", "csa", "pe", "perc", "perche", "citta", "domani", "doma", "dmoani", "grazei", "ciao", "cioa", "buon", "buongiorn", "bgiorno", "Mart", "piu", "qualcsoa", "settimna", "appuntamneto", "ristoarnte", "sfortunatamente", "l", "dell", "xyz", "andaimo", "facciamo", "fcciamo", "vedimao"] {
            let t = std::time::Instant::now();
            let s = lx.suggest(w, &none);
            println!("{w:>16} {:>6}µs  {:?}  auto={:?} known={}", t.elapsed().as_micros(), s.items, s.autocorrect, s.known);
        }
    }
}
