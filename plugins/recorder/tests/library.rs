//! End-to-end checks of the store and the operations on a real SQLite
//! file and a temporary home: start, chunks (retries and gaps), finish,
//! search, rename, transcript, in-browser trim, export, delete to trash,
//! crash recovery.

use std::path::PathBuf;

use serde_json::json;
use shiny_plugin_sdk::db::Db;
use shiny_recorder_plugin::{ops, store, transcript};

struct Env {
    db: Db,
    home: PathBuf,
}

fn env() -> Env {
    let root = std::env::temp_dir().join(format!("recorder-it-{}", uuid::Uuid::new_v4()));
    let home = root.join("home");
    std::fs::create_dir_all(&home).unwrap();
    let db = Db::open(&format!("sqlite://{}", root.join("t.db").display())).unwrap();
    let sql: String = include_str!("../migrations/001_init.sql")
        .lines()
        .filter(|l| !l.trim_start().starts_with("--"))
        .collect::<Vec<_>>()
        .join("\n");
    for stmt in sql.split(';').filter(|s| !s.trim().is_empty()) {
        db.execute(stmt, &[]).unwrap();
    }
    Env { db, home }
}

#[tokio::test(flavor = "current_thread")]
async fn a_recording_lives_its_whole_life() {
    let e = env();
    let (db, home, uid) = (&e.db, &e.home, "u1");

    let rec = ops::start(db, home, uid, Some("Riunione / budget"), "audio/webm;codecs=opus").unwrap();
    assert_eq!(rec.state, "recording");
    assert!(rec.path.ends_with("Recordings/Riunione - budget.webm"), "{}", rec.path);

    // Chunks in order; a retried chunk is not written twice; a gap is refused.
    ops::append_chunk(db, uid, &rec.id, 0, 1.0, b"aaaa").unwrap();
    let dup = ops::append_chunk(db, uid, &rec.id, 0, 1.0, b"aaaa").unwrap();
    assert_eq!(dup["duplicate"], true);
    assert!(ops::append_chunk(db, uid, &rec.id, 2, 3.0, b"cc").is_err());
    ops::append_chunk(db, uid, &rec.id, 1, 2.0, b"bb").unwrap();
    assert_eq!(std::fs::read(&rec.path).unwrap(), b"aaaabb");
    // Another user cannot touch it.
    assert!(ops::append_chunk(db, "u2", &rec.id, 2, 3.0, b"x").is_err());

    let peaks = json!({ "rate": 20, "min": [-10, -20, -30, -40], "max": [10, 20, 30, 40] });
    let done = ops::finish(db, uid, &rec.id, 2.0, Some(&peaks)).await.unwrap();
    assert_eq!(done.state, "ready");
    assert!(done.duration >= 2.0);
    assert!(done.peaks.contains("\"rate\":20"));
    assert!(ops::append_chunk(db, uid, &rec.id, 2, 3.0, b"late").is_err());

    // Transcript, then search finds the passage and its time.
    let words = vec![(" Parliamo".to_string(), 0.0, 0.5), (" del".to_string(), 0.5, 0.7), (" preventivo.".to_string(), 0.7, 1.4)];
    store::set_transcript(db, uid, &rec.id, &words, "it").unwrap();
    let hits = store::list(db, uid, &store::ListQuery { q: Some("PREVENTIVO".into()), ..Default::default() }).unwrap();
    assert_eq!(hits.len(), 1);
    assert_eq!(hits[0].match_at, Some(0.0));
    assert!(store::list(db, uid, &store::ListQuery { q: Some("vacanze".into()), ..Default::default() }).unwrap().is_empty());
    let today = chrono::Local::now().date_naive();
    assert_eq!(store::list(db, uid, &store::ListQuery { day: Some(today), ..Default::default() }).unwrap().len(), 1);

    // Rename moves the file; resolve finds it by title and by "latest".
    let renamed = ops::rename(db, uid, &rec.id, "Budget 2027").unwrap();
    assert!(renamed.path.ends_with("Recordings/Budget 2027.webm"));
    assert!(PathBuf::from(&renamed.path).exists());
    assert_eq!(store::resolve(db, uid, "budget 2027").unwrap().id, rec.id);
    assert_eq!(store::resolve(db, uid, "latest").unwrap().id, rec.id);
    store::set_tags(db, uid, &rec.id, &transcript::tags_from_value(Some(&json!(["Work"])))).unwrap();
    assert_eq!(store::list(db, uid, &store::ListQuery { tag: Some("#work".into()), ..Default::default() }).unwrap().len(), 1);

    // The browser trimmed it to [0.5, 1.5] and sends a WAV.
    let trimmed = ops::replace_audio(db, home, uid, &rec.id, "audio/wav", b"RIFFfake", 0.5, 1.5, 1.0).unwrap();
    assert!(trimmed.path.ends_with("Budget 2027.wav"), "{}", trimmed.path);
    assert_eq!(trimmed.duration, 1.0);
    let w = trimmed.word_list();
    assert_eq!(w.len(), 2, "{w:?}");
    assert!((w[0].1 - 0.0).abs() < 1e-9);
    assert!(home.join(".Trash/Budget 2027.webm").exists(), "the original is in the trash");

    // Export in the same format is a copy into the export folder.
    let ex = ops::export(db, home, uid, &rec.id, None, Some("Exports")).await.unwrap();
    assert_eq!(ex["path"], "Exports/Budget 2027.wav");
    assert!(home.join("Exports/Budget 2027.wav").exists());
    assert!(ops::export(db, home, uid, &rec.id, Some("flac"), None).await.is_err());

    // Delete: the file goes to the trash, the row goes.
    let del = ops::delete(db, home, uid, &rec.id).unwrap();
    assert_eq!(del["trash_path"], ".Trash/Budget 2027.wav");
    assert!(store::get(db, uid, &rec.id).unwrap().is_none());
}

#[tokio::test(flavor = "current_thread")]
async fn crash_leftovers_are_recovered_or_removed() {
    let e = env();
    let (db, home, uid) = (&e.db, &e.home, "u1");
    let kept = ops::start(db, home, uid, Some("Kept"), "audio/webm").unwrap();
    ops::append_chunk(db, uid, &kept.id, 0, 4.0, b"data").unwrap();
    let empty = ops::start(db, home, uid, Some("Empty"), "audio/webm").unwrap();
    // Make both look old.
    db.execute("UPDATE recorder_recordings SET updated_at = '2000-01-01T00:00:00.000Z'", &[]).unwrap();
    assert_eq!(ops::recover_stale(db, 10).await, 1);
    let k = store::must_get(db, uid, &kept.id).unwrap();
    assert_eq!(k.state, "ready");
    assert!(k.duration >= 4.0);
    assert!(store::get(db, uid, &empty.id).unwrap().is_none());
    assert!(!PathBuf::from(&empty.path).exists());
}

#[test]
fn settings_default_and_save() {
    let e = env();
    let s = store::settings(&e.db, "u1").unwrap();
    assert_eq!(s.folder, "Recordings");
    assert!(s.auto_transcribe);
    store::save_settings(&e.db, "u1", &store::Settings { folder: "Memo".into(), export_folder: "Music".into(), auto_transcribe: false }).unwrap();
    let s = store::settings(&e.db, "u1").unwrap();
    assert_eq!(s.folder, "Memo");
    assert!(!s.auto_transcribe);
    assert_eq!(store::settings(&e.db, "u2").unwrap().folder, "Recordings");
}

#[tokio::test(flavor = "current_thread")]
async fn ffmpeg_tidies_trims_and_converts() {
    if !shiny_recorder_plugin::media::has_ffmpeg() {
        eprintln!("ffmpeg not installed: skipped");
        return;
    }
    let e = env();
    let (db, home, uid) = (&e.db, &e.home, "u1");
    // Three seconds of a tone, as MediaRecorder would send it (Opus/WebM).
    let src = home.join("tone.webm");
    let ok = std::process::Command::new("ffmpeg")
        .args(["-hide_banner", "-loglevel", "error", "-y", "-f", "lavfi", "-i", "sine=frequency=440:duration=3", "-c:a", "libopus"])
        .arg(&src)
        .status()
        .unwrap()
        .success();
    assert!(ok);
    let bytes = std::fs::read(&src).unwrap();
    let rec = ops::import(db, home, uid, Some("Tone"), "audio/webm", bytes, 0.0, None).await.unwrap();
    assert!((rec.duration - 3.0).abs() < 0.2, "{}", rec.duration);

    let t = ops::trim(db, home, uid, &rec.id, 1.0, 2.0).await.unwrap();
    assert!((t.duration - 1.0).abs() < 0.2, "{}", t.duration);
    assert!(t.path.ends_with("Recordings/Tone.webm"), "{}", t.path);
    assert!(home.join(".Trash/Tone.webm").exists());

    let ex = ops::export(db, home, uid, &rec.id, Some("mp3"), None).await.unwrap();
    assert_eq!(ex["path"], "Music/Tone.mp3");
    assert!(std::fs::metadata(home.join("Music/Tone.mp3")).unwrap().len() > 0);

    let pcm = shiny_recorder_plugin::media::decode_pcm16k(std::path::Path::new(&t.path)).unwrap();
    // One second at 16 kHz, 2 bytes a sample (give or take a frame).
    assert!((pcm.len() as i64 - 32_000).abs() < 4_000, "{}", pcm.len());
}
