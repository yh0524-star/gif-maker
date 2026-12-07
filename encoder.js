/* Minimal GIF89a encoder, no dependencies. Fixed 252-colour palette (6x7x6), optional Floyd–Steinberg dithering. */
(function (root) {
  'use strict';

  function lzw(px) {
    const CLEAR = 256, EOI = 257, out = [];
    let size = 9, next = 258, cur = 0, bits = 0;
    const dict = new Map();
    const emit = c => {
      cur |= c << bits; bits += size;
      while (bits >= 8) { out.push(cur & 255); cur >>>= 8; bits -= 8; }
    };
    emit(CLEAR);
    let p = px[0];
    for (let i = 1; i < px.length; i++) {
      const k = px[i], key = p * 256 + k, v = dict.get(key);
      if (v !== undefined) { p = v; continue; }
      emit(p);
      if (size < 12 && next > (1 << size) - 1) size++;
      if (next < 4096) dict.set(key, next++);
      else { emit(CLEAR); dict.clear(); next = 258; size = 9; }
      p = k;
    }
    emit(p);
    if (size < 12 && next > (1 << size) - 1) size++;
    emit(EOI);
    if (bits > 0) out.push(cur & 255);
    return out;
  }

  const LV = [5, 6, 5];

  function quantize(rgba, w, h, dither) {
    const idx = new Uint8Array(w * h);
    if (!dither) {
      for (let i = 0; i < w * h; i++) {
        const r = Math.round(rgba[i * 4] / 255 * 5);
        const g = Math.round(rgba[i * 4 + 1] / 255 * 6);
        const b = Math.round(rgba[i * 4 + 2] / 255 * 5);
        idx[i] = r * 42 + g * 6 + b;
      }
      return idx;
    }
    const buf = new Float32Array(w * h * 3);
    for (let i = 0; i < w * h; i++) for (let c = 0; c < 3; c++) buf[i * 3 + c] = rgba[i * 4 + c];
    const q = new Uint8Array(3);
    for (let y = 0; y < h; y++) {
      for (let x = 0; x < w; x++) {
        const i = y * w + x;
        for (let c = 0; c < 3; c++) {
          const old = Math.min(255, Math.max(0, buf[i * 3 + c]));
          const lv = LV[c];
          q[c] = Math.round(old / 255 * lv);
          const err = old - q[c] * 255 / lv;
          if (x + 1 < w) buf[(i + 1) * 3 + c] += err * 7 / 16;
          if (y + 1 < h) {
            if (x > 0) buf[(i + w - 1) * 3 + c] += err * 3 / 16;
            buf[(i + w) * 3 + c] += err * 5 / 16;
            if (x + 1 < w) buf[(i + w + 1) * 3 + c] += err / 16;
          }
        }
        idx[i] = q[0] * 42 + q[1] * 6 + q[2];
      }
    }
    return idx;
  }

  /* ---- HD mode: per-frame adaptive 256-colour palette (median cut) ---- */
  const ch = (k, c) => c === 0 ? k >> 10 : c === 1 ? (k >> 5) & 31 : k & 31;

  function buildPalette(rgba, n) {
    const step = Math.max(1, Math.floor(n / 60000));
    const hist = new Uint32Array(32768);
    for (let i = 0; i < n; i += step) {
      const o = i * 4;
      hist[((rgba[o] >> 3) << 10) | ((rgba[o + 1] >> 3) << 5) | (rgba[o + 2] >> 3)]++;
    }
    const cols = [];
    for (let k = 0; k < 32768; k++) if (hist[k]) cols.push(k);
    const boxes = [cols];
    const popOf = b => { let p = 0; for (const k of b) p += hist[k]; return p; };
    while (boxes.length < 256) {
      let bi = -1, best = 0;
      for (let i = 0; i < boxes.length; i++) {
        if (boxes[i].length < 2) continue;
        const p = popOf(boxes[i]);
        if (p > best) { best = p; bi = i; }
      }
      if (bi < 0) break;
      const b = boxes[bi];
      let bc = 0, br = -1;
      for (let c = 0; c < 3; c++) {
        let lo = 31, hi = 0;
        for (const k of b) { const v = ch(k, c); if (v < lo) lo = v; if (v > hi) hi = v; }
        if (hi - lo > br) { br = hi - lo; bc = c; }
      }
      b.sort((x, y) => ch(x, bc) - ch(y, bc));
      const pop = popOf(b);
      let acc = 0, cut = 1;
      for (let i = 0; i < b.length; i++) {
        acc += hist[b[i]];
        if (acc >= pop / 2) { cut = Math.min(Math.max(i + 1, 1), b.length - 1); break; }
      }
      boxes.splice(bi, 1, b.slice(0, cut), b.slice(cut));
    }
    const pal = new Uint8Array(768);
    boxes.forEach((b, i) => {
      let r = 0, g = 0, bl = 0, p = 0;
      for (const k of b) { const c = hist[k]; r += (k >> 10) * c; g += ((k >> 5) & 31) * c; bl += (k & 31) * c; p += c; }
      if (!p) return;
      pal[i * 3] = Math.min(255, Math.round(r / p * 8 + 4));
      pal[i * 3 + 1] = Math.min(255, Math.round(g / p * 8 + 4));
      pal[i * 3 + 2] = Math.min(255, Math.round(bl / p * 8 + 4));
    });
    return { pal, count: boxes.length };
  }

  function quantizeAdaptive(rgba, w, h, dither) {
    const { pal, count } = buildPalette(rgba, w * h);
    const cache = new Int16Array(32768).fill(-1);
    const near = (r, g, b) => {
      const k = ((r >> 3) << 10) | ((g >> 3) << 5) | (b >> 3);
      const v = cache[k];
      if (v >= 0) return v;
      const rr = (r >> 3 << 3) + 4, gg = (g >> 3 << 3) + 4, bb = (b >> 3 << 3) + 4;
      let best = 0, bd = Infinity;
      for (let i = 0; i < count; i++) {
        const dr = rr - pal[i * 3], dg = gg - pal[i * 3 + 1], db = bb - pal[i * 3 + 2];
        const d = dr * dr + dg * dg + db * db;
        if (d < bd) { bd = d; best = i; }
      }
      cache[k] = best;
      return best;
    };
    const idx = new Uint8Array(w * h);
    if (!dither) {
      for (let i = 0; i < w * h; i++) idx[i] = near(rgba[i * 4], rgba[i * 4 + 1], rgba[i * 4 + 2]);
      return { idx, pal };
    }
    const buf = new Float32Array(w * h * 3);
    for (let i = 0; i < w * h; i++) for (let c = 0; c < 3; c++) buf[i * 3 + c] = rgba[i * 4 + c];
    const cl = v => v < 0 ? 0 : v > 255 ? 255 : v;
    for (let y = 0; y < h; y++) {
      for (let x = 0; x < w; x++) {
        const i = y * w + x;
        const r = cl(buf[i * 3]), g = cl(buf[i * 3 + 1]), b = cl(buf[i * 3 + 2]);
        const v = near(r | 0, g | 0, b | 0);
        idx[i] = v;
        const e = [r - pal[v * 3], g - pal[v * 3 + 1], b - pal[v * 3 + 2]];
        for (let c = 0; c < 3; c++) {
          if (x + 1 < w) buf[(i + 1) * 3 + c] += e[c] * 7 / 16;
          if (y + 1 < h) {
            if (x > 0) buf[(i + w - 1) * 3 + c] += e[c] * 3 / 16;
            buf[(i + w) * 3 + c] += e[c] * 5 / 16;
            if (x + 1 < w) buf[(i + w + 1) * 3 + c] += e[c] / 16;
          }
        }
      }
    }
    return { idx, pal };
  }

  class GifEncoder {
    constructor(w, h, opts = {}) {
      this.w = w; this.h = h; this.dither = !!opts.dither;
      this.adaptive = opts.adaptive !== false;
      this.parts = [];
      const o = [];
      const w16 = v => o.push(v & 255, (v >> 8) & 255);
      for (const ch of 'GIF89a') o.push(ch.charCodeAt(0));
      w16(w); w16(h);
      o.push(0xF7, 0, 0);
      for (let i = 0; i < 256; i++) {
        const r = Math.floor(i / 42), g = Math.floor((i % 42) / 6), b = i % 6;
        if (r > 5) o.push(0, 0, 0);
        else o.push(Math.round(r * 255 / 5), Math.round(g * 255 / 6), Math.round(b * 255 / 5));
      }
      const loop = opts.loop === false ? null : 0;
      if (loop !== null) {
        o.push(0x21, 0xFF, 11);
        for (const ch of 'NETSCAPE2.0') o.push(ch.charCodeAt(0));
        o.push(3, 1, 0, 0, 0);
      }
      this.parts.push(Uint8Array.from(o));
    }

    addFrame(rgba, delayMs) {
      const { w, h } = this;
      const cs = Math.max(2, Math.round(delayMs / 10));
      let idx, pal = null;
      if (this.adaptive) ({ idx, pal } = quantizeAdaptive(rgba, w, h, this.dither));
      else idx = quantize(rgba, w, h, this.dither);
      const o = [0x21, 0xF9, 4, 0x04, cs & 255, (cs >> 8) & 255, 0, 0,
        0x2C, 0, 0, 0, 0, w & 255, w >> 8, h & 255, h >> 8, pal ? 0x87 : 0];
      if (pal) for (let i = 0; i < 768; i++) o.push(pal[i]);
      o.push(8);
      const data = lzw(idx);
      for (let i = 0; i < data.length; i += 255) {
        const n = Math.min(255, data.length - i);
        o.push(n);
        for (let j = 0; j < n; j++) o.push(data[i + j]);
      }
      o.push(0);
      this.parts.push(Uint8Array.from(o));
    }

    finish() {
      this.parts.push(Uint8Array.of(0x3B));
      return new Blob(this.parts, { type: 'image/gif' });
    }
  }

  /* Animated WebP: wraps single-frame WebP files (from canvas.toBlob) into one animated file. */
  function frameChunks(b) {
    const out = [], dv = new DataView(b.buffer, b.byteOffset, b.byteLength);
    let p = 12;
    while (p + 8 <= b.length) {
      const t = String.fromCharCode(b[p], b[p + 1], b[p + 2], b[p + 3]);
      const n = dv.getUint32(p + 4, true), tot = 8 + n + (n & 1);
      if (t === 'ALPH' || t === 'VP8 ' || t === 'VP8L') out.push(b.subarray(p, p + tot));
      p += tot;
    }
    return out;
  }

  GifEncoder.muxWebp = function (items, w, h, loop) {
    const P = [];
    let total = 4;
    const T = s => [...s].map(c => c.charCodeAt(0));
    const u32 = n => [n & 255, (n >> 8) & 255, (n >> 16) & 255, (n >>> 24) & 255];
    const u24 = n => [n & 255, (n >> 8) & 255, (n >> 16) & 255];
    const add = u => { P.push(u); total += u.length; };
    add(Uint8Array.from([...T('VP8X'), ...u32(10), 0x02, 0, 0, 0, ...u24(w - 1), ...u24(h - 1)]));
    add(Uint8Array.from([...T('ANIM'), ...u32(6), 255, 255, 255, 255, loop & 255, loop >> 8]));
    for (const it of items) {
      const fr = frameChunks(it.buf);
      const n = 16 + fr.reduce((a, c) => a + c.length, 0);
      add(Uint8Array.from([...T('ANMF'), ...u32(n), 0, 0, 0, 0, 0, 0,
        ...u24(w - 1), ...u24(h - 1), ...u24(Math.max(20, Math.round(it.delay))), 0x02]));
      fr.forEach(add);
    }
    return new Blob([Uint8Array.from([...T('RIFF'), ...u32(total), ...T('WEBP')]), ...P], { type: 'image/webp' });
  };

  if (typeof module !== 'undefined' && module.exports) module.exports = GifEncoder;
  else root.GifEncoder = GifEncoder;
})(typeof self !== 'undefined' ? self : this);
