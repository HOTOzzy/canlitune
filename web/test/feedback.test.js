'use strict';
// Acoustic feedback tests for speaker mode: node web/test/feedback.test.js
// The engine is closed into a simulated loop: output -> device/room (delay + reflections + band limits) -> mic.
// The speaker path is engine output x monStep(), exactly as the web page and the native apps wire it.
// "+N dB" is the small-signal loop gain above the point where the loop starts to ring by itself.
const path = require('path');
const { AutoTuneEngine, Biquad } = require(path.join(__dirname, '..', 'dsp-core.js'));
const FS = 48000, B = 128;
const CHROM = new Array(12).fill(1), CMIN = [1, 0, 1, 1, 0, 1, 0, 1, 1, 0, 1, 0];
let pass = 0, fail = 0;
const check = (n, ok, i) => { console.log(`${ok ? 'PASS' : 'FAIL'}  ${n}  ${i || ''}`); ok ? pass++ : fail++; };
const dB = v => 20 * Math.log10(v + 1e-12);
const rms = (x, a, b) => { let s = 0; for (let i = a; i < b; i++) s += x[i] * x[i]; return Math.sqrt(s / (b - a)); };
function rng(seed) { let s = seed; return () => ((s = (s * 16807) % 2147483647) / 2147483647) * 2 - 1; }

// Sung vowels: formant envelopes from closed /u/ (almost a sine) to open /a/. jit = random pitch wander in cents.
const VOW = { a: [[700, 80, 1], [1220, 90, .6], [2600, 120, .25]], u: [[320, 60, 1], [800, 80, .15], [2300, 120, .03]], i: [[290, 60, 1], [2250, 100, .25], [3000, 120, .2]], o: [[480, 70, 1], [830, 80, .4], [2500, 120, .08]] };
function voice(o) {
  const n = Math.round(o.dur * FS), s = new Float32Array(n), F = VOW[o.v || 'a'], r = rng(o.seed || 5);
  const env = f => { let e = 0.01; for (const [c, b, g] of F) e += g / (1 + ((f - c) / b) ** 2); return e; };
  let ph = 0, w1 = 0, w2 = 0, pk = 0;
  for (let i = 0; i < n; i++) {
    w1 += (r() * 60 - w1) * 0.0004; w2 += (w1 - w2) * 0.0008;      // slow wander (a few Hz), like a real straight tone
    const c = (o.vib || 0) * Math.sin(2 * Math.PI * 5.5 * i / FS) + (o.jit || 0) * w2;
    const f = o.f * Math.pow(2, c / 1200); ph += 2 * Math.PI * f / FS;
    let v = 0; for (let k = 1; k * f < 6000; k++) v += env(k * f) / k * Math.sin(k * ph);
    s[i] = v * Math.min(1, i / 1200, (n - i) / 2400); pk = Math.max(pk, Math.abs(v));
  }
  for (let i = 0; i < n; i++) s[i] *= (o.amp || 0.3) / pk;
  return s;
}
function wanderSd(o) { // actual pitch wander (cents) that jit produces, for the log line
  const r = rng(o.seed || 5); let w1 = 0, w2 = 0, s = 0, s2 = 0, n = 0;
  for (let i = 0; i < o.dur * FS; i++) { w1 += (r() * 60 - w1) * 0.0004; w2 += (w1 - w2) * 0.0008; const c = o.jit * w2; s += c; s2 += c * c; n++; }
  return Math.sqrt(s2 / n - (s / n) ** 2);
}

// speaker -> air -> mic: direct path + reflections, small-speaker band limits, normalised to a peak gain of 1
class Room {
  constructor(delayMs, seed) {
    const r = rng(seed); this.t = [[delayMs * FS / 1000, 1]];
    for (let k = 0; k < 6; k++) this.t.push([Math.round((delayMs + 2 + 9 * k * (1 + 0.3 * r())) * FS / 1000), 0.6 * Math.pow(0.72, k) * (r() > 0 ? 1 : -1)]);
    this.t = this.t.map(([d, g]) => [Math.round(d), g]);
    this.buf = new Float64Array(1 << 14); this.n = 0;
    this.hp = new Biquad(); this.lp = new Biquad(); this.hp.hp(350, FS, 0.8); this.lp.lp(6500, FS, 0.7);
    let m = 0; for (let f = 100; f < 9000; f += 1) m = Math.max(m, this.mag(f)); this.g = 1 / m;
  }
  mag(f) {
    const w = 2 * Math.PI * f / FS; let re = 0, im = 0; for (const [d, g] of this.t) { re += g * Math.cos(w * d); im -= g * Math.sin(w * d); }
    const bq = b => { const c = Math.cos(w), s = Math.sin(w), c2 = Math.cos(2 * w), s2 = Math.sin(2 * w); return Math.hypot(b.b0 + b.b1 * c + b.b2 * c2, b.b1 * s + b.b2 * s2) / Math.hypot(1 + b.a1 * c + b.a2 * c2, b.a1 * s + b.a2 * s2); };
    return Math.hypot(re, im) * bq(this.hp) * bq(this.lp);
  }
  push(x) { this.buf[this.n++ & 16383] = this.lp.run(this.hp.run(x)); }
  read(ahead) { let y = 0; for (const [d, g] of this.t) { const k = this.n + ahead - d; if (k >= 0) y += g * this.buf[k & 16383]; } return y * this.g; }
}
// voice for `voiceSec`, then silence. Returns output, mic signal and what the engine reported.
function closedLoop({ gainDb, delayMs = 45, seed = 3, params = {}, sig, tail = 4 }) {
  const p = Object.assign({ mask: CMIN, retuneMs: 0, gateDb: -40, howlGuard: true, speaker: 1 }, params);
  const e = new AutoTuneEngine(FS); e.setParams(p);
  // small-signal gain of the engine itself is compressor make-up x output level
  const G = Math.pow(10, (gainDb - (p.compMakeup === undefined ? 3 : p.compMakeup) - (p.outDb || 0)) / 20);
  const room = new Room(delayMs, seed), N = Math.floor((sig.length + tail * FS) / B) * B, r = rng(11);
  const out = new Float32Array(N), mic = new Float32Array(N), L = new Float32Array(B), R = new Float32Array(B), m = new Float32Array(B);
  let howlAt = -1, howlEnd = -1;
  for (let i = 0; i < N; i += B) {
    for (let k = 0; k < B; k++) m[k] = (i + k < sig.length ? sig[i + k] : 0) + 0.0002 * r() + G * room.read(k);
    mic.set(m, i); e.process(m, L, R, B); out.set(L, i);
    for (let k = 0; k < B; k++) room.push(L[k] * (e.monStep ? e.monStep() : 1));
    if (e.howl) { if (howlAt < 0) howlAt = i / FS; howlEnd = i / FS; }
  }
  return { out, mic, e, howlAt, howlEnd, voiceEnd: sig.length };
}
// seconds after the singer stops until the speaker stays below -50 dBFS
function decayTime(r) { let last = r.voiceEnd; for (let i = r.voiceEnd; i + 480 <= r.out.length; i += 480) if (dB(rms(r.out, i, i + 480)) > -50) last = i + 480; return (last - r.voiceEnd) / FS; }

if (require.main === module) {
const phrase = voice({ dur: 1.6, f: 220, vib: 25, v: 'a', amp: 0.25 });

console.log('== A. Closed loop: the howl must die after the singer stops ==');
const STY = { 'hard tune': {}, 'soft tune': { retuneMs: 60, humanize: 30 }, chromatic: { mask: CHROM }, PSOLA: { mode: 1, retuneMs: 15 }, 'full FX': { revMix: 0.3, dlyMix: 0.15, compMakeup: 6 } };
for (const gainDb of [3, 6, 9, 12]) {
  const t = []; for (const k in STY) for (let seed = 1; seed <= 4; seed++) for (const delayMs of [25, 60]) t.push(decayTime(closedLoop({ gainDb, seed, delayMs, sig: phrase, params: STY[k] })));
  t.sort((a, b) => a - b); const med = t[t.length >> 1], slow = t.filter(x => x > 2).length;
  check(`loop +${gainDb} dB over the ringing point: 5 styles x 4 rooms x 2 delays`, t[t.length - 1] < 4 && med < 1 && slow <= 5, `silent after median ${med.toFixed(2)} s, worst ${t[t.length - 1].toFixed(2)} s, ${slow}/${t.length} took > 2 s`);
}

const eng = o => { const e = new AutoTuneEngine(FS); e.setParams(Object.assign({ mask: CHROM, compRatio: 1, howlGuard: false, gateDb: -60, speaker: 1 }, o)); return e; };
function runE(e, sig, cb) { const N = Math.floor(sig.length / B) * B, out = new Float32Array(N), L = new Float32Array(B), R = new Float32Array(B); for (let i = 0; i < N; i += B) { e.process(sig.subarray(i, i + B), L, R, B); out.set(L, i); if (cb) cb(e, i + B); } return out; }
function tone(f, dur, amp, harm) { const s = new Float32Array(Math.round(dur * FS)); for (let i = 0; i < s.length; i++) { let v = 0; for (let k = 1; k <= (harm || 1); k++) v += Math.sin(2 * Math.PI * f * k * i / FS + k) / k; s[i] = amp * v; } return s; }

console.log('== B. Dynamic notches ==');
{
  let worst = 0; const res = [];   // notch filter itself: depth at fc, transparent an octave away
  for (const f of [220, 1000, 4000]) { const q = new Biquad(), g = x => { q.z1 = q.z2 = 0; const s = tone(x, 0.5, 0.5); for (let i = 0; i < s.length; i++) s[i] = q.run(s[i]); return dB(rms(s, 14400, 24000) / (0.5 / Math.SQRT2)); }; q.notch(f, FS, 14); const a = g(f), b = g(2 * f); worst = Math.max(worst, a + 40 > 0 ? 1 : 0, Math.abs(b) > 0.1 ? 1 : 0); res.push(`${f} Hz: ${a.toFixed(0)} dB, octave above ${b.toFixed(2)} dB`); }
  check('Biquad.notch', worst === 0, res.join('; '));
  let locks = 0, slow = 0, off = 0; const N = 18;   // tuner bypassed: the loop rings on one steady frequency
  for (const gainDb of [2, 3, 4]) for (let seed = 1; seed <= 6; seed++) {
    const r = closedLoop({ gainDb, seed, sig: phrase, params: { bypass: true }, tail: 3 }); if (r.e.fb && r.e.fb.serial > 0) locks++; slow = Math.max(slow, decayTime(r));
  }
  check('steady ringing gets a notch', locks >= N * 0.8 && slow < 1.5, `${locks}/${N} loops notched, silent after ${slow.toFixed(2)} s at most`);
  // reaction time: a tone that vanishes when the speaker is cut (perfect feedback), at several frequencies and sample rates
  const rt = []; let acc = 0;
  for (const fs of [16000, 44100, 48000, 96000]) for (const f of [233.08, 622.25, 1318.5, 2489, 4186]) {
    const e = new AutoTuneEngine(fs); e.setParams({ speaker: 1, bypass: true, gateDb: -60, compRatio: 1 }); const L = new Float32Array(B), R = new Float32Array(B), m = new Float32Array(B); let g = 1, tCut = -1, tLock = -1;
    const D = 0.03 * fs, line = new Float32Array(1 << 14); let n = 0;
    for (; n < fs && tLock < 0; n += B) { for (let k = 0; k < B; k++) { m[k] = 0.1 * Math.sin(2 * Math.PI * f * (n + k) / fs) * (n + k < D ? 1 : line[(n + k - Math.round(D)) & 16383]); } e.process(m, L, R, B); for (let k = 0; k < B; k++) line[(n + k) & 16383] = e.monStep(); if (tCut < 0 && e.duckT > 0) tCut = n / fs; if (e.fb.count) tLock = n / fs; }
    rt.push([tCut, tLock]); acc = Math.max(acc, tLock < 0 ? 9 : Math.abs(e.fb.f[0] / f - 1));
  }
  const c = rt.map(x => x[0]), l = rt.map(x => x[1]);
  check('speaker cut within 0.17 s, notch in place within 0.3 s (16-96 kHz)', Math.min(...c, ...l) > 0 && Math.max(...c) < 0.17 && Math.max(...l) < 0.3 && acc < 0.005, `cut ${(Math.min(...c) * 1000).toFixed(0)}-${(Math.max(...c) * 1000).toFixed(0)} ms, notch ${(Math.min(...l) * 1000).toFixed(0)}-${(Math.max(...l) * 1000).toFixed(0)} ms, frequency error <= ${(acc * 100).toFixed(2)} %`);
}

console.log('== C. Singing is not mistaken for feedback ==');
{
  let locks = 0, cuts = 0, cutS = 0, total = 0, takes = 0, trims = 0, dry = true, sd = 0;
  for (const v of ['a', 'o', 'i', 'u']) for (const f of [110, 165, 247, 370, 494]) for (const vib of [25, 10, 0]) {
    const s = voice({ dur: 4, f, v, vib, jit: 14, amp: 0.25, seed: 7 + takes * 13 }), p = { mask: CMIN, retuneMs: 0, gateDb: -40, howlGuard: true, speaker: 1 };
    const e = new AutoTuneEngine(FS), q = new AutoTuneEngine(FS); e.setParams(p); q.setParams(p); if (q.fb) q.fb.scan = () => {}; // q: same engine with the detector disconnected
    let was = false; const a = runE(e, s, x => { const d = x.duckT > 0; if (d && !was) cuts++; was = d; if (d) cutS += B / FS; }), b = runE(q, s); takes++; total += 4; locks += e.fb ? e.fb.serial : 0; if (e.fb && e.fb.trimDb < 0) trims++;
    for (let i = 0; i < a.length; i++) if (a[i] !== b[i]) { dry = false; break; }
  }
  sd = wanderSd({ dur: 4, jit: 14, seed: 7 });
  check('sung notes are never notched or turned down', locks === 0 && trims === 0, `${takes} held notes of 4 s (vibrato and straight tone, pitch wander sd ${sd.toFixed(1)} c), ${locks} notches`);
  check('recording is untouched by the speaker checks', dry);
  check('speaker checks stay short', cuts <= takes * 1.6 && cutS / total < 0.14, `${cuts} checks in ${total} s of unbroken held notes, ${(100 * cutS / total).toFixed(1)} % of the time`);
  // the same singer keeps going: evidence needed rises, so the checks die out
  const e = new AutoTuneEngine(FS); e.setParams({ mask: CMIN, retuneMs: 0, gateDb: -40, speaker: 1 }); const t = []; let was = false;
  const one = voice({ dur: 0.9, f: 494, v: 'u', vib: 15, jit: 14, amp: 0.25 }), s = new Float32Array(FS * 30); for (let i = 0; i < 25; i++) s.set(one, Math.round(i * 1.2 * FS));
  let nt = 0; runE(e, s, (x, i) => { const d = x.duckT > 0; if (d && !was) t.push(i / FS); was = d; if (x.fb.count) nt += B / FS; });
  check('repeated pure /u/ notes (one ends during a check): few checks, a wrong notch is taken back', t.length <= 3 && nt < 1.5, `checks at ${t.map(x => x.toFixed(1)).join(', ')} s, notch active ${nt.toFixed(2)} s in 30 s`);
}

console.log('== D. Notch life cycle ==');
{
  const e = eng({ bypass: true }), s = new Float32Array(FS * 6), r = rng(3); for (let i = 0; i < s.length; i++) s[i] = 0.02 * Math.sin(2 * Math.PI * 900 * i / FS) + 0.001 * r();
  if (e.fb) e.fb._lock(880, 1e9); let off = 0; const out = runE(e, s, (x, i) => { if (x.fb && x.fb.count) off = i / FS; });
  let mx = 0; for (let i = FS; i < out.length; i++) mx = Math.max(mx, Math.abs(out[i] - 2 * out[i - 1] + (out[i - 2] || 0)));
  const lv = t => dB(rms(out, t * FS, (t + 0.2) * FS) / (0.02 / Math.SQRT2));
  check('held ~3 s, then faded out without a click', off > 2.8 && off < 3.3 && lv(1) < -3 && lv(5) > -0.3 && mx < 0.02 * (2 * Math.PI * 900 / FS) ** 2 * 1.3 + 0.0045, `released at ${off.toFixed(2)} s, neighbour tone ${lv(1).toFixed(1)} -> ${lv(5).toFixed(1)} dB`);
  const e2 = eng({ bypass: true }), h = []; for (let i = 0; i < 3; i++) { e2.fb._lock(880 + i, 1e9); let n = 0; runE(e2, new Float32Array(FS * 14), (x, k) => { if (x.fb.count) n = k / FS; }); h.push(n); }
  check('same frequency again: held twice as long', h[1] > 1.8 * h[0] && h[2] > 1.8 * h[1], h.map(x => x.toFixed(1) + ' s').join(' -> '));
  const e3 = eng({}); for (const f of [500, 900, 1500, 2500, 3500]) e3.fb._lock(f, 1e9); const fs = Array.from(e3.fb.f).sort((a, b) => a - b); check('fifth frequency replaces the oldest notch', fs.join() === '900,1500,2500,3500', fs.join());
  const e0 = eng({ bypass: true, speaker: 0 }), o0 = runE(e0, tone(440, 1, 0.1)); check('speaker off: a steady tone passes untouched', e0.fb.serial === 0 && e0.duckT === 0 && Math.abs(dB(rms(o0, FS * 0.5, FS * 0.9) / 0.0707)) < 0.3);
  const e1 = eng({ bypass: true }); e1.fb._lock(440, 1e9); runE(e1, tone(440, 0.05, 0.1)); const was = e1.fb.count; e1.setParams({ speaker: 0 }); const o1 = runE(e1, tone(440, 0.5, 0.1)); check('headphones plugged in: notches and cuts dropped at once', was === 1 && e1.fb.count === 0 && e1.duckT === 0 && dB(rms(o1, FS * 0.1, FS * 0.4) / 0.0707) > -0.5);
}

console.log('== E. Fast guard, short gate, safe gain limits (speaker mode only) ==');
{
  const firstDuck = (sp, sig, p) => { const e = new AutoTuneEngine(FS); e.setParams(Object.assign({ mask: CHROM, gateDb: -60, howlGuard: true, speaker: sp }, p)); let t = -1; runE(e, sig, (x, i) => { if (t < 0 && x.duckT > 0) t = i / FS; }); return t; };
  const rich = tone(311.13, 3, 0.12, 8), a1 = firstDuck(1, rich), a0 = firstDuck(0, rich);
  check('harmonic-rich dead-steady tone ducked after ~0.35 s', a1 > 0.3 && a1 < 0.5 && a0 < 0, `speaker ${a1.toFixed(2)} s, headphones: ${a0 < 0 ? 'never' : a0.toFixed(2) + ' s'}`);
  const loud = voice({ dur: 3, f: 200, vib: 30, amp: 0.9 }), LD = { outDb: 12, compRatio: 1 }, b1 = firstDuck(1, loud, LD), b0 = firstDuck(0, loud, LD);
  check('overload guard reacts in ~0.15 s (headphones keep 0.6 s)', b1 > 0.12 && b1 < 0.3 && b0 > 0.55 && b0 < 0.8, `speaker ${b1.toFixed(2)} s, headphones ${b0.toFixed(2)} s`);
  const v = voice({ dur: 0.8, f: 220, vib: 20, amp: 0.25 }), s = new Float32Array(FS * 2); s.set(v);
  const shut = sp => { const e = new AutoTuneEngine(FS); e.setParams({ mask: CHROM, gateDb: -40, speaker: sp }); let t = 0; runE(e, s, (x, i) => { if (x.gOpen) t = i / FS; }); return (t - 0.8) * 1000; };
  const g1 = shut(1), g0 = shut(0); check('gate closes sooner after the phrase', g1 < g0 - 100, `speaker ${g1.toFixed(0)} ms, headphones ${g0.toFixed(0)} ms`);
  const e = eng({ compMakeup: 12, revMix: 0.8, dlyFb: 0.85 }), c1 = [e.cMake, e.revMixE, e.dlyFbE]; e.setParams({ speaker: 0 }); const c0 = [e.cMake, e.revMixE, e.dlyFbE];
  check('make-up / reverb / delay feedback clamped, and restored without speaker mode', c1[0] <= Math.pow(10, 4 / 20) + 1e-9 && c1[1] <= 0.15 && c1[2] <= 0.3 && Math.abs(c0[0] - Math.pow(10, 12 / 20)) < 1e-9 && c0[1] === 0.8 && c0[2] === 0.85, `speaker ${c1.map(x => (+x).toFixed(2))}, off ${c0.map(x => (+x).toFixed(2))}`);
}

console.log('== F. Monitor mute: silent speaker, full recording ==');
{
  const e = eng({ speaker: 0, monMute: 1 }), ref = eng({ speaker: 0 }), s = voice({ dur: 1, f: 220, vib: 20 }), a = runE(e, s), b = runE(ref, s);
  let same = true; for (let i = 0; i < a.length; i++) if (a[i] !== b[i]) same = false;
  check('recorded (engine) signal is bit-identical with the monitor muted', same && rms(a, 9600, 40000) > 0.01);
  const g = (e, n) => { let v = 1; for (let i = 0; i < n; i++) v = e.monStep(); return v; };
  const m = g(e, 4800), m1 = g(ref, 4800); e.setParams({ monMute: 0 }); let step = 0, pv = m; for (let i = 0; i < 4800; i++) { const v = e.monStep(); step = Math.max(step, Math.abs(v - pv)); pv = v; }
  check('monitor gain: muted 0, open exactly 1, ramp without a click', m === 0 && m1 === 1 && pv === 1 && step < 0.01, `largest gain step ${step.toFixed(4)}`);
  e.setParams({ monMute: 1 }); e.measureStart(); check('latency measurement still reaches the speaker while muted', g(e, 4800) === 1);
  const q = closedLoop({ gainDb: 20, sig: phrase, params: { monMute: 1 } }), h = new AutoTuneEngine(FS); h.setParams({ mask: CMIN, retuneMs: 0, gateDb: -40, speaker: 0 });
  const hp = runE(h, q.mic); let eq = true; for (let i = 0; i < hp.length; i++) if (hp[i] !== q.out[i]) eq = false;
  check('muted monitor in a +20 dB loop: no howl, and the take equals a headphone take bit for bit', q.howlAt < 0 && decayTime(q) < 0.6 && eq, `take ends clean after ${decayTime(q).toFixed(2)} s`);
}
}
module.exports = { voice, closedLoop, decayTime, wanderSd, Room, check, rms, dB, FS, B, CHROM, CMIN };
if (require.main === module) { console.log(`\n${pass} passed, ${fail} failed`); process.exit(fail ? 1 : 0); }
