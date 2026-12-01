// Verarbeitet ein Bild pro Auftrag. Läuft als Module-Worker, damit die
// Oberfläche während der (teils mehrsekündigen) Kodierung flüssig bleibt.
import initJpeg from './codecs/jpegopt.mjs';
import initJxl from './codecs/jxlenc.mjs';

let jpegMod = null;
let jxlMod = null;
const getJpeg = async () => (jpegMod ??= await initJpeg());
const getJxl = async () => (jxlMod ??= await initJxl());

const KEEP_ICC = 1;
const KEEP_EXIF = 2;
const KEEP_OTHER = 4;

// ---------------------------------------------------------------------------
// Hilfsfunktionen für JPEG-Marker

function isJpeg(bytes) {
  return bytes.length > 3 && bytes[0] === 0xff && bytes[1] === 0xd8 && bytes[2] === 0xff;
}

/** Liest die EXIF-Ausrichtung (1–8) oder 1, wenn keine vorhanden ist. */
function readOrientation(bytes) {
  let i = 2;
  while (i + 4 < bytes.length && bytes[i] === 0xff) {
    const marker = bytes[i + 1];
    if (marker === 0xda || marker === 0xd9) break;
    const len = (bytes[i + 2] << 8) | bytes[i + 3];
    if (marker === 0xe1 && len > 16 &&
        bytes[i + 4] === 0x45 && bytes[i + 5] === 0x78 && bytes[i + 6] === 0x69 && bytes[i + 7] === 0x66) {
      const t = i + 10; // TIFF-Header
      const le = bytes[t] === 0x49;
      const u16 = (o) => le ? bytes[o] | (bytes[o + 1] << 8) : (bytes[o] << 8) | bytes[o + 1];
      const u32 = (o) => le
        ? (bytes[o] | (bytes[o + 1] << 8) | (bytes[o + 2] << 16) | (bytes[o + 3] << 24)) >>> 0
        : ((bytes[o] << 24) | (bytes[o + 1] << 16) | (bytes[o + 2] << 8) | bytes[o + 3]) >>> 0;
      const ifd = t + u32(t + 4);
      const end = i + 2 + len;
      if (ifd + 2 > end) return 1;
      const n = u16(ifd);
      for (let k = 0; k < n; k++) {
        const e = ifd + 2 + k * 12;
        if (e + 12 > end) break;
        if (u16(e) === 0x0112) {
          const v = u16(e + 8);
          return v >= 1 && v <= 8 ? v : 1;
        }
      }
      return 1;
    }
    i += 2 + len;
  }
  return 1;
}

/** Fügt ein minimales EXIF-Segment ein, das nur die Ausrichtung enthält. */
function withOrientation(bytes, orientation) {
  const seg = new Uint8Array([
    0xff, 0xe1, 0x00, 0x22,
    0x45, 0x78, 0x69, 0x66, 0x00, 0x00, // "Exif\0\0"
    0x4d, 0x4d, 0x00, 0x2a, 0x00, 0x00, 0x00, 0x08, // TIFF, big endian
    0x00, 0x01, // 1 Eintrag
    0x01, 0x12, 0x00, 0x03, 0x00, 0x00, 0x00, 0x01, 0x00, orientation, 0x00, 0x00,
    0x00, 0x00, 0x00, 0x00, // kein weiteres IFD
  ]);
  // Nach SOI und ggf. JFIF-APP0 einfügen
  let pos = 2;
  if (bytes[2] === 0xff && bytes[3] === 0xe0) pos = 4 + ((bytes[4] << 8) | bytes[5]);
  const out = new Uint8Array(bytes.length + seg.length);
  out.set(bytes.subarray(0, pos), 0);
  out.set(seg, pos);
  out.set(bytes.subarray(pos), pos + seg.length);
  return out;
}

// ---------------------------------------------------------------------------
// Aufrufe in die WebAssembly-Module

function callWithInput(M, bytes, fn) {
  const p = M._malloc(bytes.length);
  M.HEAPU8.set(bytes, p);
  try {
    return fn(p);
  } finally {
    M._free(p);
  }
}

async function jpegLossless(bytes, keep) {
  const M = await getJpeg();
  const n = callWithInput(M, bytes, (p) => M._jo_optimize(p, bytes.length, 0, keep));
  if (n < 0) throw new Error('JPEG-Fehler: ' + M.UTF8ToString(M._jo_error()));
  const out = M.HEAPU8.slice(M._jo_result_ptr(), M._jo_result_ptr() + n);
  M._jo_free();
  return out;
}

async function jpegEncode(img, quality, subsample444) {
  const M = await getJpeg();
  const n = callWithInput(M, img.data, (p) =>
    M._jo_encode_rgba(p, img.width, img.height, quality, subsample444 ? 1 : 0, 1));
  if (n < 0) throw new Error('JPEG-Fehler: ' + M.UTF8ToString(M._jo_error()));
  const out = M.HEAPU8.slice(M._jo_result_ptr(), M._jo_result_ptr() + n);
  M._jo_free();
  return out;
}

async function jxlTranscode(jpeg, effort) {
  const M = await getJxl();
  const n = callWithInput(M, jpeg, (p) => M._jx_transcode(p, jpeg.length, effort));
  if (n < 0) throw new Error('JPEG-XL-Fehler: ' + M.UTF8ToString(M._jx_error()));
  const out = M.HEAPU8.slice(M._jx_result_ptr(), M._jx_result_ptr() + n);
  M._jx_free();
  return out;
}

async function jxlEncode(img, quality, effort, lossless) {
  const M = await getJxl();
  const px = img.width * img.height;
  const rgb = new Uint8Array(px * 3);
  const src = img.data;
  for (let i = 0, j = 0; i < px; i++, j += 4) {
    rgb[i * 3] = src[j];
    rgb[i * 3 + 1] = src[j + 1];
    rgb[i * 3 + 2] = src[j + 2];
  }
  const n = callWithInput(M, rgb, (p) =>
    M._jx_encode_rgb(p, img.width, img.height, quality, effort, lossless ? 1 : 0, 0));
  if (n < 0) throw new Error('JPEG-XL-Fehler: ' + M.UTF8ToString(M._jx_error()));
  const out = M.HEAPU8.slice(M._jx_result_ptr(), M._jx_result_ptr() + n);
  M._jx_free();
  return out;
}

// ---------------------------------------------------------------------------
// Dekodieren und Verkleinern (im Browser, EXIF-Drehung wird angewendet)

async function decode(blob, maxEdge) {
  const bmp = await createImageBitmap(blob, { imageOrientation: 'from-image' });
  let w = bmp.width;
  let h = bmp.height;
  const scale = maxEdge > 0 ? Math.min(1, maxEdge / Math.max(w, h)) : 1;
  const tw = Math.max(1, Math.round(w * scale));
  const th = Math.max(1, Math.round(h * scale));

  // Schrittweise halbieren, damit beim starken Verkleinern kein Flimmern entsteht
  let source = bmp;
  while (w / 2 >= tw && h / 2 >= th) {
    const c = new OffscreenCanvas(Math.round(w / 2), Math.round(h / 2));
    const cx = c.getContext('2d');
    cx.imageSmoothingQuality = 'high';
    cx.drawImage(source, 0, 0, c.width, c.height);
    if (source !== bmp) source.width = 0;
    source = c;
    w = c.width;
    h = c.height;
  }
  const canvas = new OffscreenCanvas(tw, th);
  const ctx = canvas.getContext('2d', { willReadFrequently: true });
  ctx.fillStyle = '#fff'; // Transparenz (z. B. PNG) auf Weiß
  ctx.fillRect(0, 0, tw, th);
  ctx.imageSmoothingQuality = 'high';
  ctx.drawImage(source, 0, 0, tw, th);
  bmp.close();
  const id = ctx.getImageData(0, 0, tw, th);
  return { data: new Uint8Array(id.data.buffer), width: tw, height: th };
}

/**
 * Höchste Qualität suchen, bei der die Datei unter maxBytes bleibt.
 * encodeAt(q) liefert die Bytes für Qualität q.
 */
async function fitToSize(encodeAt, qMax, maxBytes, qMin) {
  let best = await encodeAt(qMax);
  if (best.length <= maxBytes) return { bytes: best, quality: qMax, fitted: true };
  let lo = qMin;
  let hi = qMax - 1;
  let found = null;
  let foundQ = qMin;
  let smallest = best;
  let smallestQ = qMax;
  while (lo <= hi) {
    const mid = Math.floor((lo + hi) / 2);
    const out = await encodeAt(mid);
    if (out.length < smallest.length) { smallest = out; smallestQ = mid; }
    if (out.length <= maxBytes) {
      found = out;
      foundQ = mid;
      lo = mid + 1;
    } else {
      hi = mid - 1;
    }
  }
  if (found) return { bytes: found, quality: foundQ, fitted: true };
  return { bytes: smallest, quality: smallestQ, fitted: false };
}

// ---------------------------------------------------------------------------

async function processJob(job) {
  const { file, settings: s } = job;
  const input = new Uint8Array(await file.arrayBuffer());
  const jpegIn = isJpeg(input);
  const keep = (s.keepIcc ? KEEP_ICC : 0) | (s.keepExif ? KEEP_EXIF : 0) | (s.keepExif ? KEEP_OTHER : 0);
  const lossless = s.mode === 'lossless';
  const notes = [];

  // ---- Verlustfreie Wege (nur für JPG-Eingaben) ----
  if (lossless && jpegIn) {
    let jpg = await jpegLossless(input, keep);
    if (!s.keepExif) {
      const o = readOrientation(input);
      if (o !== 1) jpg = withOrientation(jpg, o);
    }
    if (s.format === 'jpg') {
      if (input.length <= jpg.length && s.keepExif && s.keepIcc) {
        notes.push('Original war bereits optimal');
        return { bytes: input, ext: 'jpg', mime: 'image/jpeg', notes };
      }
      return { bytes: jpg, ext: 'jpg', mime: 'image/jpeg', notes };
    }
    const jxl = await jxlTranscode(jpg, s.effort);
    notes.push('als JPG wiederherstellbar');
    return { bytes: jxl, ext: 'jxl', mime: 'image/jxl', notes };
  }

  // ---- Pixelbasierte Wege ----
  const maxEdge = lossless ? 0 : s.maxEdge;
  const img = await decode(file, maxEdge);
  if (lossless && !jpegIn) notes.push(s.format === 'jpg' ? 'kein JPG – mit Qualität 95 umgewandelt' : 'kein JPG – pixelgenau umgewandelt');
  if (maxEdge && img.width * img.height > 0) notes.push(`${img.width}×${img.height}`);

  if (s.format === 'jpg') {
    if (lossless) {
      // Keine JPG-Quelle: so nah wie möglich am Original (Qualität 95, 4:4:4)
      const bytes = await jpegEncode(img, 95, true);
      return { bytes, ext: 'jpg', mime: 'image/jpeg', notes };
    }
    const enc = (q) => jpegEncode(img, q, s.subsample444);
    if (s.maxKB > 0) {
      const r = await fitToSize(enc, s.quality, s.maxKB * 1024, 5);
      notes.push(r.fitted ? `Qualität ${r.quality}` : 'Zielgröße nicht erreichbar');
      return { bytes: r.bytes, ext: 'jpg', mime: 'image/jpeg', notes };
    }
    return { bytes: await enc(s.quality), ext: 'jpg', mime: 'image/jpeg', notes };
  }

  // JPEG XL
  if (lossless) {
    const bytes = await jxlEncode(img, 100, s.effort, true);
    return { bytes, ext: 'jxl', mime: 'image/jxl', notes };
  }
  const enc = (q) => jxlEncode(img, q, s.effort, false);
  if (s.maxKB > 0) {
    const r = await fitToSize(enc, s.quality, s.maxKB * 1024, 1);
    notes.push(r.fitted ? `Qualität ${r.quality}` : 'Zielgröße nicht erreichbar');
    return { bytes: r.bytes, ext: 'jxl', mime: 'image/jxl', notes };
  }
  return { bytes: await enc(s.quality), ext: 'jxl', mime: 'image/jxl', notes };
}

self.onmessage = async (e) => {
  const job = e.data;
  try {
    const r = await processJob(job);
    self.postMessage({ id: job.id, ok: true, ...r }, [r.bytes.buffer]);
  } catch (err) {
    let msg = err && err.message ? err.message : String(err);
    if (/decode|InvalidState|source image/i.test(msg)) {
      msg = 'Dieses Bildformat kann der Browser nicht öffnen';
    }
    self.postMessage({ id: job.id, ok: false, error: msg });
  }
};
