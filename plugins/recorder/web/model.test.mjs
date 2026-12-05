/**
 * Recorder window logic: time and size labels, speeds, MediaRecorder type
 * choice, peaks, PCM and WAV encoding, trim ranges, transcript helpers and
 * the chunk uploader (order, retries, failure keeps the audio).
 *
 * Run: node plugins/recorder/web/model.test.mjs
 */
import {
  ChunkUploader, PEAK_RATE, clampTrim, computePeaks, encodeWav, formatClock, formatDuration, formatSize,
  mixDown, newPeaks, nextSpeed, pickMimeType, pushFrame, segmentAt, sliceSamples, slicePeaks, speedLabel,
  splitMatch, toPcm16, transcriptText,
} from './model.js';

let failures = 0;
function check(name, cond, detail = '') {
  if (cond) console.log(`  ok  ${name}`);
  else {
    failures += 1;
    console.log(`  FAIL  ${name}${detail ? ` (${detail})` : ''}`);
  }
}
const eq = (name, got, want) => check(name, JSON.stringify(got) === JSON.stringify(want), `got ${JSON.stringify(got)}, want ${JSON.stringify(want)}`);

/* Labels */
eq('duration m:ss', formatDuration(65.9), '1:05');
eq('duration with hours', formatDuration(3725), '1:02:05');
eq('duration of garbage is zero', formatDuration('x'), '0:00');
eq('clock shows tenths', formatClock(5.37), '0:05.3');
eq('size in bytes', formatSize(512), '512 B');
eq('size in KB', formatSize(2048), '2 KB');
eq('size in MB', formatSize(3.5 * 1024 * 1024), '3.5 MB');
eq('speed cycles', [nextSpeed(1), nextSpeed(2), nextSpeed(7)], [1.25, 0.75, 0.75]);
eq('speed label', speedLabel(1.5), '1.5×');

/* MediaRecorder type */
eq('opus in webm first', pickMimeType(() => true), 'audio/webm;codecs=opus');
eq('falls back to ogg', pickMimeType((m) => m.startsWith('audio/ogg')), 'audio/ogg;codecs=opus');
eq('nothing supported', pickMimeType(() => false), '');
eq('a throwing check is skipped', pickMimeType((m) => { if (m.includes('webm')) throw new Error('x'); return true; }), 'audio/ogg;codecs=opus');

/* Peaks */
{
  const p = newPeaks();
  const peak = pushFrame(p, new Float32Array([0.1, -0.5, 0.25]));
  eq('a frame gives one bucket', [p.min, p.max], [[-63], [32]]);
  eq('the frame peak is the largest magnitude', peak, 0.5);
  const sr = 1000;
  const data = new Float32Array(sr * 2).map((_, i) => (i < sr ? 0.5 : -1));
  const all = computePeaks(data, sr);
  eq('two seconds at the peak rate', all.max.length, 2 * PEAK_RATE);
  eq('loud second clips to -127', all.min[all.min.length - 1], -127);
  eq('slice keeps the range', slicePeaks(all, 0.5, 1).max.length, 10);
  eq('slice of nothing', slicePeaks(null, 0, 1), null);
}

/* PCM */
{
  const mono = mixDown({ numberOfChannels: 2, length: 2, getChannelData: (c) => new Float32Array(c ? [1, 0] : [0, 0]) });
  eq('stereo mixes to mono', Array.from(mono), [0.5, 0]);
  const pcm = toPcm16(new Float32Array([1, -1, 0, 2]));
  const v = new DataView(pcm.buffer);
  eq('16-bit little endian', [v.getInt16(0, true), v.getInt16(2, true), v.getInt16(4, true), v.getInt16(6, true)], [32767, -32768, 0, 32767]);
  eq('slice samples', Array.from(sliceSamples(new Float32Array([0, 1, 2, 3, 4]), 2, 0.5, 1.5)), [1, 2]);
  const wav = new DataView(encodeWav(new Float32Array(10), 16000));
  const tag = (o) => String.fromCharCode(...[0, 1, 2, 3].map((i) => wav.getUint8(o + i)));
  eq('wav header', [tag(0), tag(8), tag(36), wav.getUint32(24, true), wav.getUint32(40, true)], ['RIFF', 'WAVE', 'data', 16000, 20]);
  eq('wav length', wav.byteLength, 64);
}

/* Trim and transcript */
eq('trim stays in range', clampTrim(-3, 99, 10), { start: 0, end: 10 });
eq('trim keeps a minimum length', clampTrim(5, 5, 10), { start: 5, end: 5.2 });
eq('trim at the very end moves back', clampTrim(10, 10, 10), { start: 9.8, end: 10 });
{
  const segs = [{ start: 0, text: 'a' }, { start: 4, text: 'b' }, { start: 9, text: 'c' }];
  eq('segment before start', segmentAt(segs, -1), -1);
  eq('segment in the middle', segmentAt(segs, 5), 1);
  eq('segment at the end', segmentAt(segs, 100), 2);
  eq('transcript text with times', transcriptText(segs.slice(0, 2)), '[0:00] a\n[0:04] b');
  eq('transcript text without times', transcriptText(segs.slice(0, 2), { times: false }), 'a\nb');
}
eq('match split', splitMatch('Il preventivo e il Preventivo', 'preventivo'), [
  { text: 'Il ', match: false }, { text: 'preventivo', match: true }, { text: ' e il ', match: false }, { text: 'Preventivo', match: true },
]);
eq('no query no split', splitMatch('abc', ' '), [{ text: 'abc', match: false }]);

/* Uploader */
async function uploaderTests() {
  const sent = [];
  let failNext = 2;
  const up = new ChunkUploader({
    wait: async () => {},
    send: async (seq, blob) => {
      if (seq === 1 && failNext-- > 0) throw new Error('offline');
      sent.push([seq, blob]);
    },
  });
  up.push('a', 1);
  up.push('b', 2);
  up.push('c', 3);
  const ok = await up.drain();
  eq('chunks go in order after retries', sent, [[0, 'a'], [1, 'b'], [2, 'c']]);
  check('drain reports success', ok && up.pending === 0);

  const bad = new ChunkUploader({ wait: async () => {}, maxTries: 3, send: async (seq) => { if (seq === 1) throw new Error('down'); } });
  bad.push('x');
  bad.push('y');
  bad.push('z');
  const ok2 = await bad.drain();
  check('a chunk that never goes marks the uploader failed', !ok2 && bad.failed);
  eq('every chunk is kept for a whole upload', bad.blobs, ['x', 'y', 'z']);
  eq('only the first was acknowledged', bad.sent, 1);

  const fatal = new ChunkUploader({ wait: async () => {}, send: async () => { const e = new Error('closed'); e.fatal = true; throw e; } });
  fatal.push('x');
  await fatal.drain();
  check('a fatal error stops at once', fatal.failed && fatal.error?.message === 'closed');
}

await uploaderTests();

if (failures) {
  console.log(`\n${failures} failure(s)`);
  process.exit(1);
}
console.log('\nall recorder model checks passed');
