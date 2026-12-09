'use strict';
// Offline auto-tune: key from a sung (synthetic) take, then pitch error before/after tuning.
const path = require('path');
const { AutoTuneEngine, DEFAULT_PARAMS } = require(path.join(__dirname, '..', 'dsp-core.js'));
const Retune = require(path.join(__dirname, '..', 'retune.js'));
let fails = 0; const check = (n, ok, i = '') => { console.log(`${ok ? 'PASS' : 'FAIL'}  ${n}  ${i}`); if (!ok) fails++; };
const FS = 44100;
// a voice-like source: band-limited pulse train with vocal-ish spectral tilt, 5.5 Hz vibrato, notes sung off-pitch
function sing(notes, offCents, dur = 0.42, gap = 0.06) {
  const n = Math.round(notes.length * (dur + gap) * FS) + FS / 2, x = new Float32Array(n); let ph = 0, seed = 7;
  notes.forEach((m, j) => {
    const s0 = Math.round(j * (dur + gap) * FS), len = Math.round(dur * FS), off = offCents[j % offCents.length] / 100;
    for (let i = 0; i < len; i++) {
      const t = i / FS, f = 440 * Math.pow(2, (m - 69 + off + 0.2 * Math.sin(2 * Math.PI * 5.5 * t) * Math.min(1, t * 4)) / 12);
      ph += 2 * Math.PI * f / FS;
      let v = 0; for (let h = 1; h * f < 5000; h++) v += Math.sin(h * ph) / Math.pow(h, 1.1) * (h * f > 2400 && h * f < 3300 ? 1.8 : 1);
      seed = (seed * 16807) % 2147483647;
      const env = Math.min(1, i / (0.02 * FS), (len - i) / (0.03 * FS));
      x[s0 + i] = 0.12 * env * (v + 0.02 * (seed / 2147483647 - 0.5));
    }
  });
  return x;
}
// measured pitch error against the nearest note of the scale, over confidently voiced hops
function errCents(x, mask) {
  const e = new AutoTuneEngine(FS); e.setParams({ bypass: true, mask: new Array(12).fill(1), howlGuard: false, gateDb: -60, compRatio: 1, revMix: 0 });
  const B = e.hop, L = new Float32Array(B), R = new Float32Array(B), d = [];
  for (let s = 0; s + B <= x.length; s += B) {
    e.process(x.subarray(s, s + B), L, R, B);
    if (e.voiced && e.conf > 0.8) { const m = e.inMidi; let best = 99; for (let k = Math.floor(m) - 2; k <= Math.ceil(m) + 2; k++) if (mask[((k % 12) + 12) % 12]) best = Math.min(best, Math.abs(m - k)); d.push(best * 100); }
  }
  d.sort((a, b) => a - b); return { med: d[d.length >> 1], p90: d[Math.floor(d.length * 0.9)], n: d.length };
}
(async () => {
  const melody = [57, 60, 62, 64, 62, 60, 59, 57, 64, 67, 65, 64, 62, 60, 57, 55, 57, 60, 64, 62, 60, 59, 57, 57];  // A minor
  const off = [34, -28, 22, -38, 15, 40, -20, 30];
  const x = sing(melody, off), mAm = Retune.maskFor(9, 'minor');
  const base = Object.assign({}, DEFAULT_PARAMS, { revMix: 0, dlyMix: 0, minF0: 60, maxF0: 1000 });
  const before = errCents(x, mAm);
  const t0 = Date.now();
  const k = await Retune.analyzeKey(Retune.prepare([x]).x, FS, AutoTuneEngine, base);
  check('key from the sung notes: A minor or its relative C major (same notes)', (k.key === 9 && k.scale === 'minor') || (k.key === 0 && k.scale === 'major'), `got ${k.key} ${k.scale}, conf ${k.conf.toFixed(2)}, ${k.voicedSec.toFixed(1)} s voiced`);
  { // a short take (12 notes, ~6 s) with a wide vibrato and the F of A minor: no G-major mix-up
    const y = sing([57, 60, 62, 64, 62, 60, 59, 57, 64, 67, 65, 64], off), kk = await Retune.analyzeKey(Retune.prepare([y]).x, FS, AutoTuneEngine, base);
    check('short take: A minor or C major', (kk.key === 9 && kk.scale === 'minor') || (kk.key === 0 && kk.scale === 'major'), `got ${kk.key} ${kk.scale}, conf ${kk.conf.toFixed(2)}`);
    const z = sing([62, 66, 69, 71, 69, 67, 66, 64, 62, 61, 62, 66, 69, 74, 73, 71], [-30, 25, -15, 35]), kz = await Retune.analyzeKey(Retune.prepare([z]).x, FS, AutoTuneEngine, base);
    check('D major melody: D major or B minor', (kz.key === 2 && kz.scale === 'major') || (kz.key === 11 && kz.scale === 'minor'), `got ${kz.key} ${kz.scale}, conf ${kz.conf.toFixed(2)}`); }
  for (const style of ['hard', 'modern', 'natural']) {
    const t1 = Date.now(), r = await Retune.run([x], FS, AutoTuneEngine, { style, key: null, base });
    const ms = Date.now() - t1, after = errCents(r.L, mAm), dur = x.length / FS;
    const lim = { hard: 12, modern: 12, natural: 20 }[style], gain = style === 'natural' ? 0.6 : 0.5;  // natural keeps some drift on purpose
    check(`${style}: median pitch error ${before.med.toFixed(0)} → ${after.med.toFixed(0)} cents (< ${lim})`, after.med < lim && after.med < before.med * gain, `p90 ${before.p90.toFixed(0)} → ${after.p90.toFixed(0)}, ${(dur / (ms / 1000)).toFixed(0)}× realtime, shift ${r.shiftMs.toFixed(1)} ms`);
    check(`${style}: length kept, latency removed`, r.L.length >= x.length - FS * 0.6 && r.L.length <= x.length + FS * 3 && r.shiftMs < 60, `${r.L.length} vs ${x.length}`);
  }
  // timing: the tuned take must line up with the original (onset of the 5th note)
  { const r = await Retune.run([x], FS, AutoTuneEngine, { style: 'hard', key: 9, scale: 'minor', mask: mAm, base });
    const on = y => { const s0 = Math.round(4 * 0.48 * FS) - 2000; let pk = 0; for (let i = s0; i < s0 + 6000; i++) pk = Math.max(pk, Math.abs(y[i])); for (let i = s0; i < s0 + 6000; i++) if (Math.abs(y[i]) > pk * 0.3) return i; return -1; };
    const d = (on(r.L) - on(Retune.prepare([x]).x)) / FS * 1000;
    check('manual key; tuned take stays in time with the original', Math.abs(d) < 8, `onset offset ${d.toFixed(1)} ms`); }
  let err = ''; try { await Retune.run([new Float32Array(FS * 3)], FS, AutoTuneEngine, { style: 'hard', key: null, base }); } catch (e) { err = e.message; }
  check('silence is reported, not "tuned"', err === 'silent');
  const w = Retune.wav16(new Float32Array([0, 1, -1]), new Float32Array([0.5, 2, -0.5]), 48000);
  check('WAV writer: header + clipping', w.length === 56 && String.fromCharCode(...w.slice(0, 4)) === 'RIFF' && new DataView(w.buffer).getInt16(48, true) === 32767 && new DataView(w.buffer).getInt16(50, true) === 32767);
  console.log(`total ${(Date.now() - t0) / 1000}s`);
  process.exit(fails ? 1 : 0);
})();
