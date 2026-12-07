//! Fonts for text overlays.
//!
//! The engine draws text with the fonts installed on the machine: the usual
//! system and per-user font folders are scanned once (TrueType / OpenType
//! files), each face is named by its full name ("DejaVu Sans Bold") and loaded
//! on first use. The window lists the same names, so a text box shows the
//! font the export uses. Only files found by the scan can be loaded: a text
//! op names a font, never a path.

use std::collections::HashMap;
use std::path::{Path, PathBuf};
use std::sync::{Arc, Mutex, OnceLock};

use rusttype::Font;
use serde_json::{json, Value};

/// One installed face.
#[derive(Clone, Debug)]
pub struct FontEntry {
    /// Full face name, the key a text op uses ("DejaVu Sans Bold").
    pub name: String,
    /// Family name, for the window's CSS ghost ("DejaVu Sans").
    pub family: String,
    pub bold: bool,
    pub italic: bool,
    path: PathBuf,
}

/// Faces preferred as the default, in order.
const DEFAULT_FACES: &[&str] = &[
    "DejaVu Sans",
    "Noto Sans",
    "Noto Sans Regular",
    "Roboto",
    "Roboto Regular",
    "Liberation Sans",
    "Liberation Sans Regular",
    "Arial",
    "Helvetica",
];

/// Folders scanned for font files (the user's own folders first are not
/// needed: names are deduplicated, the first file wins).
fn font_dirs() -> Vec<PathBuf> {
    let mut dirs = vec![
        PathBuf::from("/usr/share/fonts"),
        PathBuf::from("/usr/local/share/fonts"),
        PathBuf::from("/System/Library/Fonts"),
        PathBuf::from("/Library/Fonts"),
    ];
    if let Some(home) = std::env::var_os("HOME").map(PathBuf::from) {
        dirs.push(home.join(".local/share/fonts"));
        dirs.push(home.join(".fonts"));
        dirs.push(home.join("Library/Fonts"));
    }
    if let Some(extra) = std::env::var_os("SHINY_IMAGE_FONT_DIR") {
        dirs.insert(0, PathBuf::from(extra));
    }
    dirs
}

fn scan_dir(dir: &Path, depth: usize, out: &mut Vec<PathBuf>) {
    if depth > 6 {
        return;
    }
    let Ok(entries) = std::fs::read_dir(dir) else {
        return;
    };
    for entry in entries.flatten() {
        let path = entry.path();
        let Ok(kind) = entry.file_type() else { continue };
        if kind.is_dir() {
            scan_dir(&path, depth + 1, out);
        } else {
            let ext = path
                .extension()
                .and_then(|e| e.to_str())
                .map(str::to_ascii_lowercase)
                .unwrap_or_default();
            if ext == "ttf" || ext == "otf" {
                out.push(path);
            }
        }
    }
}

/// Read the names of one font file. `None` for a file that is not a font.
fn describe(path: &Path) -> Option<FontEntry> {
    let data = std::fs::read(path).ok()?;
    let face = ttf_parser::Face::from_slice(&data, 0).ok()?;
    let mut full = None;
    let mut family = None;
    for name in face.names() {
        if !name.is_unicode() {
            continue;
        }
        // US English names win over any other language's.
        let english = name.language_id == 0x0409;
        match name.name_id {
            ttf_parser::name_id::FULL_NAME if full.is_none() || english => full = name.to_string().or(full),
            ttf_parser::name_id::FAMILY if family.is_none() || english => family = name.to_string().or(family),
            _ => {}
        }
    }
    let stem = path.file_stem()?.to_string_lossy().replace(['-', '_'], " ");
    let family = family.filter(|s| !s.trim().is_empty()).unwrap_or_else(|| stem.clone());
    let name = full.filter(|s| !s.trim().is_empty()).unwrap_or(stem);
    Some(FontEntry {
        name: name.trim().to_string(),
        family: family.trim().to_string(),
        bold: face.is_bold(),
        italic: face.is_italic(),
        path: path.to_path_buf(),
    })
}

/// Every installed face, sorted by name (scanned once per process).
pub fn installed() -> &'static [FontEntry] {
    static LIST: OnceLock<Vec<FontEntry>> = OnceLock::new();
    LIST.get_or_init(|| {
        let mut files = Vec::new();
        for dir in font_dirs() {
            scan_dir(&dir, 0, &mut files);
        }
        let mut seen = std::collections::HashSet::new();
        let mut list: Vec<FontEntry> = files
            .iter()
            .filter_map(|p| describe(p))
            .filter(|f| seen.insert(f.name.to_lowercase()))
            .collect();
        list.sort_by_key(|a| a.name.to_lowercase());
        list
    })
}

/// The face used when a text op names none (or one that is not installed).
pub fn default_name() -> Option<String> {
    let list = installed();
    for want in DEFAULT_FACES {
        if let Some(f) = list.iter().find(|f| f.name.eq_ignore_ascii_case(want)) {
            return Some(f.name.clone());
        }
    }
    list.iter()
        .find(|f| !f.bold && !f.italic)
        .or_else(|| list.first())
        .map(|f| f.name.clone())
}

/// Resolve a requested face name to an installed one: exact (case-insensitive)
/// first, then the regular face of a family, then a prefix match, then the
/// default. `None` only when no font is installed at all.
pub fn resolve(requested: Option<&str>) -> Option<String> {
    let list = installed();
    let want = requested.map(str::trim).filter(|s| !s.is_empty());
    if let Some(want) = want {
        let lw = want.to_lowercase();
        if let Some(f) = list.iter().find(|f| f.name.to_lowercase() == lw) {
            return Some(f.name.clone());
        }
        let family: Vec<&FontEntry> = list.iter().filter(|f| f.family.to_lowercase() == lw).collect();
        if let Some(f) = family.iter().find(|f| !f.bold && !f.italic).or(family.first()) {
            return Some(f.name.clone());
        }
        if let Some(f) = list.iter().find(|f| f.name.to_lowercase().starts_with(&lw)) {
            return Some(f.name.clone());
        }
    }
    default_name()
}

/// Load a face by its (resolved) name. Loaded faces are kept.
pub fn load(name: &str) -> Option<Arc<Font<'static>>> {
    static CACHE: OnceLock<Mutex<HashMap<String, Arc<Font<'static>>>>> = OnceLock::new();
    let cache = CACHE.get_or_init(|| Mutex::new(HashMap::new()));
    if let Some(f) = cache.lock().ok()?.get(name) {
        return Some(f.clone());
    }
    let entry = installed().iter().find(|f| f.name == name)?;
    let data = std::fs::read(&entry.path).ok()?;
    let font = Arc::new(Font::try_from_vec(data)?);
    cache.lock().ok()?.insert(name.to_string(), font.clone());
    Some(font)
}

/// The font list as the window and the agent see it.
pub fn list_json() -> Value {
    let fonts: Vec<Value> = installed()
        .iter()
        .map(|f| json!({ "name": f.name, "family": f.family, "bold": f.bold, "italic": f.italic }))
        .collect();
    json!({ "fonts": fonts, "default": default_name() })
}

/// Family name of a face, for the window's CSS ghost.
pub fn family_of(name: &str) -> Option<String> {
    installed().iter().find(|f| f.name == name).map(|f| f.family.clone())
}
