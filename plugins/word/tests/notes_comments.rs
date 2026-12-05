//! Footnotes, endnotes and comments through every format Word reads and
//! writes: the window's HTML, the stored .odt, .docx, PDF and Markdown.

use std::io::Read;

use shiny_word_plugin::engine::{self, Design, Format};
use shiny_word_plugin::extras::{self, Comment, Extras, Mark, Note, NoteKind};

fn sample() -> (String, Extras) {
    let html = format!(
        "<h1>Report</h1><p>Water boils{} at <b>sea</b> level{}.</p><p>{}Check this{} claim.</p>",
        Mark::Note(1).token(),
        Mark::Note(2).token(),
        Mark::Start(1).token(),
        Mark::End(1).token()
    );
    let extras = Extras {
        notes: vec![
            Note { id: 1, kind: NoteKind::Footnote, text: "At 100 degrees.".into() },
            Note { id: 2, kind: NoteKind::Endnote, text: "Roughly.".into() },
            // Not pointed to: dropped on write.
            Note { id: 9, kind: NoteKind::Footnote, text: "Orphan".into() },
        ],
        comments: vec![
            Comment { id: 1, author: "Ann".into(), date: "2026-12-05T10:00:00".into(), text: "Source?".into(), ..Default::default() },
            Comment { id: 2, parent: Some(1), author: "Bob".into(), date: "2026-12-05T11:00:00".into(), text: "Added one.".into(), resolved: false },
        ],
    };
    (html, extras)
}

fn zip_entry(bytes: &[u8], name: &str) -> Option<String> {
    let mut z = zip::ZipArchive::new(std::io::Cursor::new(bytes)).ok()?;
    let mut f = z.by_name(name).ok()?;
    let mut s = String::new();
    f.read_to_string(&mut s).ok()?;
    Some(s)
}

#[test]
fn markers_survive_the_html_codec() {
    let (html, _) = sample();
    let doc = engine::html_to_doc(&html);
    let back = engine::doc_to_html(&doc);
    let marks: Vec<Mark> = extras::marks(&back).into_iter().map(|(_, m)| m).collect();
    assert_eq!(marks, vec![Mark::Note(1), Mark::Note(2), Mark::Start(1), Mark::End(1)], "{back}");
}

#[test]
fn the_odt_keeps_notes_and_comments() {
    let (html, extras) = sample();
    let odt = engine::write(&engine::html_to_doc(&html), &extras).unwrap();
    let content = zip_entry(&odt, "content.xml").unwrap();
    assert!(content.contains("text:note-class=\"footnote\""), "{content}");
    assert!(content.contains("text:note-class=\"endnote\""), "{content}");
    assert!(content.contains("<office:annotation office:name=\"__Annotation__1\">"), "{content}");
    assert!(content.contains("<office:annotation-end office:name=\"__Annotation__1\"/>"), "{content}");
    assert!(!content.contains("Orphan"));
    assert!(!content.contains(extras::OPEN));

    let (doc, got) = engine::read(&odt).unwrap();
    assert_eq!(got.notes.len(), 2);
    assert_eq!(got.notes[0].text, "At 100 degrees.");
    assert_eq!(got.notes[1].kind, NoteKind::Endnote);
    assert_eq!(got.comments.len(), 2);
    assert_eq!(got.comments[0].author, "Ann");
    assert_eq!(got.comments[1].parent, Some(got.comments[0].id));
    assert_eq!(extras::anchors(&doc).get(&got.comments[0].id).map(String::as_str), Some("Check this"));
    // The editor's HTML carries the markers again.
    let (html2, _) = engine::odt_to_html(&odt).unwrap();
    assert_eq!(extras::marks(&html2).len(), 4, "{html2}");
    // The agent reads [^1] notes.
    let md = engine::odt_to_markdown(&odt).unwrap();
    assert!(md.contains("boils[^1]") && md.contains("level[^e1]"), "{md}");
    assert!(md.contains("[^1]: At 100 degrees."), "{md}");
    assert!(!md.contains(extras::OPEN));
}

#[test]
fn docx_export_has_word_footnotes_and_comments_and_reads_back() {
    let (html, extras) = sample();
    let doc = engine::html_to_doc(&html);
    let docx = engine::export_content(&doc, &extras, "Report", &Design::default(), Format::Docx).unwrap();
    let foot = zip_entry(&docx, "word/footnotes.xml").expect("footnotes part");
    assert!(foot.contains("At 100 degrees."), "{foot}");
    let end = zip_entry(&docx, "word/endnotes.xml").expect("endnotes part");
    assert!(end.contains("Roughly."), "{end}");
    let comments = zip_entry(&docx, "word/comments.xml").expect("comments part");
    assert!(comments.contains("Source?") && comments.contains("Added one."), "{comments}");
    let body = zip_entry(&docx, "word/document.xml").unwrap();
    assert!(body.contains("w:footnoteReference") && body.contains("w:commentRangeStart"), "{body}");

    let (back, got) = engine::import("r.docx", &docx).unwrap();
    assert_eq!(got.notes.iter().map(|n| n.text.as_str()).collect::<Vec<_>>(), vec!["At 100 degrees.", "Roughly."]);
    assert_eq!(got.comments.len(), 2, "{:?}", got.comments);
    assert_eq!(got.comments[0].text, "Source?");
    assert_eq!(got.comments[1].parent, Some(got.comments[0].id));
    assert_eq!(extras::doc_marks(&back).len(), 4);
}

#[test]
fn the_pdf_and_preview_lay_footnotes_out() {
    let (html, extras) = sample();
    let doc = engine::html_to_doc(&html);
    let pdf = engine::export_content(&doc, &extras, "Report", &Design::default(), Format::Pdf).unwrap();
    assert!(pdf.starts_with(b"%PDF"));
    let content = extras::materialize(&doc, &extras);
    let notes = content.parts.values().filter(|p| p.kind == wordcraft_doc::PartKind::Footnote).count();
    assert_eq!(notes, 1);
    assert_eq!(content.comments.len(), 2);
    let preview = engine::Preview::new(&content, "Report", &Design::default());
    assert_eq!(preview.pages().len(), 1);
    assert!(!preview.page_png(0, 0.5).unwrap().is_empty());
}

#[test]
fn text_exports_number_the_notes() {
    let (html, extras) = sample();
    let doc = engine::html_to_doc(&html);
    let md = String::from_utf8(engine::export_content(&doc, &extras, "Report", &Design::default(), Format::Markdown).unwrap()).unwrap();
    assert!(md.contains("[^1]") && md.contains("[^e1]: Roughly."), "{md}");
    let html_out = String::from_utf8(engine::export_content(&doc, &extras, "Report", &Design::default(), Format::Html).unwrap()).unwrap();
    assert!(html_out.contains("href=\"#fn1\"") && html_out.contains("At 100 degrees."), "{html_out}");
    let txt = String::from_utf8(engine::export_content(&doc, &extras, "Report", &Design::default(), Format::Txt).unwrap()).unwrap();
    assert!(txt.contains("boils[1]") && txt.contains("[i] Roughly."), "{txt}");
    assert!(!txt.contains(extras::OPEN));
    // A designed .odt keeps its notes too.
    let odt = engine::export_content(&doc, &extras, "Report", &Design { template: "modern".into(), toc: true, ..Default::default() }, Format::Odt).unwrap();
    let content = zip_entry(&odt, "content.xml").unwrap();
    assert_eq!(content.matches("<text:note ").count(), 2, "{content}");
}
