'use strict';
// Offline auto-tune for a finished take (recorded without tuning, or any vocal file).
// 1) key: the live engine runs in bypass over the take and every stable sung note is counted
//    into a pitch-class histogram, which is matched to the Krumhansl-Kessler key profiles;
// 2) tune: the same engine as the live path runs over the whole file with the chosen style.
// Both passes yield to the UI every ~0.4 s of audio, so the page stays responsive.
(function (root) {
  const MAJ = [6.35, 2.23, 3.48, 2.33, 4.38, 4.09, 2.52, 5.19, 2.39, 3.66, 2.29, 2.88];
  const MIN = [6.33, 2.68, 3.52, 5.38, 2.60, 3.53, 2.54, 4.75, 3.98, 2.69, 3.34, 3.17];
  const SCALE_PC = { major: [0, 2, 4, 5, 7, 9, 11], minor: [0, 2, 3, 5, 7, 8, 10] };
  // correction styles: only the correction keys change; tone/effects come from the current settings.
  // Offline there is no latency budget, so the formant-preserving PSOLA voice (mode 1) is used where it sounds better.
  const STYLES = {
    natural: { label: 'Doğal', o: { retuneMs: 50, humanize: 40, flex: 25, vibrato: 0, mode: 1 } },
    modern: { label: 'Modern pop', o: { retuneMs: 15, humanize: 15, flex: 0, vibrato: -30, mode: 1 } },
    hard: { label: 'Sert efekt', o: { retuneMs: 0, humanize: 0, flex: 0, vibrato: -100, mode: 0 } },
    preset: { label: 'Aktif preset', o: {} },
  };

  function corr(a, b, rot) {
    let ma = 0, mb = 0; for (let i = 0; i < 12; i++) { ma += a[i]; mb += b[i]; } ma /= 12; mb /= 12;
    let sab = 0, saa = 0, sbb = 0;
    for (let i = 0; i < 12; i++) { const x = a[(i + rot) % 12] - ma, y = b[i] - mb; sab += x * y; saa += x * x; sbb += y * y; }
    return sab / Math.sqrt(saa * sbb + 1e-20);
  }
  // pitch-class histogram -> { key, scale, conf }
  // For tuning what matters is the set of notes: pick the diatonic scale that holds the most sung time
  // (a short melody can fit several profiles equally well), then name its tonic with the key profiles.
  function keyFromHist(h) {
    let tot = 0; for (let i = 0; i < 12; i++) tot += h[i];
    if (!(tot > 0)) return { key: 0, scale: 'major', conf: 0 };
    const cov = []; for (let k = 0; k < 12; k++) { let c = 0; for (const d of SCALE_PC.major) c += h[(k + d) % 12]; cov.push(c / tot); }
    const top = Math.max(...cov);
    let best = -2, key = 0, scale = 'major', second = 0;
    for (let k = 0; k < 12; k++) {
      if (cov[k] < top - 0.015) { if (cov[k] > second) second = cov[k]; continue; }
      for (const [prof, name, t] of [[MAJ, 'major', k], [MIN, 'minor', (k + 9) % 12]]) { const r = corr(h, prof, t); if (r > best) { best = r; key = t; scale = name; } }
    }
    return { key, scale, conf: Math.max(0, Math.min(1, (top - second) * 5 + (top > 0.95 ? 0.3 : 0))), coverage: top };
  }
  function maskFor(key, scale) { const m = new Array(12).fill(0); for (const d of SCALE_PC[scale]) m[(key + d) % 12] = 1; return m; }

  // channels -> one mono track, levelled so the take sits where a live mic does (active RMS ~ -20 dBFS, peak <= 0.9)
  function prepare(chans) {
    const n = chans[0].length, x = new Float32Array(n);
    for (const c of chans) for (let i = 0; i < n; i++) x[i] += c[i] / chans.length;
    const W = 1024; let e = 0, cnt = 0, pk = 0;
    for (let s = 0; s + W <= n; s += W) {
      let q = 0; for (let i = s; i < s + W; i++) { const v = x[i]; q += v * v; if (v > pk) pk = v; else if (-v > pk) pk = -v; }
      q /= W; if (q > 1e-5) { e += q; cnt++; }   // frames above ~-50 dBFS
    }
    if (!cnt || pk < 1e-4) return { x, gain: 1, silent: true };
    const rms = Math.sqrt(e / cnt), g = Math.min(0.1 / rms, 0.9 / pk);
    for (let i = 0; i < n; i++) x[i] *= g;
    return { x, gain: g, silent: false };
  }

  const tick = () => new Promise(r => setTimeout(r, 0));

  // pass 1: which notes were sung -> key. Engine in bypass, chromatic, one sample per control hop.
  async function analyzeKey(x, sr, Engine, base, onProg) {
    const e = new Engine(sr);
    e.setParams(Object.assign({}, base, { bypass: true, mask: new Array(12).fill(1), howlGuard: false, speaker: 0, gateDb: -50, revMix: 0, dlyMix: 0, compRatio: 1 }));
    const B = e.hop, L = new Float32Array(B), R = new Float32Array(B), hist = new Float64Array(12);
    let voicedHops = 0, last = 0;
    for (let s = 0; s + B <= x.length; s += B) {
      e.process(x.subarray(s, s + B), L, R, B);
      if (e.voiced && e.f0 > 0 && e.conf > 0.5) {
        const m = e.inSmooth, d = Math.abs(m - Math.round(m));   // smoothed (~0.12 s): vibrato averages out
        hist[((Math.round(m) % 12) + 12) % 12] += Math.max(0, 1 - 2.5 * d);   // glides and slides count little
        voicedHops++;
      }
      if (s - last > sr * 0.4) { last = s; if (onProg) onProg(s / x.length); await tick(); }
    }
    const k = keyFromHist(hist);
    k.voicedSec = voicedHops * B / sr; k.hist = Array.from(hist);
    return k;
  }

  // pass 2: the live engine over the whole take. Returns stereo, aligned to the input (engine latency removed).
  async function tune(x, sr, Engine, params, onProg) {
    const pad = Math.round(sr * Math.min(3, 0.4 + (params.revMix > 0 ? params.revTime || 1 : 0) + (params.dlyMix > 0 ? 1 : 0)));
    const total = x.length + pad, B = 512, inp = new Float32Array(B), L = new Float32Array(total), R = new Float32Array(total);
    const e = new Engine(sr); e.setParams(params);
    let latSum = 0, latN = 0, last = 0;
    for (let s = 0; s < total; s += B) {
      const n = Math.min(B, total - s);
      inp.fill(0); if (s < x.length) inp.set(x.subarray(s, Math.min(x.length, s + n)));
      e.process(inp, L.subarray(s, s + n), R.subarray(s, s + n), n);
      if (e.voiced) { latSum += e.latency + e.LA; latN++; }
      if (s - last > sr * 0.4) { last = s; if (onProg) onProg(s / total); await tick(); }
    }
    const shift = Math.max(0, Math.round(latN ? latSum / latN : e.LA));
    let end = total; while (end > x.length + shift && Math.abs(L[end - 1]) < 1e-4 && Math.abs(R[end - 1]) < 1e-4) end--;
    end = Math.min(total, end + Math.round(sr * 0.05));
    return { L: L.slice(shift, end), R: R.slice(shift, end), shiftMs: shift * 1000 / sr };
  }

  // whole job: chans (Float32Array[]) -> { L, R, key, scale, conf, auto }
  // opt: { style, key, scale ('auto' key: null), base (engine params from the UI), voicedMin }
  async function run(chans, sr, Engine, opt, onProg) {
    const p = prepare(chans);
    if (p.silent) throw new Error('silent');
    const prog = (a, b) => f => onProg && onProg(a + (b - a) * f);
    let key = opt.key, scale = opt.scale, conf = 1, auto = false;
    if (key == null) {
      const k = await analyzeKey(p.x, sr, Engine, opt.base, prog(0, 0.3));
      if (k.voicedSec < (opt.voicedMin || 1.5)) throw new Error('novoice');
      key = k.key; scale = k.scale; conf = k.conf; auto = true;
    }
    const st = STYLES[opt.style] || STYLES.natural;
    const params = Object.assign({}, opt.base, st.o, {
      mask: auto || !opt.mask ? maskFor(key, scale === 'minor' ? 'minor' : 'major') : opt.mask,
      bypass: false, transpose: 0, howlGuard: false, speaker: 0, inGainDb: 0, gateDb: Math.min(opt.base.gateDb == null ? -55 : opt.base.gateDb, -50),
    });
    const out = await tune(p.x, sr, Engine, params, prog(auto ? 0.3 : 0, 1));
    return Object.assign(out, { key, scale, conf, auto, style: opt.style });
  }

  // 16-bit PCM stereo WAV (44-byte header), the format the Android m4a encoder expects
  function wav16(L, R, sr) {
    const n = L.length, buf = new ArrayBuffer(44 + n * 4), v = new DataView(buf);
    const w = (o, s) => { for (let i = 0; i < s.length; i++) v.setUint8(o + i, s.charCodeAt(i)); };
    w(0, 'RIFF'); v.setUint32(4, 36 + n * 4, true); w(8, 'WAVEfmt '); v.setUint32(16, 16, true); v.setUint16(20, 1, true); v.setUint16(22, 2, true);
    v.setUint32(24, sr, true); v.setUint32(28, sr * 4, true); v.setUint16(32, 4, true); v.setUint16(34, 16, true); w(36, 'data'); v.setUint32(40, n * 4, true);
    const q = s => { s = s > 1 ? 1 : s < -1 ? -1 : s; return Math.round(s * 32767); };
    for (let i = 0, o = 44; i < n; i++, o += 4) { v.setInt16(o, q(L[i]), true); v.setInt16(o + 2, q(R[i]), true); }
    return new Uint8Array(buf);
  }

  const Retune = { STYLES, keyFromHist, maskFor, prepare, analyzeKey, tune, run, wav16 };
  if (typeof module !== 'undefined') module.exports = Retune; else root.Retune = Retune;
})(typeof window !== 'undefined' ? window : globalThis);
