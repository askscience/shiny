//! What the user lets the desktop search keep: the `search.settings`
//! preference, written by Settings > Launcher (web/js/preferences.js).
//!
//! The defaults are deliberately light: file and folder names, and the
//! titles of what the plugins offer at the level each plugin declares (mail
//! declares `off`). Contents are only read and kept when the user asks.

use std::collections::BTreeMap;

use serde::Deserialize;
use sqlx::SqlitePool;

/// The preference key (`user_preferences.key`).
pub const KEY: &str = "search.settings";

/// How much of a source the index keeps.
#[derive(Debug, Clone, Copy, PartialEq, Eq, PartialOrd, Ord, Deserialize)]
#[serde(rename_all = "lowercase")]
pub enum Level {
    /// Nothing: the source is not indexed and not searched.
    Off,
    /// Names, titles and subtitles.
    Titles,
    /// Titles and the text inside.
    Contents,
}

impl Level {
    pub fn parse(text: &str) -> Option<Level> {
        match text.trim() {
            "off" => Some(Level::Off),
            "titles" | "names" => Some(Level::Titles),
            "contents" => Some(Level::Contents),
            _ => None,
        }
    }

    pub fn as_str(self) -> &'static str {
        match self {
            Level::Off => "off",
            Level::Titles => "titles",
            Level::Contents => "contents",
        }
    }
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct SearchSettings {
    /// The whole desktop search (files and plugins). Off: the launcher only
    /// filters its plugins, and the index is emptied.
    pub enabled: bool,
    /// The home's files and folders.
    pub files: Level,
    /// Hidden files and folders (names starting with a dot).
    pub hidden: bool,
    /// Folders of the home left out (paths relative to the home).
    pub exclude: Vec<String>,
    /// The user's choice per plugin; a plugin missing here uses its default.
    pub plugins: BTreeMap<String, Level>,
}

impl Default for SearchSettings {
    fn default() -> Self {
        SearchSettings {
            enabled: true,
            files: Level::Titles,
            hidden: false,
            exclude: Vec::new(),
            plugins: BTreeMap::new(),
        }
    }
}

#[derive(Deserialize, Default)]
struct Wire {
    enabled: Option<bool>,
    files: Option<String>,
    hidden: Option<bool>,
    #[serde(default)]
    exclude: Vec<String>,
    #[serde(default)]
    plugins: BTreeMap<String, String>,
}

impl SearchSettings {
    /// Read the stored JSON; anything missing or unreadable keeps its default.
    pub fn from_json(raw: &str) -> SearchSettings {
        let wire: Wire = serde_json::from_str(raw).unwrap_or_default();
        let d = SearchSettings::default();
        SearchSettings {
            enabled: wire.enabled.unwrap_or(d.enabled),
            files: wire
                .files
                .as_deref()
                .and_then(Level::parse)
                .unwrap_or(d.files),
            hidden: wire.hidden.unwrap_or(d.hidden),
            exclude: wire
                .exclude
                .iter()
                .map(|p| p.trim().trim_matches('/').to_string())
                .filter(|p| !p.is_empty() && !p.split('/').any(|part| part == ".."))
                .take(64)
                .collect(),
            plugins: wire
                .plugins
                .iter()
                .filter_map(|(name, level)| Level::parse(level).map(|l| (name.clone(), l)))
                .collect(),
        }
    }

    /// The level for the home's files (off when the search is off).
    pub fn files_level(&self) -> Level {
        if self.enabled {
            self.files
        } else {
            Level::Off
        }
    }

    /// The level for one plugin, given the default its manifest declares.
    pub fn plugin_level(&self, name: &str, declared: &str) -> Level {
        if !self.enabled {
            return Level::Off;
        }
        self.plugins
            .get(name)
            .copied()
            .or_else(|| Level::parse(declared))
            .unwrap_or(Level::Off)
    }

    /// What the files were indexed with: a change rebuilds them.
    pub fn files_fingerprint(&self) -> String {
        format!(
            "files:{}:{}:{}",
            self.files_level().as_str(),
            self.hidden,
            self.exclude.join("|")
        )
    }
}

pub async fn load(pool: &SqlitePool, user_id: &str) -> SearchSettings {
    let raw: Option<String> =
        sqlx::query_scalar("SELECT value FROM user_preferences WHERE user_id = ? AND key = ?")
            .bind(user_id)
            .bind(KEY)
            .fetch_optional(pool)
            .await
            .ok()
            .flatten();
    raw.map(|raw| SearchSettings::from_json(&raw))
        .unwrap_or_default()
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn defaults_are_light() {
        let s = SearchSettings::from_json("");
        assert_eq!(s.files_level(), Level::Titles);
        assert!(!s.hidden);
        assert_eq!(s.plugin_level("notes", "titles"), Level::Titles);
        assert_eq!(s.plugin_level("mail", "off"), Level::Off);
    }

    #[test]
    fn the_user_choice_wins_and_off_turns_everything_off() {
        let s = SearchSettings::from_json(
            r#"{"files":"contents","plugins":{"mail":"titles","notes":"off"},"exclude":["/Private/","../x"]}"#,
        );
        assert_eq!(s.files_level(), Level::Contents);
        assert_eq!(s.plugin_level("mail", "off"), Level::Titles);
        assert_eq!(s.plugin_level("notes", "titles"), Level::Off);
        assert_eq!(s.exclude, vec!["Private".to_string()]);
        let off = SearchSettings::from_json(r#"{"enabled":false,"files":"contents"}"#);
        assert_eq!(off.files_level(), Level::Off);
        assert_eq!(off.plugin_level("notes", "titles"), Level::Off);
    }
}
