//! The home's files and folders, for the `files` source.
//!
//! A scan walks the home (not following links), compares each entry's
//! modification time with what the index holds, and rewrites only what
//! changed; entries that are gone leave the index. Names and folders are
//! cheap (one `stat` each); contents are read only at the "contents" level,
//! only for files that can give text and are not too large.

use std::collections::HashMap;
use std::path::{Path, PathBuf};
use std::time::UNIX_EPOCH;

use super::settings::{Level, SearchSettings};
use super::store::Row;

/// The most entries one scan looks at.
const MAX_ENTRIES: usize = 150_000;
const MAX_DEPTH: usize = 16;
/// Folders never indexed: caches, version control, build output, the trash.
const SKIP: &[&str] = &[
    ".Trash",
    ".cache",
    ".git",
    ".hg",
    ".svn",
    "node_modules",
    "__pycache__",
    ".venv",
    "venv",
    "target",
    ".shiny",
    ".local",
    ".npm",
    ".cargo",
    ".rustup",
    "snap",
    ".thumbnails",
];

#[derive(Debug, Clone)]
pub struct Entry {
    /// Path relative to the home, with `/`.
    pub rel: String,
    pub name: String,
    pub dir: bool,
    pub mtime: i64,
    pub size: u64,
}

/// Every entry of the home the settings let in.
pub fn walk(home: &Path, settings: &SearchSettings) -> Vec<Entry> {
    let mut out = Vec::new();
    let mut stack: Vec<(PathBuf, String, usize)> = vec![(home.to_path_buf(), String::new(), 0)];
    while let Some((dir, rel, depth)) = stack.pop() {
        let Ok(read) = std::fs::read_dir(&dir) else {
            continue;
        };
        for entry in read.flatten() {
            if out.len() >= MAX_ENTRIES {
                return out;
            }
            let name = entry.file_name().to_string_lossy().into_owned();
            if SKIP.contains(&name.as_str()) || (name.starts_with('.') && !settings.hidden) {
                continue;
            }
            let child_rel = if rel.is_empty() {
                name.clone()
            } else {
                format!("{rel}/{name}")
            };
            if settings
                .exclude
                .iter()
                .any(|x| child_rel == *x || child_rel.starts_with(&format!("{x}/")))
            {
                continue;
            }
            // symlink_metadata: a link is listed but never followed.
            let Ok(meta) = entry.path().symlink_metadata() else {
                continue;
            };
            let dir_entry = meta.is_dir();
            if !dir_entry && !meta.is_file() {
                continue;
            }
            let mtime = meta
                .modified()
                .ok()
                .and_then(|t| t.duration_since(UNIX_EPOCH).ok())
                .map(|d| d.as_secs() as i64)
                .unwrap_or(0);
            out.push(Entry {
                rel: child_rel.clone(),
                name,
                dir: dir_entry,
                mtime,
                size: meta.len(),
            });
            if dir_entry && depth + 1 < MAX_DEPTH {
                stack.push((entry.path(), child_rel, depth + 1));
            }
        }
    }
    out
}

/// What a scan changes: rows to write and keys to drop.
pub struct Changes {
    pub put: Vec<Row>,
    pub gone: Vec<String>,
}

/// Compare a walk with the stamps the index holds and build the rows of
/// what changed (reading contents at the "contents" level).
pub fn diff(home: &Path, entries: &[Entry], known: &HashMap<String, i64>, level: Level) -> Changes {
    let mut seen = std::collections::HashSet::with_capacity(entries.len());
    let mut put = Vec::new();
    for e in entries {
        seen.insert(e.rel.as_str());
        if known.get(&e.rel) == Some(&e.mtime) {
            continue;
        }
        let parent = e.rel.rsplit_once('/').map(|(p, _)| p).unwrap_or("");
        let body = if level == Level::Contents
            && !e.dir
            && e.size <= super::extract::MAX_FILE
            && super::extract::readable(&e.name)
        {
            super::extract::text_of(&home.join(&e.rel), &e.name)
        } else {
            String::new()
        };
        put.push(Row {
            key: e.rel.clone(),
            kind: if e.dir {
                "folder".into()
            } else {
                "file".into()
            },
            title: e.name.clone(),
            // The folder words are searchable too ("tasse 2025").
            subtitle: parent.replace('/', " / "),
            body,
            open: serde_json::json!({ "path": e.rel, "name": e.name, "dir": e.dir }).to_string(),
            stamp: e.mtime,
        });
    }
    let gone = known
        .keys()
        .filter(|k| !seen.contains(k.as_str()))
        .cloned()
        .collect();
    Changes { put, gone }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn walks_skip_hidden_excluded_and_noise() {
        let dir = tempfile::tempdir().unwrap();
        let home = dir.path();
        for p in [
            "Documenti/Tasse",
            "Privato",
            ".segreto",
            "progetto/node_modules/x",
        ] {
            std::fs::create_dir_all(home.join(p)).unwrap();
        }
        std::fs::write(home.join("Documenti/Tasse/730.txt"), "reddito").unwrap();
        std::fs::write(home.join("Privato/diario.txt"), "x").unwrap();
        std::fs::write(home.join(".segreto/k"), "x").unwrap();
        let settings = SearchSettings {
            exclude: vec!["Privato".into()],
            ..Default::default()
        };
        let mut rels: Vec<String> = walk(home, &settings).into_iter().map(|e| e.rel).collect();
        rels.sort();
        assert_eq!(
            rels,
            vec![
                "Documenti",
                "Documenti/Tasse",
                "Documenti/Tasse/730.txt",
                "progetto"
            ]
        );

        let entries = walk(home, &settings);
        let changes = diff(home, &entries, &HashMap::new(), Level::Contents);
        let file = changes
            .put
            .iter()
            .find(|r| r.key == "Documenti/Tasse/730.txt")
            .unwrap();
        assert_eq!(file.body, "reddito");
        assert_eq!(file.subtitle, "Documenti / Tasse");
        let names_only = diff(home, &entries, &HashMap::new(), Level::Titles);
        assert!(names_only.put.iter().all(|r| r.body.is_empty()));

        let known: HashMap<String, i64> = entries
            .iter()
            .map(|e| (e.rel.clone(), e.mtime))
            .chain([("vecchio.txt".to_string(), 1)])
            .collect();
        let again = diff(home, &entries, &known, Level::Titles);
        assert!(again.put.is_empty());
        assert_eq!(again.gone, vec!["vecchio.txt".to_string()]);
    }
}
