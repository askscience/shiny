import {
  button, controlButton, toolButton, searchBar, chip, emptyState, toast, confirmDialog, promptDialog,
  metaLine, paneStack, toolbar, selectControl, waveform, levelMeter, spinner,
  progress, modal, field, input, toggleRow, eyebrow, icon, pullRefresh,
} from '../../ui/index.js';
import { apiFetch, apiRequest, getVoiceLang } from '../../js/api.js';
import { t, getLocale } from '../../js/i18n.js';
import { openContextMenu } from '../../js/contextMenu.js';
import { pickFiles, revealInFiles } from '../../js/files.js';
import { canRecord, createRecorder, decodeAudio, listInputs } from './engine.js';
import {
  ChunkUploader, PEAK_RATE, clampTrim, computePeaks, encodeWav, formatClock, formatDuration, formatSize,
  mixDown, nextSpeed, segmentAt, sliceSamples, speedLabel, splitMatch, toPcm16, transcriptText,
} from './model.js';

/**
 * recorder/plugin.js — the Recorder window: voice memos.
 *
 * Two panes in a pane stack: the library (the floor) and the detail. Wide
 * they sit side by side; narrow or on a phone the library fills the window
 * and the detail slides in over it with the shared Back.
 *
 *   bar:      the search (title, tags and transcript; a hit shows the
 *             matching line and opens the recording at that time), then
 *             New recording, Import and Settings.
 *   library:  tag chips, then the rows (no page title).
 *   detail:   either the recorder (the big record button, the timer, a
 *             live waveform and level meter, pause/resume, the microphone
 *             choice) or a recording (waveform with scrubbing and trim
 *             handles, play/pause, skip, speed, and the transcript whose
 *             times seek the player).
 *
 * Recording uploads a chunk every second (engine.js + model.js
 * ChunkUploader), so a crash loses at most a second; when uploading fails
 * for good the whole recording, kept in memory, is sent at the end. The
 * server tidies the file (ffmpeg), stores the peaks sent with `finish`, and
 * transcribes it when the user's setting says so. Without ffmpeg on the
 * server the window decodes audio itself: peaks, 16 kHz PCM for Whisper,
 * and a WAV for the in-browser trim.
 *
 * AI wiring: `recorder_*` outcomes arrive via `agent:actions`. The
 * assistant never records: `recorder_record` opens the recorder ready, and
 * the user presses the button.
 *
 * Desktop widget (widget.js): the window publishes the recording's state as
 * `recorder:live` (and `window.__recorderLive`) and takes the widget's
 * buttons as `recorder:command` (`record`, `stop`, `pause`); with the
 * window closed the widget opens it with `{ record: true }`, which starts
 * recording at once.
 */

export const RECORDER_PLUGIN = 'recorder';
const DEVICE_KEY = 'recorder.device';
const enc = encodeURIComponent;
const API = '/api/recorder';

/* ── State ──────────────────────────────────────────────────── */

let tileEl = null;
let bodyEl = null;
let nav = null;
let listPane = null;
let listScroll = null;
let searchEl = null;
let tagStrip = null;
let rowsEl = null;
let releasePull = null;
let detailPane = null;
let capView = null;
let playView = null;

// Recorder view.
let timerEl = null;
let liveWave = null;
let meter = null;
let capStatus = null;
let recordBtn = null;
let pauseBtn = null;
let discardBtn = null;
let deviceSelect = null;

// Player view.
let playBar = null;
let titleEl = null;
let metaEl = null;
let tagRow = null;
let waveBox = null;
let wave = null;
let waveProgress = null;
let playhead = null;
let trimShade = null;
let trimBar = null;
let trimLabel = null;
let playBtn = null;
let timeEl = null;
let speedBtn = null;
let transcriptHead = null;
let transcriptProgress = null;
let transcriptBody = null;
let transcribeBtn = null;
let trimBtn = null;
let exportBtn = null;
let audioEl = null;

let recordings = [];
let query = '';
let activeTag = '';
let status = { ffmpeg: false, whisper: false, formats: [], settings: { folder: 'Recordings', export_folder: 'Music', auto_transcribe: true } };
let current = null;           // the open recording (full)
let view = 'capture';         // capture | player
let speed = 1;
let trim = null;              // { start, end } while trimming
let searchTimer = 0;
let pollTimer = 0;
let loadSeq = 0;
let pendingSeek = null;
let armedTitle = '';

// The recording in progress (kept across unmounts until it is saved).
let rec = null;               // { engine, uploader, id, mime, title, state }

/* ── Stylesheet ─────────────────────────────────────────────── */

function ensureStylesheet() {
  const id = 'recorder-plugin-css';
  if (document.getElementById(id)) return;
  const link = document.createElement('link');
  link.id = id;
  link.rel = 'stylesheet';
  link.href = '/plugins/recorder/plugin.css';
  document.head.appendChild(link);
}

/* ── API ────────────────────────────────────────────────────── */

async function api(path, options = {}) {
  const res = await apiFetch(`${API}${path}`, options);
  return res?.data;
}

const jsonBody = (method, body) => ({ method, body: JSON.stringify(body || {}) });

function voiceLang() {
  try { return (getVoiceLang() || getLocale() || '').split(/[-_]/)[0]; } catch (_) { return ''; }
}

/* ── Formatting ─────────────────────────────────────────────── */

function fmtDate(iso, { long = false } = {}) {
  if (!iso) return '';
  const d = new Date(iso);
  if (Number.isNaN(d.getTime())) return '';
  const now = new Date();
  try {
    const time = new Intl.DateTimeFormat(getLocale(), { hour: '2-digit', minute: '2-digit' }).format(d);
    if (!long && d.toDateString() === now.toDateString()) return time;
    const yest = new Date(now);
    yest.setDate(now.getDate() - 1);
    if (!long && d.toDateString() === yest.toDateString()) return `${t('plugin.recorder.date.yesterday', null, 'Yesterday')} ${time}`;
    const opts = d.getFullYear() === now.getFullYear()
      ? { day: 'numeric', month: 'short' }
      : { day: 'numeric', month: 'short', year: 'numeric' };
    if (long) Object.assign(opts, { weekday: 'short', hour: '2-digit', minute: '2-digit' });
    return new Intl.DateTimeFormat(getLocale(), opts).format(d);
  } catch (_) {
    return d.toLocaleString();
  }
}

function defaultTitle() {
  let when = '';
  try {
    when = new Intl.DateTimeFormat(getLocale(), { day: 'numeric', month: 'short', hour: '2-digit', minute: '2-digit' }).format(new Date());
  } catch (_) {
    when = new Date().toLocaleString();
  }
  return t('plugin.recorder.defaultTitle', { date: when }, `Recording ${when}`);
}

function errText(e, key, fallback) {
  return e?.message || t(key, null, fallback);
}

/* ── Library ────────────────────────────────────────────────── */

async function loadStatus() {
  try {
    const s = await api('/status');
    if (s) status = s;
  } catch (_) { /* keep the defaults */ }
}

async function loadList() {
  const seq = ++loadSeq;
  const qs = new URLSearchParams();
  if (query.trim()) qs.set('q', query.trim());
  if (activeTag) qs.set('tag', activeTag);
  let data;
  try {
    data = await api(`/recordings?${qs}`);
  } catch (e) {
    if (seq === loadSeq) toast(errText(e, 'plugin.recorder.toast.loadFailed', 'Could not load the recordings'), { type: 'error' });
    return;
  }
  if (seq !== loadSeq || !tileEl) return;
  recordings = data?.recordings || [];
  renderList();
  schedulePoll();
}

function allTags() {
  const seen = new Map();
  for (const r of recordings) for (const tag of r.tags || []) seen.set(tag, (seen.get(tag) || 0) + 1);
  return [...seen.keys()].sort();
}

function renderList() {
  if (!rowsEl) return;
  const tags = allTags();
  if (activeTag && !tags.includes(activeTag)) tags.unshift(activeTag);
  tagStrip.textContent = '';
  tagStrip.hidden = !tags.length;
  for (const tag of tags) {
    const c = chip({ label: `#${tag}`, active: tag === activeTag, onClick: () => { activeTag = activeTag === tag ? '' : tag; void loadList(); } });
    c.classList.add('recorder-tag-chip');
    tagStrip.appendChild(c);
  }
  rowsEl.textContent = '';
  if (!recordings.length) {
    const searching = !!(query.trim() || activeTag);
    const empty = emptyState({
      icon: searching ? 'ui/search' : 'ui/mic',
      title: searching ? t('plugin.recorder.empty.noMatch', null, 'Nothing matches') : t('plugin.recorder.empty.none', null, 'No recordings yet'),
      body: searching ? t('plugin.recorder.empty.noMatchBody', null, 'Try other words, or clear the search.') : t('plugin.recorder.empty.noneBody', null, 'Press the record button to make your first voice memo.'),
    });
    empty.classList.add('recorder-list-empty');
    rowsEl.appendChild(empty);
    return;
  }
  for (const r of recordings) rowsEl.appendChild(row(r));
}

function row(r) {
  const el = controlButton();
  el.className = 'recorder-row';
  el.setAttribute('role', 'listitem');
  el.dataset.id = r.id;
  if (current?.id === r.id && view === 'player') el.classList.add('is-active');

  const head = document.createElement('div');
  head.className = 'recorder-row-head';
  const title = document.createElement('span');
  title.className = 'recorder-row-title';
  title.textContent = r.title || defaultTitle();
  const dur = document.createElement('span');
  dur.className = 'recorder-row-dur';
  dur.textContent = r.state === 'recording' ? '' : formatDuration(r.duration);
  head.append(title, dur);
  if (r.state === 'recording') {
    const dot = document.createElement('span');
    dot.className = 'recorder-row-live';
    dot.title = t('plugin.recorder.state.recording', null, 'Recording');
    head.appendChild(dot);
  } else if (r.transcript_state === 'running') {
    head.appendChild(spinner({ size: 12 }));
  }
  el.appendChild(head);

  const subText = r.match || r.excerpt || '';
  if (subText) {
    const sub = document.createElement('div');
    sub.className = 'recorder-row-sub';
    if (r.match && r.match_at != null) {
      const at = document.createElement('span');
      at.className = 'recorder-row-at';
      at.textContent = formatDuration(r.match_at);
      sub.appendChild(at);
    }
    for (const part of splitMatch(subText, query.trim().split(/\s+/)[0] || '')) {
      if (part.match) {
        const m = document.createElement('mark');
        m.textContent = part.text;
        sub.appendChild(m);
      } else {
        sub.appendChild(document.createTextNode(part.text));
      }
    }
    el.appendChild(sub);
  }

  const meta = document.createElement('div');
  meta.className = 'recorder-row-meta';
  meta.textContent = [fmtDate(r.created_at), ...(r.tags || []).map((x) => `#${x}`)].filter(Boolean).join(' · ');
  el.appendChild(meta);

  el.addEventListener('click', () => void openRecording(r.id, { seek: r.match ? r.match_at : null }));
  el.addEventListener('contextmenu', (e) => {
    e.preventDefault();
    e.stopPropagation();
    openContextMenu(rowMenu(r), e.clientX, e.clientY);
  });
  return el;
}

function rowMenu(r) {
  return [
    { type: 'item', label: t('plugin.recorder.action.open', null, 'Open'), icon: 'ui/play', onClick: () => void openRecording(r.id) },
    { type: 'item', label: t('plugin.recorder.action.rename', null, 'Rename'), icon: 'ui/pencil', disabled: r.state !== 'ready', onClick: () => void renameRecording(r) },
    { type: 'item', label: t('plugin.recorder.action.transcribe', null, 'Transcribe'), icon: 'ui/type', disabled: r.state !== 'ready', onClick: () => void openRecording(r.id).then(() => transcribe()) },
    { type: 'separator' },
    { type: 'item', label: t('plugin.recorder.action.delete', null, 'Delete'), icon: 'ui/trash', danger: true, disabled: r.state !== 'ready', onClick: () => void deleteRecording(r) },
  ];
}

/** Poll while something changes on the server (a transcription). */
function schedulePoll() {
  window.clearTimeout(pollTimer);
  const busy = recordings.some((r) => r.transcript_state === 'running') || current?.transcript_state === 'running';
  if (!busy || !tileEl) return;
  pollTimer = window.setTimeout(async () => {
    if (current?.transcript_state === 'running') await refreshCurrent();
    await loadList();
  }, 1500);
}

/* ── Detail: which view ─────────────────────────────────────── */

function showView(next) {
  view = next;
  if (capView) capView.hidden = next !== 'capture';
  if (playView) playView.hidden = next !== 'player';
  for (const el of rowsEl?.querySelectorAll('.recorder-row') || []) {
    el.classList.toggle('is-active', next === 'player' && el.dataset.id === current?.id);
  }
}

function openCapture({ title = '' } = {}) {
  if (title) armedTitle = title;
  if (audioEl && !audioEl.paused) audioEl.pause();
  endTrim();
  showView('capture');
  nav?.show('detail');
  renderCapture();
  void refreshDevices();
}

/* ── Recorder view ──────────────────────────────────────────── */

function buildCapture() {
  capView = document.createElement('div');
  capView.className = 'recorder-capture';

  deviceSelect = selectControl({
    label: t('plugin.recorder.device', null, 'Microphone'),
    options: [],
    onChange: (value) => { try { localStorage.setItem(DEVICE_KEY, value); } catch (_) { /* private mode */ } },
  });
  deviceSelect.classList.add('recorder-device');
  deviceSelect.dataset.foldable = '';
  const capBar = toolbar([deviceSelect], { className: 'recorder-capture-bar', label: t('plugin.recorder.recorder', null, 'Recorder'), compact: true });
  capBar.dataset.paneBar = '';
  capView.appendChild(capBar);

  const stage = document.createElement('div');
  stage.className = 'recorder-stage';

  timerEl = document.createElement('div');
  timerEl.className = 'recorder-timer';
  timerEl.setAttribute('role', 'timer');
  timerEl.textContent = formatClock(0);

  liveWave = waveform({ className: 'recorder-live-wave' });
  liveWave.setAttribute('aria-hidden', 'true');

  meter = levelMeter({ vertical: false, compact: true, className: 'recorder-meter' });

  capStatus = document.createElement('div');
  capStatus.className = 'recorder-cap-status';
  capStatus.setAttribute('role', 'status');

  const controls = document.createElement('div');
  controls.className = 'recorder-controls';
  discardBtn = toolButton('ui/trash', t('plugin.recorder.action.discard', null, 'Discard'), () => void discardRecording(), { danger: true });
  discardBtn.classList.add('recorder-side-btn');
  recordBtn = controlButton();
  recordBtn.className = 'recorder-record-btn';
  recordBtn.dataset.keep = '';
  recordBtn.addEventListener('click', () => void toggleRecord());
  pauseBtn = toolButton('ui/pause', t('plugin.recorder.action.pause', null, 'Pause'), () => togglePause());
  pauseBtn.classList.add('recorder-side-btn');
  controls.append(discardBtn, recordBtn, pauseBtn);

  stage.append(timerEl, liveWave, meter, controls, capStatus);
  capView.appendChild(stage);
  return capView;
}

function setCapStatus(text, kind = '') {
  if (!capStatus) return;
  capStatus.textContent = text || '';
  capStatus.dataset.kind = kind;
}

function renderCapture() {
  publishLive();
  if (!recordBtn) return;
  const state = rec?.state || 'idle';
  const live = state === 'recording' || state === 'paused';
  recordBtn.textContent = '';
  recordBtn.appendChild(icon(live ? 'ui/stop' : 'ui/record', { size: 30 }));
  const label = live ? t('plugin.recorder.action.stop', null, 'Stop and save') : t('plugin.recorder.action.record', null, 'Record');
  recordBtn.setAttribute('aria-label', label);
  recordBtn.title = label;
  recordBtn.classList.toggle('is-live', live);
  recordBtn.classList.toggle('is-paused', state === 'paused');
  recordBtn.disabled = state === 'starting' || state === 'saving';
  pauseBtn.hidden = !live;
  discardBtn.hidden = !live;
  const paused = state === 'paused';
  pauseBtn.replaceChildren(icon(paused ? 'ui/play' : 'ui/pause', { size: 16 }));
  const pl = paused ? t('plugin.recorder.action.resume', null, 'Resume') : t('plugin.recorder.action.pause', null, 'Pause');
  pauseBtn.setAttribute('aria-label', pl);
  pauseBtn.title = pl;
  capView?.classList.toggle('is-live', live);
  capView?.classList.toggle('is-paused', paused);
  if (deviceSelect) deviceSelect.disabled = live || state === 'starting';
  if (!live) {
    timerEl.textContent = formatClock(state === 'saving' ? rec?.engine?.elapsed() || 0 : 0);
    if (state === 'idle') {
      liveWave.update({ peaks: null });
      meter.reset?.();
      if (!canRecord()) setCapStatus(t('plugin.recorder.status.noMic', null, 'This screen cannot use a microphone'), 'error');
      else if (armedTitle) setCapStatus(t('plugin.recorder.status.armed', { title: armedTitle }, `Ready to record "${armedTitle}": press record`), 'armed');
      else setCapStatus('');
    }
  }
}

async function refreshDevices() {
  if (!deviceSelect) return;
  const inputs = await listInputs();
  let saved = '';
  try { saved = localStorage.getItem(DEVICE_KEY) || ''; } catch (_) { /* private mode */ }
  const options = [{ value: 'default', label: t('plugin.recorder.deviceDefault', null, 'Default microphone') }];
  inputs.filter((d) => d.deviceId && d.deviceId !== 'default').forEach((d, i) => {
    options.push({ value: d.deviceId, label: d.label || t('plugin.recorder.deviceN', { n: i + 1 }, `Microphone ${i + 1}`) });
  });
  deviceSelect.setOptions(options);
  deviceSelect.value = options.some((o) => o.value === saved) ? saved : 'default';
  // A choice only when there is one to make.
  deviceSelect.hidden = options.length < 3;
}

async function toggleRecord() {
  if (!rec) return startRecording();
  if (rec.state === 'recording' || rec.state === 'paused') return stopRecording();
  return undefined;
}

async function startRecording() {
  if (rec || !canRecord()) {
    if (!canRecord()) toast(t('plugin.recorder.status.noMic', null, 'This screen cannot use a microphone'), { type: 'error' });
    return;
  }
  const title = armedTitle || defaultTitle();
  armedTitle = '';
  rec = { state: 'starting', title, id: null, mime: '', uploader: null, engine: null, closed: false };
  renderCapture();
  setCapStatus(t('plugin.recorder.status.starting', null, 'Starting the microphone'));
  const mine = rec;
  const engine = createRecorder({
    deviceId: deviceSelect?.value,
    onChunk: (blob, secs) => mine.uploader?.push(blob, secs),
    onFrame: (peak, secs) => onFrame(mine, peak, secs),
    onError: (e) => toast(errText(e, 'plugin.recorder.toast.micError', 'The microphone stopped'), { type: 'error' }),
  });
  mine.engine = engine;
  let info;
  try {
    info = await engine.start();
  } catch (e) {
    engine.release();
    rec = null;
    renderCapture();
    const denied = e?.name === 'NotAllowedError' || e?.name === 'SecurityError';
    setCapStatus(denied ? t('plugin.recorder.status.denied', null, 'The microphone is not allowed') : t('plugin.recorder.status.micFailed', null, 'No microphone could be opened'), 'error');
    return;
  }
  mine.mime = info.mime;
  // The server side of the recording; chunks wait in the uploader until
  // the id is known, then go one a second.
  const queued = [];
  mine.uploader = { push: (blob, secs) => queued.push([blob, secs]) };
  try {
    const created = await api('/recordings', jsonBody('POST', { title, mime: info.mime }));
    mine.id = created.id;
  } catch (e) {
    mine.id = null;
    toast(errText(e, 'plugin.recorder.toast.serverFailed', 'The server cannot save now: the recording is kept here and sent at the end'), { type: 'warning' });
  }
  const uploader = new ChunkUploader({
    send: async (seq, blob, secs) => {
      if (!mine.id) { const err = new Error('no server recording'); err.fatal = true; throw err; }
      const res = await apiRequest(`${API}/recordings/${enc(mine.id)}/chunk?seq=${seq}&t=${secs.toFixed(2)}`, {
        method: 'POST', body: blob, headers: { 'Content-Type': 'application/octet-stream' },
      });
      if (!res.ok) {
        const body = await res.json().catch(() => null);
        const err = new Error(body?.error || res.statusText);
        err.fatal = res.status === 400 || res.status === 404;
        throw err;
      }
    },
  });
  mine.uploader = uploader;
  for (const [blob, secs] of queued) uploader.push(blob, secs);
  mine.state = 'recording';
  setCapStatus('');
  renderCapture();
  window.dispatchEvent(new CustomEvent('recorder:changed'));
  void loadList();
}

function onFrame(mine, peak, secs) {
  if (rec !== mine || !tileEl) return;
  meter?.update(peak);
  timerEl.textContent = formatClock(secs);
  const span = 8;
  liveWave?.update({ peaks: mine.engine.peaks, from: Math.max(0, secs - span), to: Math.max(span, secs) });
  if (mine.uploader?.failed && !mine.warned) {
    mine.warned = true;
    setCapStatus(t('plugin.recorder.status.offline', null, 'Not saving to the server right now: the audio is kept here'), 'warning');
  }
}

function togglePause() {
  if (!rec?.engine) return;
  if (rec.state === 'recording') { rec.engine.pause(); rec.state = 'paused'; }
  else if (rec.state === 'paused') { rec.engine.resume(); rec.state = 'recording'; }
  renderCapture();
}

async function stopRecording() {
  const mine = rec;
  if (!mine || mine.closed) return;
  mine.closed = true;
  mine.state = 'saving';
  renderCapture();
  setCapStatus(t('plugin.recorder.status.saving', null, 'Saving'));
  const { duration, peaks } = await mine.engine.stop();
  let saved = null;
  try {
    const sent = mine.uploader && typeof mine.uploader.drain === 'function' ? await mine.uploader.drain() : false;
    if (sent && mine.id) {
      saved = await api(`/recordings/${enc(mine.id)}/finish`, jsonBody('POST', { duration, peaks, lang: voiceLang() }));
    } else {
      // Chunked upload failed: send everything kept in memory at once.
      const blobs = mine.uploader?.blobs || [];
      const whole = new Blob(blobs, { type: mine.mime || 'audio/webm' });
      const qs = new URLSearchParams({ title: mine.title, mime: mine.mime || 'audio/webm', duration: duration.toFixed(2), lang: voiceLang() });
      const res = await apiFetch(`${API}/import?${qs}`, { method: 'POST', body: whole, headers: { 'Content-Type': 'application/octet-stream' } });
      saved = res?.data;
      if (saved?.id) await api(`/recordings/${enc(saved.id)}`, jsonBody('PUT', { peaks })).catch(() => null);
      // The half-uploaded copy is not needed any more.
      if (mine.id && saved?.id) await api(`/recordings/${enc(mine.id)}`, { method: 'DELETE' }).catch(() => null);
    }
  } catch (e) {
    toast(errText(e, 'plugin.recorder.toast.saveFailed', 'The recording could not be saved'), { type: 'error' });
    offerDownload(mine);
  }
  rec = null;
  publishLive();
  window.dispatchEvent(new CustomEvent('recorder:changed'));
  if (!tileEl) return;
  renderCapture();
  setCapStatus('');
  await loadList();
  if (saved?.id) {
    toast(t('plugin.recorder.toast.saved', { title: saved.title }, `Saved "${saved.title}"`), { type: 'success' });
    await openRecording(saved.id);
    // Server-side transcription needs ffmpeg; without it the window decodes.
    if (!status.ffmpeg && status.settings?.auto_transcribe && status.whisper && saved.duration >= 0.5) void transcribe();
  }
}

/** Last resort: hand the audio to the user as a download. */
function offerDownload(mine) {
  const blobs = mine.uploader?.blobs || [];
  if (!blobs.length) return;
  const url = URL.createObjectURL(new Blob(blobs, { type: mine.mime || 'audio/webm' }));
  const a = document.createElement('a');
  a.href = url;
  a.download = `${mine.title || 'recording'}.webm`;
  document.body.appendChild(a);
  a.click();
  a.remove();
  window.setTimeout(() => URL.revokeObjectURL(url), 60_000);
}

async function discardRecording() {
  const mine = rec;
  if (!mine || mine.closed) return;
  if (!await confirmDialog(t('plugin.recorder.confirm.discard', null, 'Discard this recording?'))) return;
  if (rec !== mine || mine.closed) return;
  mine.closed = true;
  await mine.engine.stop();
  await mine.uploader?.drain?.();
  if (mine.id) {
    // Finish first so it is a normal recording, then delete it to the trash.
    await api(`/recordings/${enc(mine.id)}/finish`, jsonBody('POST', { duration: 0 })).catch(() => null);
    await api(`/recordings/${enc(mine.id)}`, { method: 'DELETE' }).catch(() => null);
  }
  rec = null;
  publishLive();
  window.dispatchEvent(new CustomEvent('recorder:changed'));
  if (!tileEl) return;
  renderCapture();
  await loadList();
}

/* ── Player view ────────────────────────────────────────────── */

function buildPlayer() {
  playView = document.createElement('div');
  playView.className = 'recorder-player';
  playView.hidden = true;

  transcribeBtn = toolButton('ui/type', t('plugin.recorder.action.transcribe', null, 'Transcribe'), () => void transcribe());
  trimBtn = toolButton('ui/scissors', t('plugin.recorder.action.trim', null, 'Trim'), () => startTrim());
  exportBtn = toolButton('ui/download', t('plugin.recorder.action.export', null, 'Export'), (e) => openExportMenu(e));
  playBar = toolbar([
    toolButton('ui/pencil', t('plugin.recorder.action.rename', null, 'Rename'), () => void renameRecording(current)),
    toolButton('ui/list', t('plugin.recorder.action.tags', null, 'Tags'), () => void editTags()),
    transcribeBtn,
    trimBtn,
    exportBtn,
    toolButton('ui/doc', t('plugin.recorder.action.toNotes', null, 'Copy to Notes'), () => void copyToNotes()),
    toolButton('ui/copy', t('plugin.recorder.action.copy', null, 'Copy transcript'), () => void copyTranscript()),
    toolButton('ui/trash', t('plugin.recorder.action.delete', null, 'Delete'), () => void deleteRecording(current), { danger: true }),
  ], { className: 'recorder-player-bar', label: t('plugin.recorder.recordingActions', null, 'Recording actions'), compact: true });
  playBar.dataset.paneBar = '';
  playView.appendChild(playBar);

  const scroll = document.createElement('div');
  scroll.className = 'recorder-player-scroll';
  playView.appendChild(scroll);

  const head = document.createElement('header');
  head.className = 'recorder-head';
  titleEl = document.createElement('h2');
  titleEl.className = 'recorder-title';
  metaEl = metaLine([], 'recorder-meta');
  tagRow = document.createElement('div');
  tagRow.className = 'recorder-tags';
  head.append(titleEl, metaEl, tagRow);
  scroll.appendChild(head);

  waveBox = document.createElement('div');
  waveBox.className = 'recorder-wavebox';
  waveBox.tabIndex = 0;
  waveBox.setAttribute('role', 'slider');
  waveBox.setAttribute('aria-label', t('plugin.recorder.position', null, 'Position'));
  wave = waveform({ className: 'recorder-wave' });
  waveProgress = document.createElement('div');
  waveProgress.className = 'recorder-wave-progress';
  playhead = document.createElement('div');
  playhead.className = 'recorder-playhead';
  trimShade = document.createElement('div');
  trimShade.className = 'recorder-trim';
  trimShade.hidden = true;
  const trimL = document.createElement('div');
  trimL.className = 'recorder-trim-out recorder-trim-out--start';
  const trimR = document.createElement('div');
  trimR.className = 'recorder-trim-out recorder-trim-out--end';
  const handleL = document.createElement('div');
  handleL.className = 'recorder-trim-handle recorder-trim-handle--start';
  const handleR = document.createElement('div');
  handleR.className = 'recorder-trim-handle recorder-trim-handle--end';
  trimShade.append(trimL, trimR, handleL, handleR);
  waveBox.append(wave, waveProgress, playhead, trimShade);
  waveBox.addEventListener('pointerdown', onWavePointer);
  waveBox.addEventListener('keydown', onWaveKey);
  scroll.appendChild(waveBox);

  trimBar = document.createElement('div');
  trimBar.className = 'recorder-trimbar';
  trimBar.hidden = true;
  trimLabel = document.createElement('span');
  trimLabel.className = 'recorder-trim-label';
  trimBar.append(
    trimLabel,
    toolButton('ui/play', t('plugin.recorder.action.previewTrim', null, 'Play the kept part'), () => previewTrim()),
    toolButton('ui/close', t('plugin.recorder.action.cancel', null, 'Cancel'), () => endTrim()),
    toolButton('ui/check', t('plugin.recorder.action.applyTrim', null, 'Keep this part'), () => void applyTrim()),
  );
  scroll.appendChild(trimBar);

  const transport = document.createElement('div');
  transport.className = 'recorder-transport';
  const back = toolButton('ui/skip-previous', t('plugin.recorder.action.back', null, 'Back 10 seconds'), () => skip(-10));
  const fwd = toolButton('ui/skip-next', t('plugin.recorder.action.forward', null, 'Forward 10 seconds'), () => skip(10));
  playBtn = controlButton();
  playBtn.className = 'recorder-play-btn';
  playBtn.addEventListener('click', () => togglePlay());
  timeEl = document.createElement('span');
  timeEl.className = 'recorder-time';
  speedBtn = controlButton();
  speedBtn.className = 'recorder-speed';
  speedBtn.dataset.textOk = '';
  speedBtn.addEventListener('click', () => setSpeed(nextSpeed(speed)));
  transport.append(timeEl, back, playBtn, fwd, speedBtn);
  scroll.appendChild(transport);

  const tSection = document.createElement('section');
  tSection.className = 'recorder-transcript';
  transcriptHead = document.createElement('div');
  transcriptHead.className = 'recorder-transcript-head';
  transcriptHead.appendChild(eyebrow(t('plugin.recorder.transcript', null, 'Transcript')));
  transcriptProgress = progress({ value: 0 });
  transcriptProgress.classList.add('recorder-transcript-progress');
  transcriptProgress.hidden = true;
  transcriptHead.appendChild(transcriptProgress);
  transcriptBody = document.createElement('div');
  transcriptBody.className = 'recorder-transcript-body';
  tSection.append(transcriptHead, transcriptBody);
  scroll.appendChild(tSection);

  audioEl = document.createElement('audio');
  audioEl.preload = 'metadata';
  audioEl.addEventListener('timeupdate', onTime);
  audioEl.addEventListener('play', renderPlay);
  audioEl.addEventListener('pause', renderPlay);
  audioEl.addEventListener('ended', renderPlay);
  audioEl.addEventListener('loadedmetadata', () => {
    audioEl.playbackRate = speed;
    if (pendingSeek != null) { seek(pendingSeek); pendingSeek = null; }
  });
  playView.appendChild(audioEl);
  setSpeed(1);
  return playView;
}

function duration() {
  const d = current?.duration || 0;
  if (d > 0) return d;
  return Number.isFinite(audioEl?.duration) ? audioEl.duration : 0;
}

async function openRecording(id, { seek: at = null } = {}) {
  let full;
  try {
    full = await api(`/recordings/${enc(id)}`);
  } catch (e) {
    toast(errText(e, 'plugin.recorder.toast.loadFailed', 'Could not load the recordings'), { type: 'error' });
    return;
  }
  if (!tileEl || !full) return;
  const same = current?.id === full.id;
  current = full;
  endTrim();
  showView('player');
  nav?.show('detail');
  if (!same) {
    audioEl.pause();
    audioEl.src = `${API}/recordings/${enc(full.id)}/audio?v=${enc(full.updated_at)}`;
    pendingSeek = at;
  } else if (at != null) {
    seek(at);
  }
  renderPlayer();
  if (!full.peaks && full.state === 'ready') void computeMissingPeaks(full);
  schedulePoll();
}

async function refreshCurrent() {
  if (!current) return;
  try {
    const full = await api(`/recordings/${enc(current.id)}`);
    if (full && current?.id === full.id) {
      const audioChanged = full.updated_at !== current.updated_at && full.size !== current.size;
      current = full;
      if (audioChanged) audioEl.src = `${API}/recordings/${enc(full.id)}/audio?v=${enc(full.updated_at)}`;
      renderPlayer();
    }
  } catch (_) {
    // Deleted meanwhile.
    current = null;
    openCapture();
  }
}

function renderPlayer() {
  if (!current || !titleEl) return;
  titleEl.textContent = current.title || defaultTitle();
  metaEl.set([fmtDate(current.created_at, { long: true }), formatDuration(duration()), formatSize(current.size)]);
  tagRow.textContent = '';
  for (const tag of current.tags || []) {
    const c = chip({ label: `#${tag}`, onClick: () => { activeTag = tag; nav?.back(); void loadList(); } });
    c.classList.add('recorder-tag-chip');
    tagRow.appendChild(c);
  }
  tagRow.hidden = !(current.tags || []).length;
  wave.update({ peaks: current.peaks || null, duration: duration() });
  const ready = current.state === 'ready';
  for (const b of playBar.querySelectorAll('button')) b.disabled = !ready;
  const running = current.transcript_state === 'running';
  transcribeBtn.disabled = !ready || running;
  renderPlay();
  onTime();
  renderTranscript();
}

function renderPlay() {
  if (!playBtn) return;
  const playing = audioEl && !audioEl.paused && !audioEl.ended;
  playBtn.replaceChildren(icon(playing ? 'ui/pause' : 'ui/play', { size: 26 }));
  const label = playing ? t('plugin.recorder.action.pausePlay', null, 'Pause') : t('plugin.recorder.action.play', null, 'Play');
  playBtn.setAttribute('aria-label', label);
  playBtn.title = label;
}

function onTime() {
  if (!audioEl || !timeEl) return;
  const d = duration();
  const now = audioEl.currentTime || 0;
  if (trim && now >= trim.end && !audioEl.paused) audioEl.pause();
  timeEl.textContent = `${formatDuration(now)} / ${formatDuration(d)}`;
  const f = d > 0 ? Math.min(1, now / d) : 0;
  waveProgress.style.width = `${(f * 100).toFixed(3)}%`;
  playhead.style.left = `${(f * 100).toFixed(3)}%`;
  waveBox.setAttribute('aria-valuemin', '0');
  waveBox.setAttribute('aria-valuemax', String(Math.round(d)));
  waveBox.setAttribute('aria-valuenow', String(Math.round(now)));
  waveBox.setAttribute('aria-valuetext', formatDuration(now));
  // Follow the playing passage in the transcript.
  const segs = current?.segments || [];
  const k = segmentAt(segs, now);
  for (const el of transcriptBody.querySelectorAll('.recorder-seg')) {
    el.classList.toggle('is-now', Number(el.dataset.index) === k && now > 0);
  }
}

function togglePlay() {
  if (!audioEl?.src) return;
  if (audioEl.paused) {
    if (trim && (audioEl.currentTime < trim.start || audioEl.currentTime >= trim.end - 0.05)) seek(trim.start);
    void audioEl.play().catch((e) => toast(errText(e, 'plugin.recorder.toast.playFailed', 'Cannot play this recording'), { type: 'error' }));
  } else {
    audioEl.pause();
  }
}

function seek(secs) {
  if (!audioEl) return;
  const d = duration();
  const tt = Math.max(0, d > 0 ? Math.min(secs, d - 0.01) : secs);
  try { audioEl.currentTime = tt; } catch (_) { pendingSeek = tt; }
  onTime();
}

function skip(delta) {
  seek((audioEl?.currentTime || 0) + delta);
}

function setSpeed(s) {
  speed = s;
  if (audioEl) audioEl.playbackRate = s;
  if (speedBtn) {
    speedBtn.textContent = speedLabel(s);
    const label = t('plugin.recorder.speed', { speed: speedLabel(s) }, `Speed ${speedLabel(s)}`);
    speedBtn.setAttribute('aria-label', label);
    speedBtn.title = label;
  }
}

function waveTime(clientX) {
  const r = waveBox.getBoundingClientRect();
  const f = r.width > 0 ? Math.min(1, Math.max(0, (clientX - r.left) / r.width)) : 0;
  return f * duration();
}

function onWavePointer(e) {
  if (!current || e.button > 0) return;
  e.preventDefault();
  waveBox.focus({ preventScroll: true });
  let mode = 'seek';
  if (trim) {
    const r = waveBox.getBoundingClientRect();
    const d = duration() || 1;
    const xs = r.left + (trim.start / d) * r.width;
    const xe = r.left + (trim.end / d) * r.width;
    const grab = e.pointerType === 'touch' ? 24 : 12;
    if (Math.abs(e.clientX - xs) <= grab && Math.abs(e.clientX - xs) <= Math.abs(e.clientX - xe)) mode = 'start';
    else if (Math.abs(e.clientX - xe) <= grab) mode = 'end';
  }
  const apply = (ev) => {
    const at = waveTime(ev.clientX);
    if (mode === 'seek') seek(at);
    else {
      trim = mode === 'start' ? clampTrim(at, trim.end, duration()) : clampTrim(trim.start, at, duration());
      renderTrim();
    }
  };
  apply(e);
  try { waveBox.setPointerCapture(e.pointerId); } catch (_) { /* old engines */ }
  const move = (ev) => apply(ev);
  const up = () => {
    waveBox.removeEventListener('pointermove', move);
    waveBox.removeEventListener('pointerup', up);
    waveBox.removeEventListener('pointercancel', up);
  };
  waveBox.addEventListener('pointermove', move);
  waveBox.addEventListener('pointerup', up);
  waveBox.addEventListener('pointercancel', up);
}

function onWaveKey(e) {
  if (e.key === 'ArrowLeft') { e.preventDefault(); skip(-5); }
  else if (e.key === 'ArrowRight') { e.preventDefault(); skip(5); }
  else if (e.key === 'Home') { e.preventDefault(); seek(0); }
  else if (e.key === 'End') { e.preventDefault(); seek(duration()); }
}

/* ── Transcript ─────────────────────────────────────────────── */

function renderTranscript() {
  transcriptBody.textContent = '';
  const st = current?.transcript_state || '';
  const running = st === 'running';
  transcriptProgress.hidden = !running;
  if (running) transcriptProgress.set((current.transcript_progress || 0) * 100);
  const segs = current?.segments || [];
  if (segs.length && !running) {
    segs.forEach((s, i) => {
      const line = document.createElement('div');
      line.className = 'recorder-seg';
      line.dataset.index = String(i);
      const at = controlButton();
      at.className = 'recorder-seg-at';
      at.textContent = formatDuration(s.start);
      at.dataset.textOk = '';
      at.setAttribute('aria-label', t('plugin.recorder.playFrom', { time: formatDuration(s.start) }, `Play from ${formatDuration(s.start)}`));
      at.addEventListener('click', () => {
        seek(s.start);
        if (audioEl.paused) void audioEl.play().catch(() => {});
      });
      const text = document.createElement('p');
      text.className = 'recorder-seg-text';
      for (const part of splitMatch(s.text, query.trim().split(/\s+/)[0] || '')) {
        if (part.match) {
          const m = document.createElement('mark');
          m.textContent = part.text;
          text.appendChild(m);
        } else {
          text.appendChild(document.createTextNode(part.text));
        }
      }
      line.append(at, text);
      transcriptBody.appendChild(line);
    });
    onTime();
    return;
  }
  let title;
  let body = '';
  if (running) {
    title = t('plugin.recorder.transcribing', null, 'Transcribing');
  } else if (st === 'failed') {
    title = t('plugin.recorder.transcriptFailed', null, 'The transcription failed');
    body = current.transcript_error === 'interrupted' ? t('plugin.recorder.transcriptInterrupted', null, 'It was interrupted. Try again.') : current.transcript_error || '';
  } else if (st === 'done') {
    title = t('plugin.recorder.transcriptEmpty', null, 'No speech was heard');
  } else {
    title = t('plugin.recorder.noTranscript', null, 'No transcript yet');
    body = status.whisper ? '' : t('plugin.recorder.whisperOff', null, 'Speech recognition is not running. Turn on Whisper in Settings, Voice.');
  }
  const empty = emptyState({ icon: running ? undefined : 'ui/type', title, body });
  empty.classList.add('recorder-transcript-empty');
  if (!running && current?.state === 'ready') {
    empty.appendChild(button({
      icon: 'ui/type',
      label: st === 'failed' || st === 'done' ? t('plugin.recorder.action.retry', null, 'Try again') : t('plugin.recorder.action.transcribe', null, 'Transcribe'),
      variant: 'primary',
      size: 'sm',
      onClick: () => void transcribe(),
    }));
  }
  if (running) empty.prepend(spinner({ size: 20 }));
  transcriptBody.appendChild(empty);
}

async function transcribe() {
  if (!current || current.state !== 'ready') return;
  const id = current.id;
  const lang = voiceLang();
  try {
    if (status.ffmpeg) {
      current = await api(`/recordings/${enc(id)}/transcribe`, jsonBody('POST', { lang }));
    } else {
      // The server cannot decode: decode here to 16 kHz mono PCM.
      current = { ...current, transcript_state: 'running', transcript_progress: 0 };
      renderPlayer();
      const blob = await apiFetch(`${API}/recordings/${enc(id)}/audio`, { responseType: 'blob' });
      const buf = await decodeAudio(await blob.arrayBuffer(), 16000);
      const pcm = toPcm16(mixDown(buf));
      const res = await apiFetch(`${API}/recordings/${enc(id)}/transcribe?lang=${enc(lang)}`, {
        method: 'POST', body: pcm, headers: { 'Content-Type': 'application/octet-stream' },
      });
      current = res?.data || current;
    }
  } catch (e) {
    toast(errText(e, 'plugin.recorder.toast.transcribeFailed', 'Could not start the transcription'), { type: 'error' });
    await refreshCurrent();
    return;
  }
  if (current?.id === id) renderPlayer();
  schedulePoll();
  void loadList();
}

function transcriptOf(r = current) {
  return transcriptText(r?.segments || []);
}

async function copyTranscript() {
  const text = transcriptOf();
  if (!text) {
    toast(t('plugin.recorder.toast.noTranscript', null, 'There is no transcript yet'), { type: 'info' });
    return;
  }
  try {
    await navigator.clipboard.writeText(text);
    toast(t('plugin.recorder.toast.copied', null, 'Transcript copied'), { type: 'success' });
  } catch (_) {
    toast(t('plugin.recorder.toast.copyFailed', null, 'Could not copy'), { type: 'error' });
  }
}

/** Notes has a plain REST create; use it when Notes is installed. */
async function copyToNotes() {
  if (!current) return;
  const text = transcriptOf();
  if (!text) {
    toast(t('plugin.recorder.toast.noTranscript', null, 'There is no transcript yet'), { type: 'info' });
    return;
  }
  const head = `${fmtDate(current.created_at, { long: true })} · ${formatDuration(duration())}`;
  const tags = (current.tags || []).map((x) => `#${x}`).join(' ');
  const body = [`_${head}_`, '', text, tags ? `\n${tags}` : ''].join('\n').trim();
  try {
    await apiFetch('/api/notes', jsonBody('POST', { title: current.title, body }));
    toast(t('plugin.recorder.toast.toNotes', null, 'Saved to Notes'), { type: 'success' });
    window.dispatchEvent(new CustomEvent('plugin:focus', { detail: { name: 'notes' } }));
  } catch (e) {
    const missing = e?.status === 404;
    toast(missing ? t('plugin.recorder.toast.noNotes', null, 'Install Notes to keep transcripts there') : errText(e, 'plugin.recorder.toast.notesFailed', 'Could not save to Notes'), { type: 'error' });
  }
}

/** Recordings without peaks (recovered, imported): decode and store them. */
async function computeMissingPeaks(r) {
  try {
    const blob = await apiFetch(`${API}/recordings/${enc(r.id)}/audio`, { responseType: 'blob' });
    const buf = await decodeAudio(await blob.arrayBuffer());
    const peaks = computePeaks(mixDown(buf), buf.sampleRate, PEAK_RATE);
    const updated = await api(`/recordings/${enc(r.id)}`, jsonBody('PUT', { peaks }));
    if (current?.id === r.id && updated) {
      current = { ...current, peaks: updated.peaks };
      wave.update({ peaks: current.peaks, duration: duration() });
    }
  } catch (_) { /* no picture, still playable */ }
}

/* ── Trim ───────────────────────────────────────────────────── */

function startTrim() {
  if (!current || current.state !== 'ready') return;
  trim = clampTrim(0, duration(), duration());
  trimShade.hidden = false;
  trimBar.hidden = false;
  playView.classList.add('is-trimming');
  renderTrim();
}

function endTrim() {
  trim = null;
  if (trimShade) trimShade.hidden = true;
  if (trimBar) trimBar.hidden = true;
  playView?.classList.remove('is-trimming');
}

function renderTrim() {
  if (!trim) return;
  const d = duration() || 1;
  const a = (trim.start / d) * 100;
  const b = (trim.end / d) * 100;
  trimShade.style.setProperty('--trim-start', `${a.toFixed(3)}%`);
  trimShade.style.setProperty('--trim-end', `${b.toFixed(3)}%`);
  trimLabel.textContent = t('plugin.recorder.trimRange', {
    start: formatClock(trim.start), end: formatClock(trim.end), length: formatDuration(trim.end - trim.start),
  }, `${formatClock(trim.start)} to ${formatClock(trim.end)} (${formatDuration(trim.end - trim.start)})`);
}

function previewTrim() {
  if (!trim) return;
  seek(trim.start);
  void audioEl.play().catch(() => {});
}

async function applyTrim() {
  if (!trim || !current) return;
  const { start, end } = trim;
  const id = current.id;
  audioEl.pause();
  trimBar.classList.add('is-busy');
  try {
    let updated;
    if (status.ffmpeg) {
      updated = await api(`/recordings/${enc(id)}/trim`, jsonBody('POST', { start, end }));
    } else {
      // In the browser: decode, keep the range, write a WAV.
      const blob = await apiFetch(`${API}/recordings/${enc(id)}/audio`, { responseType: 'blob' });
      const buf = await decodeAudio(await blob.arrayBuffer());
      const kept = sliceSamples(mixDown(buf), buf.sampleRate, start, end);
      const wav = encodeWav(kept, buf.sampleRate);
      const qs = new URLSearchParams({ start: start.toFixed(3), end: end.toFixed(3), duration: (kept.length / buf.sampleRate).toFixed(3), mime: 'audio/wav' });
      const res = await apiFetch(`${API}/recordings/${enc(id)}/audio?${qs}`, { method: 'PUT', body: wav, headers: { 'Content-Type': 'audio/wav' } });
      updated = res?.data;
    }
    endTrim();
    if (updated && current?.id === id) {
      current = updated;
      audioEl.src = `${API}/recordings/${enc(id)}/audio?v=${enc(updated.updated_at)}`;
      renderPlayer();
    }
    toast(t('plugin.recorder.toast.trimmed', null, 'Trimmed. The original is in the Files trash'), { type: 'success' });
    void loadList();
  } catch (e) {
    toast(errText(e, 'plugin.recorder.toast.trimFailed', 'Could not trim'), { type: 'error' });
  } finally {
    trimBar?.classList.remove('is-busy');
  }
}

/* ── Rename, tags, delete, export ───────────────────────────── */

async function renameRecording(r) {
  if (!r) return;
  const title = await promptDialog(t('plugin.recorder.prompt.rename', null, 'New name'), r.title);
  if (title == null || !title.trim() || title.trim() === r.title) return;
  try {
    const updated = await api(`/recordings/${enc(r.id)}`, jsonBody('PUT', { title: title.trim() }));
    if (current?.id === r.id && updated) { current = updated; renderPlayer(); }
    void loadList();
  } catch (e) {
    toast(errText(e, 'plugin.recorder.toast.renameFailed', 'Could not rename'), { type: 'error' });
  }
}

async function editTags() {
  if (!current) return;
  const value = await promptDialog(t('plugin.recorder.prompt.tags', null, 'Tags, separated by commas'), (current.tags || []).join(', '));
  if (value == null) return;
  try {
    const updated = await api(`/recordings/${enc(current.id)}`, jsonBody('PUT', { tags: value }));
    if (updated) { current = updated; renderPlayer(); }
    void loadList();
  } catch (e) {
    toast(errText(e, 'plugin.recorder.toast.saveFailed', 'The recording could not be saved'), { type: 'error' });
  }
}

async function deleteRecording(r) {
  if (!r) return;
  if (!await confirmDialog(t('plugin.recorder.confirm.delete', { title: r.title }, `Delete "${r.title}"? The file goes to the Files trash.`))) return;
  try {
    await api(`/recordings/${enc(r.id)}`, { method: 'DELETE' });
    if (current?.id === r.id) {
      audioEl.pause();
      audioEl.removeAttribute('src');
      current = null;
      openCapture();
      nav?.back();
    }
    toast(t('plugin.recorder.toast.deleted', null, 'Moved to the Files trash'), { type: 'success' });
    void loadList();
  } catch (e) {
    toast(errText(e, 'plugin.recorder.toast.deleteFailed', 'Could not delete'), { type: 'error' });
  }
}

const FORMAT_LABELS = { webm: 'WebM (Opus)', ogg: 'Ogg (Opus)', mp3: 'MP3', wav: 'WAV', m4a: 'M4A (AAC)' };

function fileExt(r) {
  return (r?.file || '').split('.').pop()?.toLowerCase() || 'webm';
}

function exportEntries() {
  if (!current) return [];
  const own = fileExt(current);
  const formats = status.ffmpeg && status.formats?.length ? status.formats : [own];
  const items = formats.map((f) => ({
    type: 'item',
    icon: 'ui/download',
    label: f === own
      ? t('plugin.recorder.export.copy', { format: FORMAT_LABELS[f] || f.toUpperCase() }, `Copy (${FORMAT_LABELS[f] || f})`)
      : t('plugin.recorder.export.as', { format: FORMAT_LABELS[f] || f.toUpperCase() }, `Save as ${FORMAT_LABELS[f] || f}`),
    onClick: () => void exportAs(f),
  }));
  items.push({ type: 'separator' });
  items.push({
    type: 'item', icon: 'ui/folder-open', label: t('plugin.recorder.export.reveal', null, 'Show in Files'),
    onClick: () => revealInFiles((current.path || '').split('/').slice(0, -1).join('/')),
  });
  return items;
}

function openExportMenu() {
  const r = exportBtn.getBoundingClientRect();
  openContextMenu(exportEntries(), r.left, r.bottom + 4);
}

async function exportAs(format) {
  if (!current) return;
  toast(t('plugin.recorder.toast.exporting', null, 'Exporting'), { type: 'info', duration: 1500 });
  try {
    const res = await api(`/recordings/${enc(current.id)}/export`, jsonBody('POST', { format }));
    toast(t('plugin.recorder.toast.exported', { path: res.path }, `Saved to ${res.path}`), { type: 'success', duration: 6000 });
    if (res.folder) revealInFiles(res.folder);
  } catch (e) {
    toast(errText(e, 'plugin.recorder.toast.exportFailed', 'Export failed'), { type: 'error' });
  }
}

async function importFiles() {
  let files;
  try {
    files = await pickFiles({ accept: 'audio/*,.webm,.ogg,.opus,.mp3,.wav,.m4a,.flac', multiple: true });
  } catch (_) { return; }
  let last = null;
  for (const f of files || []) {
    try {
      const title = f.name.replace(/\.[^.]+$/, '');
      const qs = new URLSearchParams({ title, mime: f.type || 'audio/webm', lang: voiceLang() });
      const res = await apiFetch(`${API}/import?${qs}`, { method: 'POST', body: f, headers: { 'Content-Type': 'application/octet-stream' } });
      last = res?.data || last;
    } catch (e) {
      toast(errText(e, 'plugin.recorder.toast.importFailed', 'Could not import'), { type: 'error' });
    }
  }
  await loadList();
  if (last?.id) await openRecording(last.id);
}

/* ── Settings ───────────────────────────────────────────────── */

let settingsDialog = null;

function openSettings() {
  settingsDialog?.destroy?.();
  const s = status.settings || {};
  const folder = input({ value: s.folder || 'Recordings', label: t('plugin.recorder.settings.folder', null, 'Recordings folder') });
  const exportFolder = input({ value: s.export_folder || 'Music', label: t('plugin.recorder.settings.exportFolder', null, 'Export folder') });
  let save = null;
  const auto = toggleRow({
    label: t('plugin.recorder.settings.auto', null, 'Transcribe new recordings'),
    checked: !!s.auto_transcribe,
    onChange: (on) => void save?.({ auto_transcribe: !!on }),
  });
  save = async (patch) => {
    try {
      const next = await api('/settings', jsonBody('PUT', patch));
      if (next) status.settings = next;
      folder.value = status.settings.folder;
      exportFolder.value = status.settings.export_folder;
    } catch (e) {
      toast(errText(e, 'plugin.recorder.toast.settingsFailed', 'Could not save the settings'), { type: 'error' });
      folder.value = status.settings.folder;
      exportFolder.value = status.settings.export_folder;
    }
  };
  folder.addEventListener('change', () => void save({ folder: folder.value }));
  exportFolder.addEventListener('change', () => void save({ export_folder: exportFolder.value }));
  settingsDialog = modal({
    title: t('plugin.recorder.settings.title', null, 'Recorder settings'),
    body: [
      field({ label: t('plugin.recorder.settings.folder', null, 'Recordings folder'), control: folder }),
      field({ label: t('plugin.recorder.settings.exportFolder', null, 'Export folder'), control: exportFolder }),
      auto,
    ],
  });
  settingsDialog.open();
}

/* ── Tile ───────────────────────────────────────────────────── */

function buildListPane() {
  listPane = document.createElement('div');
  listPane.className = 'recorder-list';
  listScroll = document.createElement('div');
  listScroll.className = 'recorder-list-scroll';
  listPane.appendChild(listScroll);

  tagStrip = document.createElement('div');
  tagStrip.className = 'recorder-tags-strip';
  tagStrip.setAttribute('role', 'group');
  tagStrip.setAttribute('aria-label', t('plugin.recorder.action.tags', null, 'Tags'));
  tagStrip.hidden = true;
  listScroll.appendChild(tagStrip);

  rowsEl = document.createElement('div');
  rowsEl.className = 'recorder-rows';
  rowsEl.setAttribute('role', 'list');
  listScroll.appendChild(rowsEl);
  releasePull = pullRefresh(listScroll, () => loadList());
  return listPane;
}

function onKeydown(e) {
  if (!tileEl?.contains(document.activeElement)) return;
  if (e.target.closest?.('input, textarea, select, [contenteditable="true"]')) return;
  if (e.key === ' ' && view === 'player' && !e.target.closest?.('button')) {
    e.preventDefault();
    togglePlay();
  } else if ((e.ctrlKey || e.metaKey) && e.key.toLowerCase() === 'f') {
    e.preventDefault();
    nav?.back?.();
    searchEl?.input?.focus();
  }
}

/** Create the Recorder window. */
export function mountRecorderTile() {
  if (tileEl) return tileEl;
  ensureStylesheet();
  tileEl = document.createElement('section');
  tileEl.className = 'tile recorder-tile';
  tileEl.dataset.plugin = RECORDER_PLUGIN;

  const bar = document.createElement('div');
  bar.className = 'recorder-bar';
  bar.dataset.windowBar = '';
  const newLabel = t('plugin.recorder.action.new', null, 'New recording');
  const importLabel = t('plugin.recorder.action.import', null, 'Import audio');
  const settingsLabel = t('plugin.recorder.action.settings', null, 'Settings');
  // Icon-only, as the other windows' bars (minimal UI); labels are tooltips.
  const newBtn = toolButton('ui/mic', newLabel, () => openCapture());
  newBtn.dataset.keep = '';
  // The one search of the window, before the actions (docs/core/ui-components.md, Window layout).
  searchEl = searchBar({
    placeholder: t('plugin.recorder.search', null, 'Search recordings and transcripts'),
    onInput: (value) => {
      query = value;
      // Stacked, the results are on the list: bring it back without moving the caret.
      if (nav?.isStacked()) nav.reset();
      window.clearTimeout(searchTimer);
      searchTimer = window.setTimeout(() => void loadList(), 220);
    },
    onClear: () => { query = ''; void loadList(); },
    clearLabel: t('plugin.recorder.searchClear', null, 'Clear search'),
  });
  searchEl.classList.add('recorder-search');
  bar.append(
    searchEl,
    newBtn,
    toolButton('ui/upload', importLabel, () => void importFiles()),
    toolButton('ui/settings', settingsLabel, () => openSettings()),
  );
  tileEl.appendChild(bar);

  bodyEl = document.createElement('div');
  bodyEl.className = 'recorder-body';
  detailPane = document.createElement('div');
  detailPane.className = 'recorder-detail';
  detailPane.append(buildCapture(), buildPlayer());
  bodyEl.append(buildListPane(), detailPane);
  tileEl.appendChild(bodyEl);

  nav = paneStack(bodyEl, {
    panes: [
      { id: 'list', el: listPane },
      { id: 'detail', el: detailPane },
    ],
    onChange: ({ id, stacked }) => {
      if (stacked && id === 'list' && audioEl && !audioEl.paused) audioEl.pause();
    },
  });

  showView('capture');
  renderCapture();
  document.addEventListener('keydown', onKeydown);
  void loadStatus().then(() => { if (current) renderPlayer(); });
  const handOff = takeHandOff();
  if (handOff?.record) recordFromOutside();
  void loadList().then(() => {
    if (handOff?.memo) void showMemo(handOff.memo);
  });
  void refreshDevices();
  navigator.mediaDevices?.addEventListener?.('devicechange', refreshDevices);
  return tileEl;
}

/* ── Opening a memo from outside (the launcher's search) ─────── */

/** A hand-off left before the window mounted (`openPluginWith`):
 *  `{ memo: id }` (the launcher's search) or `{ record: true }` (the
 *  desktop widget). */
function takeHandOff() {
  const pending = window.__pendingPluginFocus;
  if (pending?.name !== RECORDER_PLUGIN) return null;
  const memo = typeof pending.memo === 'string' ? pending.memo : null;
  const record = pending.record === true;
  if (!memo && !record) return null;
  window.__pendingPluginFocus = null;
  return Date.now() - (pending.ts || 0) < 60000 ? { memo, record } : null;
}

/* ── The desktop widget's side (widget.js) ───────────────────── */

/** What the widget shows: `recorder:live` with this snapshot, also kept in
 *  `window.__recorderLive` for a widget mounted later. `elapsed` is the
 *  recorded time at `at` (it grows while `state` is `recording`). */
function publishLive() {
  const snap = {
    mounted: !!tileEl,
    state: rec?.state || 'idle',
    title: rec?.title || '',
    elapsed: rec?.engine?.elapsed?.() || 0,
    at: Date.now(),
  };
  window.__recorderLive = snap;
  window.dispatchEvent(new CustomEvent('recorder:live', { detail: snap }));
}

/** The widget's record button: start now, on the recorder view. */
function recordFromOutside() {
  if (!tileEl || rec) return;
  openCapture();
  void startRecording();
}

/** The widget's buttons while the window is open (`recorder:command`). */
function onCommand(e) {
  const command = e.detail?.command;
  if (command === 'record') recordFromOutside();
  else if (command === 'stop') void stopRecording();
  else if (command === 'pause') togglePause();
}

/** Show one memo in the player, unless a recording is in progress. */
async function showMemo(id) {
  if (!tileEl) return;
  if (rec && (rec.state === 'recording' || rec.state === 'paused')) return;
  await openRecording(id);
}

/** Deactivated: a recording in progress is stopped and saved, not lost. */
export function unmountRecorderTile() {
  if (rec && (rec.state === 'recording' || rec.state === 'paused')) void stopRecording();
  document.removeEventListener('keydown', onKeydown);
  navigator.mediaDevices?.removeEventListener?.('devicechange', refreshDevices);
  window.clearTimeout(searchTimer);
  window.clearTimeout(pollTimer);
  audioEl?.pause();
  releasePull?.();
  releasePull = null;
  settingsDialog?.destroy?.();
  settingsDialog = null;
  liveWave?.destroy?.();
  wave?.destroy?.();
  nav?.destroy();
  nav = null;
  tileEl?.remove();
  tileEl = null;
  bodyEl = listPane = listScroll = searchEl = tagStrip = rowsEl = detailPane = capView = playView = null;
  timerEl = liveWave = meter = capStatus = recordBtn = pauseBtn = discardBtn = deviceSelect = null;
  playBar = titleEl = metaEl = tagRow = waveBox = wave = waveProgress = playhead = trimShade = trimBar = trimLabel = null;
  playBtn = timeEl = speedBtn = transcriptHead = transcriptProgress = transcriptBody = transcribeBtn = trimBtn = exportBtn = null;
  audioEl = null;
  current = null;
  trim = null;
  view = 'capture';
  publishLive();
}

export function getRecorderTileElement() {
  return tileEl;
}

/* ── AI wiring ──────────────────────────────────────────────── */

function waitForTile(fn, tries = 40) {
  if (tileEl) { fn(); return; }
  if (tries <= 0) return;
  window.setTimeout(() => waitForTile(fn, tries - 1), 150);
}

async function onAgentActions(e) {
  const actions = (e.detail || []).filter((a) => /^recorder_/.test(a?.action || '') && a?.result !== 'error');
  if (!actions.length) return;
  const last = actions[actions.length - 1];
  const data = last.data || {};
  // Reading the library does not need the window.
  if (['recorder_list', 'recorder_search', 'recorder_settings'].includes(last.action) && !tileEl) return;
  window.dispatchEvent(new CustomEvent('plugin:focus', { detail: { name: RECORDER_PLUGIN } }));
  waitForTile(async () => {
    if (last.action === 'recorder_record' && data.pending) {
      // The assistant only prepares: the user presses record.
      if (!rec) openCapture({ title: data.title || '' });
      return;
    }
    await loadList();
    if (last.action === 'recorder_delete' && current?.id === data.id) {
      current = null;
      openCapture();
      return;
    }
    if (data.id && ['recorder_get', 'recorder_transcribe', 'recorder_rename', 'recorder_trim', 'recorder_export'].includes(last.action)) {
      if (!rec || view !== 'capture') await openRecording(data.id);
    }
  });
}

let wired = false;
export function wireRecorderEvents() {
  if (wired) return;
  wired = true;
  window.addEventListener('agent:actions', (e) => void onAgentActions(e));
  window.addEventListener('recorder:command', onCommand);
  window.addEventListener('plugin:focus', (e) => {
    const d = e.detail;
    if (d?.name !== RECORDER_PLUGIN || !tileEl) return;
    const memo = typeof d.memo === 'string' ? d.memo : null;
    if (!memo && d.record !== true) return;
    if (window.__pendingPluginFocus?.name === RECORDER_PLUGIN) window.__pendingPluginFocus = null;
    if (d.record === true) recordFromOutside();
    else void showMemo(memo);
  });
}

/** Entries core splices into this window's right-click menu. */
export function recorderContextMenu() {
  const live = rec && (rec.state === 'recording' || rec.state === 'paused');
  return [
    {
      type: 'item',
      label: live ? t('plugin.recorder.action.stop', null, 'Stop and save') : t('plugin.recorder.action.new', null, 'New recording'),
      icon: live ? 'ui/stop' : 'ui/mic',
      onClick: () => (live ? void stopRecording() : openCapture()),
    },
    { type: 'item', label: t('plugin.recorder.action.import', null, 'Import audio'), icon: 'ui/upload', onClick: () => void importFiles() },
    { type: 'item', label: t('plugin.recorder.action.refresh', null, 'Refresh'), icon: 'ui/refresh', onClick: () => void loadList() },
  ];
}

export default {
  name: RECORDER_PLUGIN,
  icon: 'ui/mic',
  mount: mountRecorderTile,
  unmount: unmountRecorderTile,
  getElement: getRecorderTileElement,
  wireEvents: wireRecorderEvents,
  contextMenu: recorderContextMenu,
};
