/* Recording Lab audio engine — UI-free, framework-free.
   Used by the web page, the Android/Windows builds and (later) Emerald tools.
   API (global RLab):
     analyse(mono, sr, opts)            -> {hop, db[], f0[], dur}
     segment(an, words?)                -> [{label, a, b, db, f0, dur, score, stressed}]
     contour(an, a, b)                  -> {t[], f[], w[]} continuous pitch (gaps bridged, smoothed) + loudness weight 0..1
     movement(ct, a, b)                 -> semitones from the start to the end of [a, b] on a contour
     render(chs, sr, settings)          -> Promise<{chs, sr}>  gain, EQ, noise filter
     encodeWav(chs, sr, bits)           -> Uint8Array (16, 24 or 32 = float)
     encodeFlac(chs, sr, bits)          -> Uint8Array
     encodeMp3(chs, sr, kbps)           -> Uint8Array (needs global lamejs)
     EQ_PRESETS, DEFAULTS
*/
(function (root) {
  'use strict';

  const EQ_BANDS = [
    { f: 200, q: 0.9, label: 'Warmth' },
    { f: 450, q: 1.0, label: 'Mud' },
    { f: 3000, q: 0.9, label: 'Presence' },
    { f: 8000, q: 0.8, label: 'Air' },
  ];
  const EQ_PRESETS = {
    voice: { lowcut: 80, gains: [2, -3, 3, -2] },
    classroom: { lowcut: 120, gains: [0, -4, 4, 0] },
    phone: { lowcut: 300, gains: [-6, 0, 5, -8] },
    flat: { lowcut: 0, gains: [0, 0, 0, 0] },
  };
  const DEFAULTS = { gainDb: 0, preset: 'voice', lowcut: 80, gains: [2, -3, 3, -2], noise: 0.5, gate: -50 };

  /* ---------- analysis ---------- */
  function downsample(x, sr, target) {
    const r = sr / target;
    if (r <= 1.01) return { x, sr };
    const n = Math.floor(x.length / r), y = new Float32Array(n);
    const w = Math.max(1, Math.round(r));
    for (let i = 0; i < n; i++) {
      const s = Math.floor(i * r); let acc = 0, c = 0;
      for (let j = s; j < s + w && j < x.length; j++) { acc += x[j]; c++; }
      y[i] = acc / c;
    }
    return { x: y, sr: sr / r };
  }

  function analyse(mono, sr, opts) {
    opts = opts || {};
    const fmin = opts.fmin || 70, fmax = opts.fmax || 400;
    const hop = 0.01;
    // low-pass at ~1 kHz (two one-pole passes) before decimating, so YIN sees clean periods
    const lp = new Float32Array(mono.length), k = 1 - Math.exp(-2 * Math.PI * 1000 / sr);
    let y1 = 0, y2 = 0;
    for (let i = 0; i < mono.length; i++) { y1 += k * (mono[i] - y1); y2 += k * (y1 - y2); lp[i] = y2; }
    const d = downsample(lp, sr, 8000);
    const x = d.x, fs = d.sr;
    const H = Math.round(hop * fs), W = Math.round(0.04 * fs);
    const n = Math.max(0, Math.floor((x.length - W) / H));
    const db = new Float32Array(n), f0 = new Float32Array(n);
    const tmin = Math.floor(fs / fmax), tmax = Math.ceil(fs / fmin);
    const dfn = new Float32Array(tmax + 1);
    // RMS from full-rate signal for accuracy
    const Hf = Math.round(hop * sr), Wf = Math.round(0.03 * sr);
    let peak = 1e-9;
    for (let i = 0; i < n; i++) {
      const s = i * Hf; let e = 0, c = 0;
      for (let j = s; j < s + Wf && j < mono.length; j++) { e += mono[j] * mono[j]; c++; }
      db[i] = 10 * Math.log10(e / Math.max(1, c) + 1e-12);
      if (db[i] > peak || i === 0) peak = Math.max(peak, db[i]);
    }
    let mx = -Infinity; for (let i = 0; i < n; i++) if (db[i] > mx) mx = db[i];
    for (let i = 0; i < n; i++) {
      if (db[i] < mx - 30) { f0[i] = 0; continue; }
      const s = i * H;
      // YIN difference function with cumulative mean normalisation
      dfn[0] = 1; let run = 0;
      for (let t = 1; t <= tmax; t++) {
        let sum = 0;
        for (let j = 0; j < W; j++) { const v = x[s + j] - x[s + j + t]; sum += v * v; }
        run += sum; dfn[t] = run ? sum * t / run : 1;
      }
      let best = -1, gm = tmin;
      for (let t = tmin; t <= tmax; t++) {
        if (dfn[t] < dfn[gm]) gm = t;
        if (dfn[t] < 0.2) { while (t + 1 <= tmax && dfn[t + 1] < dfn[t]) t++; best = t; break; }
      }
      if (best < 0 && dfn[gm] < 0.45 && db[i] > mx - 20) best = gm;
      if (best < 0) { f0[i] = 0; continue; }
      const a = dfn[best - 1] || dfn[best], b = dfn[best], c = dfn[best + 1] || dfn[best];
      const sh = (a - c) / (2 * (a - 2 * b + c) || 1);
      f0[i] = fs / (best + (Math.abs(sh) < 1 ? sh : 0));
    }
    // median-of-3 then remove octave jumps against a running median
    const sm = new Float32Array(n);
    for (let i = 0; i < n; i++) {
      const v = [f0[i - 2] || 0, f0[i - 1] || 0, f0[i], f0[i + 1] || 0, f0[i + 2] || 0].filter(Boolean).sort((p, q) => p - q);
      sm[i] = f0[i] ? v[v.length >> 1] : 0;
    }
    const voiced = Array.from(sm).filter(Boolean).sort((p, q) => p - q);
    const med = voiced.length ? voiced[voiced.length >> 1] : 0;
    for (let i = 0; i < n; i++) {
      if (!sm[i]) continue;
      if (sm[i] > med * 1.6) sm[i] /= 2; else if (sm[i] < med / 1.6) sm[i] *= 2;
    }
    for (let i = 0; i < n; i++) {
      if (!sm[i]) continue;
      const nb = [sm[i - 2], sm[i - 1], sm[i + 1], sm[i + 2]].filter(Boolean);
      if (nb.length < 2) { if (!nb.length || Math.abs(Math.log(sm[i] / nb[0])) > 0.3) sm[i] = 0; continue; }
      nb.sort((p, q) => p - q); const m = nb[nb.length >> 1];
      if (Math.abs(Math.log(sm[i] / m)) > 0.3) sm[i] = m;
    }
    // bridge short unvoiced gaps (<= 50 ms) so contours read as lines
    for (let i = 1; i < n; i++) {
      if (sm[i] || !sm[i - 1]) continue;
      let j = i; while (j < n && !sm[j] && j - i < 6) j++;
      if (j < n && sm[j] && j - i <= 5 && Math.abs(Math.log(sm[j] / sm[i - 1])) < 0.25)
        for (let q = i; q < j; q++) sm[q] = sm[i - 1] + (sm[j] - sm[i - 1]) * (q - i + 1) / (j - i + 1);
    }
    return { hop, db: Array.from(db), f0: Array.from(sm), dur: mono.length / sr, peakDb: mx };
  }

  function smooth(a, k) {
    const o = new Array(a.length);
    for (let i = 0; i < a.length; i++) {
      let s = 0, c = 0;
      for (let j = i - k; j <= i + k; j++) if (j >= 0 && j < a.length) { s += a[j]; c++; }
      o[i] = s / c;
    }
    return o;
  }

  function stats(an, a, b) {
    const i0 = Math.max(0, Math.floor(a / an.hop)), i1 = Math.min(an.db.length, Math.ceil(b / an.hop));
    let db = -Infinity; const v = [];
    for (let i = i0; i < i1; i++) { if (an.db[i] > db) db = an.db[i]; if (an.f0[i]) v.push(an.f0[i]); }
    v.sort((p, q) => p - q);
    return { db: isFinite(db) ? db : -90, f0: v.length ? v[Math.floor((v.length - 1) * 0.9)] : 0 };
  }

  /* words: optional array of strings, or array of {w,a,b} with known times */
  function segment(an, words) {
    const n = an.db.length, hop = an.hop;
    const s = smooth(an.db, 4);
    const floor = an.peakDb - 32;
    let first = 0, last = n - 1;
    while (first < n && s[first] < floor) first++;
    while (last > first && s[last] < floor) last--;
    let segs = [];
    if (words && words.length && typeof words[0] === 'object') {
      segs = words.map(w => ({ label: w.w, a: w.a, b: w.b }));
    } else {
      // syllable-ish nuclei: local maxima with 2.5 dB prominence, >= 110 ms apart
      const peaks = [];
      for (let i = first + 1; i < last; i++) {
        if (s[i] >= s[i - 1] && s[i] > s[i + 1] && s[i] > floor + 6) {
          let lm = s[i], rm = s[i];
          for (let j = i; j >= Math.max(first, i - 30); j--) lm = Math.min(lm, s[j]);
          for (let j = i; j <= Math.min(last, i + 30); j++) rm = Math.min(rm, s[j]);
          if (s[i] - Math.max(lm, rm) >= 2.5 || peaks.length === 0) {
            if (peaks.length && i - peaks[peaks.length - 1] < 11) {
              if (s[i] > s[peaks[peaks.length - 1]]) peaks[peaks.length - 1] = i;
            } else peaks.push(i);
          }
        }
      }
      const cuts = [first];
      for (let p = 0; p < peaks.length - 1; p++) {
        let mi = peaks[p];
        for (let j = peaks[p]; j <= peaks[p + 1]; j++) if (s[j] < s[mi]) mi = j;
        cuts.push(mi);
      }
      cuts.push(last);
      const strs = Array.isArray(words) ? words : null;
      if (strs && strs.length) {
        // map typed words onto the speech span: keep the deepest valleys as word gaps
        const need = strs.length - 1;
        const valleys = [];
        for (let i = first + 5; i < last - 5; i++) if (s[i] <= s[i - 1] && s[i] < s[i + 1]) valleys.push(i);
        valleys.sort((p, q) => s[p] - s[q]);
        const chosen = [];
        for (const v of valleys) {
          if (chosen.length >= need) break;
          if (chosen.every(c => Math.abs(c - v) > 8)) chosen.push(v);
        }
        if (chosen.length < need) {
          // fallback: proportional to letters
          const tot = strs.reduce((t, w) => t + w.length + 1, 0); let acc = 0;
          chosen.length = 0;
          for (let k = 0; k < need; k++) { acc += strs[k].length + 1; chosen.push(Math.round(first + (last - first) * acc / tot)); }
        }
        chosen.sort((p, q) => p - q);
        const b = [first, ...chosen, last];
        segs = strs.map((w, k) => ({ label: w, a: b[k] * hop, b: b[k + 1] * hop }));
      } else {
        segs = cuts.slice(0, -1).map((c, k) => ({ label: String(k + 1), a: c * hop, b: cuts[k + 1] * hop }));
      }
    }
    segs.forEach(g => { const st = stats(an, g.a, g.b); g.db = st.db; g.f0 = st.f0; g.dur = g.b - g.a; });
    const z = key => {
      const v = segs.map(g => g[key]); const m = v.reduce((p, q) => p + q, 0) / v.length;
      const sd = Math.sqrt(v.reduce((p, q) => p + (q - m) * (q - m), 0) / v.length) || 1;
      return v.map(x => (x - m) / sd);
    };
    if (segs.length) {
      const zd = z('db'), zf = z('f0'), zt = z('dur');
      let bi = 0;
      segs.forEach((g, k) => { g.score = zd[k] + 0.7 * zf[k] + 0.4 * zt[k]; if (g.score > segs[bi].score) bi = k; });
      segs.forEach((g, k) => { g.stressed = k === bi; });
    }
    return segs;
  }

  /* One continuous intonation line from a to b: unvoiced gaps are bridged in the log domain
     (speakers hear a melody through consonants), then smoothed; w is loudness 0..1 for line weight. */
  function contour(an, a, b) {
    const hop = an.hop, i0 = Math.max(0, Math.floor(a / hop)), i1 = Math.min(an.f0.length - 1, Math.ceil(b / hop));
    const n = i1 - i0 + 1; if (n < 2) return { t: [], f: [], w: [] };
    const lf = new Array(n).fill(NaN);
    for (let i = 0; i < n; i++) if (an.f0[i0 + i]) lf[i] = Math.log(an.f0[i0 + i]);
    const idx = []; lf.forEach((v, i) => { if (!isNaN(v)) idx.push(i); });
    if (!idx.length) return { t: [], f: [], w: [] };
    for (let i = 0; i < idx[0]; i++) lf[i] = lf[idx[0]];
    for (let i = idx[idx.length - 1] + 1; i < n; i++) lf[i] = lf[idx[idx.length - 1]];
    for (let k = 0; k < idx.length - 1; k++) {
      const p = idx[k], q = idx[k + 1];
      for (let i = p + 1; i < q; i++) lf[i] = lf[p] + (lf[q] - lf[p]) * (i - p) / (q - p);
    }
    const sf = smooth(lf, 4).map(Math.exp);
    const floor = an.peakDb - 30;
    const w = smooth(an.db.slice(i0, i1 + 1).map(d => Math.max(0, Math.min(1, (d - floor) / 30))), 3);
    return { t: sf.map((_, i) => (i0 + i) * hop), f: sf, w };
  }
  function movement(ct, a, b) {
    let fa = 0, fb = 0;
    for (let i = 0; i < ct.t.length; i++) { if (!fa && ct.t[i] >= a + (b - a) * 0.15) fa = ct.f[i]; if (ct.t[i] <= b - (b - a) * 0.15) fb = ct.f[i]; }
    return fa && fb ? 12 * Math.log2(fb / fa) : 0;
  }

  /* ---------- processing ---------- */
  async function render(chs, sr, st) {
    st = Object.assign({}, DEFAULTS, st || {});
    const len = chs[0].length;
    const OAC = root.OfflineAudioContext || root.webkitOfflineAudioContext;
    let out;
    if (OAC) {
      const ctx = new OAC(chs.length, len, sr);
      const buf = ctx.createBuffer(chs.length, len, sr);
      chs.forEach((c, i) => buf.copyToChannel(c, i));
      const src = ctx.createBufferSource(); src.buffer = buf;
      let node = src;
      const g = ctx.createGain(); g.gain.value = Math.pow(10, st.gainDb / 20); node.connect(g); node = g;
      if (st.lowcut > 0) { const hp = ctx.createBiquadFilter(); hp.type = 'highpass'; hp.frequency.value = st.lowcut; hp.Q.value = 0.707; node.connect(hp); node = hp; }
      EQ_BANDS.forEach((b, i) => {
        if (!st.gains[i]) return;
        const p = ctx.createBiquadFilter(); p.type = 'peaking'; p.frequency.value = Math.min(b.f, sr / 2.2); p.Q.value = b.q; p.gain.value = st.gains[i];
        node.connect(p); node = p;
      });
      node.connect(ctx.destination); src.start();
      const r = await ctx.startRendering();
      out = []; for (let i = 0; i < r.numberOfChannels; i++) out.push(r.getChannelData(i).slice());
    } else {
      const k = Math.pow(10, st.gainDb / 20);
      out = chs.map(c => c.map(v => v * k));
    }
    if (st.noise > 0) denoise(out, sr, st.noise, st.gate);
    for (const c of out) for (let i = 0; i < c.length; i++) c[i] = c[i] > 1 ? 1 : c[i] < -1 ? -1 : c[i];
    return { chs: out, sr };
  }

  /* downward expander: frames well below the speech level are pulled down by up to amount*24 dB */
  function denoise(chs, sr, amount, gateDb) {
    const H = Math.round(0.005 * sr), n = Math.ceil(chs[0].length / H);
    const lv = new Float32Array(n);
    for (let f = 0; f < n; f++) {
      let e = 0, c = 0;
      for (const ch of chs) for (let i = f * H; i < Math.min(ch.length, (f + 1) * H); i++) { e += ch[i] * ch[i]; c++; }
      lv[f] = 10 * Math.log10(e / Math.max(1, c) + 1e-12);
    }
    const sorted = Array.from(lv).sort((a, b) => a - b);
    const noiseFloor = sorted[Math.floor(sorted.length * 0.1)] || -90;
    const thr = Math.max(gateDb, noiseFloor + 6);
    const maxCut = amount * 24;
    let gs = 1; const att = Math.exp(-1 / (0.002 / 0.005 + 1)), rel = Math.exp(-1 / (0.08 / 0.005));
    const gains = new Float32Array(n);
    for (let f = 0; f < n; f++) {
      const under = Math.max(0, thr - lv[f]);
      const cut = Math.min(maxCut, under * 1.5);
      const target = Math.pow(10, -cut / 20);
      const co = target > gs ? att : rel;
      gs = target + (gs - target) * co;
      gains[f] = gs;
    }
    for (const ch of chs) for (let i = 0; i < ch.length; i++) {
      const f = i / H, f0 = Math.floor(f), t = f - f0;
      const g = gains[f0] * (1 - t) + (gains[Math.min(n - 1, f0 + 1)]) * t;
      ch[i] *= g;
    }
  }

  /* ---------- encoders ---------- */
  function toInt(v, bits) { const m = bits === 24 ? 8388607 : 32767; return Math.max(-m - 1, Math.min(m, Math.round(v * m))); }

  function encodeWav(chs, sr, bits) {
    bits = bits || 16;
    const nc = chs.length, len = chs[0].length, bps = bits / 8;
    const data = len * nc * bps, buf = new ArrayBuffer(44 + data), dv = new DataView(buf);
    const ws = (o, s) => { for (let i = 0; i < s.length; i++) dv.setUint8(o + i, s.charCodeAt(i)); };
    ws(0, 'RIFF'); dv.setUint32(4, 36 + data, true); ws(8, 'WAVE'); ws(12, 'fmt ');
    dv.setUint32(16, 16, true); dv.setUint16(20, bits === 32 ? 3 : 1, true); dv.setUint16(22, nc, true);
    dv.setUint32(24, sr, true); dv.setUint32(28, sr * nc * bps, true); dv.setUint16(32, nc * bps, true);
    dv.setUint16(34, bits, true); ws(36, 'data'); dv.setUint32(40, data, true);
    let o = 44;
    for (let i = 0; i < len; i++) for (let c = 0; c < nc; c++) {
      if (bits === 32) { dv.setFloat32(o, chs[c][i], true); o += 4; continue; }
      const v = toInt(chs[c][i], bits);
      if (bits === 16) { dv.setInt16(o, v, true); o += 2; }
      else { dv.setUint8(o, v & 255); dv.setUint8(o + 1, (v >> 8) & 255); dv.setUint8(o + 2, (v >> 16) & 255); o += 3; }
    }
    return new Uint8Array(buf);
  }

  function BitWriter(cap) {
    let buf = new Uint8Array(cap || 65536), pos = 0, acc = 0, nb = 0;
    function grow() { const b = new Uint8Array(buf.length * 2); b.set(buf); buf = b; }
    function byte(b) { if (pos >= buf.length) grow(); buf[pos++] = b; }
    return {
      bits(v, n) { // n <= 32, v non-negative and < 2^n
        while (n > 0) {
          const take = Math.min(n, 8 - nb);
          const shift = n - take;
          const part = Math.floor(v / Math.pow(2, shift)) & ((1 << take) - 1);
          acc = (acc << take) | part; nb += take; n -= take;
          v = v - part * Math.pow(2, shift);
          if (nb === 8) { byte(acc); acc = 0; nb = 0; }
        }
      },
      signed(v, n) { this.bits(v < 0 ? v + Math.pow(2, n) : v, n); },
      unary(q) { while (q >= 8 && nb === 0) { byte(0); q -= 8; } while (q-- > 0) this.bits(0, 1); this.bits(1, 1); },
      align() { if (nb) { acc <<= (8 - nb); byte(acc); acc = 0; nb = 0; } },
      get pos() { return pos; },
      bytes() { return buf.subarray(0, pos); },
    };
  }
  const CRC8 = (() => { const t = new Uint8Array(256); for (let i = 0; i < 256; i++) { let c = i; for (let k = 0; k < 8; k++) c = c & 0x80 ? ((c << 1) ^ 0x07) & 255 : (c << 1) & 255; t[i] = c; } return t; })();
  const CRC16 = (() => { const t = new Uint16Array(256); for (let i = 0; i < 256; i++) { let c = i << 8; for (let k = 0; k < 8; k++) c = c & 0x8000 ? ((c << 1) ^ 0x8005) & 0xffff : (c << 1) & 0xffff; t[i] = c; } return t; })();
  function crc8(b, s, e) { let c = 0; for (let i = s; i < e; i++) c = CRC8[c ^ b[i]]; return c; }
  function crc16(b, s, e) { let c = 0; for (let i = s; i < e; i++) c = ((c << 8) & 0xffff) ^ CRC16[(c >> 8) ^ b[i]]; return c; }

  function residuals(x, order) {
    const n = x.length, r = new Float64Array(n - order);
    for (let i = order; i < n; i++) {
      let p = 0;
      if (order === 1) p = x[i - 1];
      else if (order === 2) p = 2 * x[i - 1] - x[i - 2];
      else if (order === 3) p = 3 * x[i - 1] - 3 * x[i - 2] + x[i - 3];
      else if (order === 4) p = 4 * x[i - 1] - 6 * x[i - 2] + 4 * x[i - 3] - x[i - 4];
      r[i - order] = x[i] - p;
    }
    return r;
  }
  function riceCost(r, k) { let bits = 0; for (let i = 0; i < r.length; i++) { const v = r[i], u = v >= 0 ? 2 * v : -2 * v - 1; bits += Math.floor(u / Math.pow(2, k)) + 1 + k; } return bits; }

  function encodeFlac(chs, sr, bits) {
    bits = bits || 16;
    const nc = chs.length, len = chs[0].length, BS = 4096;
    const ints = chs.map(c => { const a = new Int32Array(len); for (let i = 0; i < len; i++) a[i] = toInt(c[i], bits); return a; });
    const w = BitWriter(len * nc * (bits / 8) + 1024);
    // fLaC + STREAMINFO (last metadata block)
    [0x66, 0x4c, 0x61, 0x43].forEach(b => w.bits(b, 8));
    w.bits(1, 1); w.bits(0, 7); w.bits(34, 24);
    w.bits(BS, 16); w.bits(BS, 16); w.bits(0, 24); w.bits(0, 24);
    w.bits(sr, 20); w.bits(nc - 1, 3); w.bits(bits - 1, 5);
    w.bits(Math.floor(len / Math.pow(2, 32)), 4); w.bits(len % Math.pow(2, 32), 32);
    for (let i = 0; i < 16; i++) w.bits(0, 8); // MD5 unknown
    let frame = 0;
    for (let start = 0; start < len; start += BS, frame++) {
      const n = Math.min(BS, len - start);
      const fstart = w.pos;
      w.bits(0xFFF8, 16);
      w.bits(7, 4); w.bits(0, 4);           // block size from end of header (16 bit), sample rate from STREAMINFO
      w.bits(nc - 1, 4); w.bits(0, 3); w.bits(0, 1);
      // frame number, UTF-8 style
      if (frame < 0x80) w.bits(frame, 8);
      else if (frame < 0x800) { w.bits(0xC0 | (frame >> 6), 8); w.bits(0x80 | (frame & 63), 8); }
      else if (frame < 0x10000) { w.bits(0xE0 | (frame >> 12), 8); w.bits(0x80 | ((frame >> 6) & 63), 8); w.bits(0x80 | (frame & 63), 8); }
      else { w.bits(0xF0 | (frame >> 18), 8); w.bits(0x80 | ((frame >> 12) & 63), 8); w.bits(0x80 | ((frame >> 6) & 63), 8); w.bits(0x80 | (frame & 63), 8); }
      w.bits(n - 1, 16);
      const hb = w.bytes(); w.bits(crc8(hb, fstart, w.pos), 8);
      for (let c = 0; c < nc; c++) {
        const x = ints[c].subarray(start, start + n);
        let best = null;
        for (let o = 0; o <= 4 && o < n; o++) {
          const r = residuals(x, o);
          let mean = 0; for (let i = 0; i < r.length; i++) mean += Math.abs(r[i]); mean = r.length ? mean / r.length : 0;
          let k0 = mean > 0 ? Math.max(0, Math.min(14, Math.floor(Math.log2(mean * 0.69315)))) : 0;
          let bk = k0, bc = riceCost(r, k0);
          for (const kk of [k0 - 1, k0 + 1]) if (kk >= 0 && kk <= 14) { const cc = riceCost(r, kk); if (cc < bc) { bc = cc; bk = kk; } }
          const cost = bc + o * bits + 6;
          if (!best || cost < best.cost) best = { o, k: bk, r, cost };
        }
        if (!best || best.cost > n * bits) {
          w.bits(0, 1); w.bits(1, 6); w.bits(0, 1);
          for (let i = 0; i < n; i++) w.signed(x[i], bits);
        } else {
          w.bits(0, 1); w.bits(8 | best.o, 6); w.bits(0, 1);
          for (let i = 0; i < best.o; i++) w.signed(x[i], bits);
          w.bits(0, 2); w.bits(0, 4); w.bits(best.k, 4);
          const k = best.k, pk = Math.pow(2, k), r = best.r;
          for (let i = 0; i < r.length; i++) {
            const v = r[i], u = v >= 0 ? 2 * v : -2 * v - 1;
            const q = Math.floor(u / pk);
            w.unary(q); if (k) w.bits(u - q * pk, k);
          }
        }
      }
      w.align();
      const fb = w.bytes(); w.bits(crc16(fb, fstart, w.pos), 16);
    }
    return w.bytes().slice();
  }

  function encodeMp3(chs, sr, kbps) {
    const L = root.lamejs; if (!L) throw new Error('mp3 encoder not loaded');
    const nc = Math.min(2, chs.length), enc = new L.Mp3Encoder(nc, sr, kbps || 192);
    const i16 = chs.slice(0, nc).map(c => { const a = new Int16Array(c.length); for (let i = 0; i < c.length; i++) a[i] = toInt(c[i], 16); return a; });
    const parts = []; const B = 1152;
    for (let i = 0; i < i16[0].length; i += B) {
      const l = i16[0].subarray(i, i + B), r = nc > 1 ? i16[1].subarray(i, i + B) : undefined;
      const o = nc > 1 ? enc.encodeBuffer(l, r) : enc.encodeBuffer(l); if (o.length) parts.push(new Uint8Array(o));
    }
    const e = enc.flush(); if (e.length) parts.push(new Uint8Array(e));
    const tot = parts.reduce((t, p) => t + p.length, 0), out = new Uint8Array(tot); let o = 0;
    parts.forEach(p => { out.set(p, o); o += p.length; });
    return out;
  }

  const api = { analyse, segment, contour, movement, render, denoise, encodeWav, encodeFlac, encodeMp3, EQ_BANDS, EQ_PRESETS, DEFAULTS };
  root.RLab = api;
  if (typeof module !== 'undefined') module.exports = api;
})(typeof window !== 'undefined' ? window : globalThis);
