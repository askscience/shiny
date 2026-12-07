//! The text inside a file, for the "contents" level of the files source.
//!
//! Plain text and code are read as they are; HTML and XML lose their tags;
//! office documents (OpenDocument, Word, Excel, PowerPoint, EPUB) are ZIP
//! archives whose XML parts are read the same way; PDFs go through
//! `pdftotext` when poppler is installed. Everything is bounded: the file's
//! size, each decompressed part, and the text kept.

use std::io::Read;
use std::path::Path;
use std::process::{Command, Stdio};
use std::time::Duration;

/// Files larger than this are only indexed by name.
pub const MAX_FILE: u64 = 8 * 1024 * 1024;
/// The most text read out of one file.
const MAX_TEXT: usize = 48 * 1024;
/// The most bytes inflated from one part of an archive.
const MAX_PART: u64 = 4 * 1024 * 1024;

const PLAIN: &[&str] = &[
    "txt",
    "md",
    "markdown",
    "csv",
    "tsv",
    "json",
    "yaml",
    "yml",
    "toml",
    "ini",
    "conf",
    "cfg",
    "log",
    "tex",
    "srt",
    "vtt",
    "org",
    "rst",
    "adoc",
    "rs",
    "py",
    "js",
    "mjs",
    "ts",
    "tsx",
    "jsx",
    "css",
    "scss",
    "sh",
    "bash",
    "zsh",
    "fish",
    "c",
    "h",
    "cc",
    "cpp",
    "hpp",
    "java",
    "kt",
    "go",
    "rb",
    "php",
    "sql",
    "lua",
    "swift",
    "dart",
    "gd",
    "r",
    "pl",
    "ex",
    "exs",
    "hs",
    "ml",
    "nix",
    "vue",
    "svelte",
    "gitignore",
    "env",
];
const MARKUP: &[&str] = &["html", "htm", "xhtml", "xml", "svg"];

/// Can `name` give text at all (checked before reading anything)?
pub fn readable(name: &str) -> bool {
    let ext = extension(name);
    PLAIN.contains(&ext.as_str())
        || MARKUP.contains(&ext.as_str())
        || matches!(
            ext.as_str(),
            "odt" | "ods" | "odp" | "docx" | "xlsx" | "pptx" | "epub" | "pdf"
        )
}

fn extension(name: &str) -> String {
    name.rsplit_once('.')
        .map(|(_, e)| e.to_ascii_lowercase())
        .unwrap_or_default()
}

/// The text of the file at `path`, or empty.
pub fn text_of(path: &Path, name: &str) -> String {
    let ext = extension(name);
    let text = if PLAIN.contains(&ext.as_str()) {
        read_plain(path)
    } else if MARKUP.contains(&ext.as_str()) {
        strip_markup(&read_plain(path))
    } else {
        match ext.as_str() {
            "odt" | "ods" | "odp" => from_zip(path, |n| n == "content.xml"),
            "docx" => from_zip(path, |n| n == "word/document.xml"),
            "xlsx" => from_zip(path, |n| n == "xl/sharedStrings.xml"),
            "pptx" => from_zip(path, |n| {
                n.starts_with("ppt/slides/slide") && n.ends_with(".xml")
            }),
            "epub" => from_zip(path, |n| {
                let n = n.to_ascii_lowercase();
                n.ends_with(".xhtml") || n.ends_with(".html") || n.ends_with(".htm")
            }),
            "pdf" => pdf_text(path),
            _ => String::new(),
        }
    };
    tidy(&text)
}

fn read_plain(path: &Path) -> String {
    let Ok(file) = std::fs::File::open(path) else {
        return String::new();
    };
    let mut bytes = Vec::new();
    if file
        .take(MAX_TEXT as u64 * 2)
        .read_to_end(&mut bytes)
        .is_err()
    {
        return String::new();
    }
    // A NUL in the first bytes: a binary file with a text-looking name.
    if bytes.iter().take(1024).any(|b| *b == 0) {
        return String::new();
    }
    String::from_utf8_lossy(&bytes).into_owned()
}

fn from_zip(path: &Path, wanted: impl Fn(&str) -> bool) -> String {
    let Ok(file) = std::fs::File::open(path) else {
        return String::new();
    };
    let Ok(mut archive) = zip::ZipArchive::new(file) else {
        return String::new();
    };
    let mut names: Vec<String> = archive
        .file_names()
        .filter(|n| wanted(n))
        .map(str::to_string)
        .collect();
    names.sort_by_key(|n| (n.len(), n.clone()));
    let mut out = String::new();
    for name in names.iter().take(200) {
        let Ok(part) = archive.by_name(name) else {
            continue;
        };
        let mut xml = String::new();
        if part.take(MAX_PART).read_to_string(&mut xml).is_err() {
            continue;
        }
        out.push_str(&strip_markup(&xml));
        out.push(' ');
        if out.len() > MAX_TEXT {
            break;
        }
    }
    out
}

fn pdf_text(path: &Path) -> String {
    let child = Command::new("pdftotext")
        .args(["-l", "30", "-q", "-enc", "UTF-8"])
        .arg(path)
        .arg("-")
        .stdin(Stdio::null())
        .stdout(Stdio::piped())
        .stderr(Stdio::null())
        .spawn();
    let Ok(mut child) = child else {
        return String::new(); // poppler-utils not installed
    };
    let mut out = Vec::new();
    if let Some(stdout) = child.stdout.take() {
        let _ = stdout.take(MAX_TEXT as u64 * 2).read_to_end(&mut out);
    }
    // A broken file must not hold the scan.
    let started = std::time::Instant::now();
    loop {
        match child.try_wait() {
            Ok(Some(_)) => break,
            Ok(None) if started.elapsed() < Duration::from_secs(10) => {
                std::thread::sleep(Duration::from_millis(20))
            }
            _ => {
                let _ = child.kill();
                let _ = child.wait();
                break;
            }
        }
    }
    String::from_utf8_lossy(&out).into_owned()
}

/// Tags become spaces, the common entities their characters.
pub fn strip_markup(text: &str) -> String {
    let mut out = String::with_capacity(text.len() / 2);
    let mut in_tag = false;
    let mut skip_until: Option<&str> = None;
    let lower = text.to_ascii_lowercase();
    let mut i = 0;
    let bytes = text.as_bytes();
    while i < bytes.len() {
        if let Some(end) = skip_until {
            match lower[i..].find(end) {
                Some(at) => {
                    i += at + end.len();
                    skip_until = None;
                    continue;
                }
                None => break,
            }
        }
        let c = bytes[i];
        if in_tag {
            if c == b'>' {
                in_tag = false;
                out.push(' ');
            }
            i += 1;
            continue;
        }
        if c == b'<' {
            if lower[i..].starts_with("<script") {
                skip_until = Some("</script>");
            } else if lower[i..].starts_with("<style") {
                skip_until = Some("</style>");
            } else {
                in_tag = true;
            }
            i += 1;
            continue;
        }
        // Copy one whole character.
        let ch_len = utf8_len(c);
        let end = (i + ch_len).min(bytes.len());
        out.push_str(&text[i..end]);
        i = end;
    }
    out.replace("&amp;", "&")
        .replace("&lt;", "<")
        .replace("&gt;", ">")
        .replace("&quot;", "\"")
        .replace("&apos;", "'")
        .replace("&#39;", "'")
        .replace("&nbsp;", " ")
}

fn utf8_len(first: u8) -> usize {
    match first {
        0x00..=0x7f => 1,
        0xc0..=0xdf => 2,
        0xe0..=0xef => 3,
        0xf0..=0xf7 => 4,
        _ => 1,
    }
}

/// Runs of whitespace become one space; the result is bounded.
fn tidy(text: &str) -> String {
    let mut out = String::with_capacity(text.len().min(MAX_TEXT));
    let mut space = false;
    for ch in text.chars() {
        if ch.is_whitespace() || ch.is_control() {
            space = !out.is_empty();
            continue;
        }
        if space {
            out.push(' ');
            space = false;
        }
        out.push(ch);
        if out.len() >= MAX_TEXT {
            break;
        }
    }
    out
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn markup_loses_tags_scripts_and_entities() {
        let html = "<p>Ciao <b>mondo</b> &amp; più</p><script>var x = '<b>';</script><style>p{}</style>fine";
        assert_eq!(tidy(&strip_markup(html)), "Ciao mondo & più fine");
    }

    #[test]
    fn plain_and_office_text_is_read() {
        let dir = tempfile::tempdir().unwrap();
        let note = dir.path().join("a.md");
        std::fs::write(&note, "# Titolo\n\nLista   della spesa").unwrap();
        assert_eq!(text_of(&note, "a.md"), "# Titolo Lista della spesa");

        let doc = dir.path().join("b.docx");
        let file = std::fs::File::create(&doc).unwrap();
        let mut zip = zip::ZipWriter::new(file);
        zip.start_file("word/document.xml", zip::write::FileOptions::default())
            .unwrap();
        std::io::Write::write_all(&mut zip, b"<w:document><w:p><w:t>Contratto</w:t></w:p><w:p><w:t>affitto</w:t></w:p></w:document>").unwrap();
        zip.finish().unwrap();
        assert_eq!(text_of(&doc, "b.docx"), "Contratto affitto");

        let bin = dir.path().join("c.txt");
        std::fs::write(&bin, b"\x00\x01binary").unwrap();
        assert_eq!(text_of(&bin, "c.txt"), "");
    }
}
