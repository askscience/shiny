//! Background transcription jobs. A job decodes the recording to 16 kHz
//! PCM with ffmpeg (or takes the PCM the window decoded itself when ffmpeg
//! is missing), sends it to the Whisper sidecar block by block and stores
//! the word-timed result. The blocking work runs on `spawn_blocking`; the
//! database writes happen back on the plugin's runtime thread.

use std::collections::HashMap;
use std::path::PathBuf;
use std::sync::{Arc, Mutex};

use shiny_plugin_sdk::errors::AppError;
use shiny_plugin_sdk::services::PluginCtx;

use crate::store::{self, Recording};
use crate::{media, whisper};

/// Running jobs: recording id → progress 0..1.
static JOBS: Mutex<Option<HashMap<String, f32>>> = Mutex::new(None);

fn set_progress(id: &str, p: Option<f32>) {
    let mut jobs = JOBS.lock().unwrap_or_else(|e| e.into_inner());
    let map = jobs.get_or_insert_with(HashMap::new);
    match p {
        Some(p) => {
            map.insert(id.to_string(), p);
        }
        None => {
            map.remove(id);
        }
    }
}

/// The progress of a running job, if one runs for this recording.
pub fn progress(id: &str) -> Option<f32> {
    JOBS.lock().ok()?.as_ref()?.get(id).copied()
}

/// Whisper's language code from a locale (`it-IT` → `it`); empty = detect.
pub fn lang_code(raw: Option<&str>) -> Option<String> {
    let l = raw?.trim().split(['-', '_']).next()?.to_ascii_lowercase();
    (l.len() >= 2 && l.len() <= 3 && l.chars().all(|c| c.is_ascii_alphabetic())).then_some(l)
}

/// Start transcribing (once per recording). `pcm` is 16 kHz mono s16le
/// audio the window decoded; without it ffmpeg decodes the file.
pub fn start(ctx: Arc<PluginCtx>, uid: &str, rec: &Recording, lang: Option<String>, pcm: Option<Vec<u8>>) -> Result<(), AppError> {
    if rec.state != "ready" {
        return Err(AppError::BadRequest("the recording is not finished yet".into()));
    }
    if progress(&rec.id).is_some() {
        return Ok(());
    }
    if pcm.is_none() && !media::has_ffmpeg() {
        return Err(AppError::BadRequest(
            "ffmpeg is not installed, so the server cannot decode the audio: press Transcribe in the Recorder window, which decodes it in the browser".into(),
        ));
    }
    set_progress(&rec.id, Some(0.0));
    store::set_transcript_state(ctx.db(), uid, &rec.id, "running", "")?;
    let (uid, id, path) = (uid.to_string(), rec.id.clone(), PathBuf::from(&rec.path));
    shiny_plugin_sdk::rt::spawn(async move {
        let job_id = id.clone();
        let job_lang = lang.clone();
        let result = tokio::task::spawn_blocking(move || {
            let pcm = match pcm {
                Some(p) => p,
                None => media::decode_pcm16k(&path)?,
            };
            if !whisper::available() {
                return Err("the speech recognition service is not running or still starting; try again in a moment".to_string());
            }
            whisper::transcribe_pcm(&pcm, job_lang.as_deref(), |p| set_progress(&job_id, Some(p)))
        })
        .await
        .unwrap_or_else(|e| Err(format!("transcription stopped: {e}")));
        let db = ctx.db();
        let saved = match result {
            Ok(words) => store::set_transcript(db, &uid, &id, &words, lang.as_deref().unwrap_or("")),
            Err(e) => store::set_transcript_state(db, &uid, &id, "failed", &e),
        };
        if let Err(e) = saved {
            eprintln!("recorder: could not save the transcript of {id}: {e}");
        }
        set_progress(&id, None);
    });
    Ok(())
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn locales_become_whisper_codes() {
        assert_eq!(lang_code(Some("it-IT")).as_deref(), Some("it"));
        assert_eq!(lang_code(Some("EN")).as_deref(), Some("en"));
        assert_eq!(lang_code(Some("")), None);
        assert_eq!(lang_code(Some("auto")), None);
        assert_eq!(lang_code(None), None);
    }

    #[test]
    fn progress_is_tracked_per_recording() {
        set_progress("t1", Some(0.5));
        assert_eq!(progress("t1"), Some(0.5));
        set_progress("t1", None);
        assert_eq!(progress("t1"), None);
    }
}
