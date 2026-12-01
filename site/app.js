import { makeZip } from './zip.js';

const $ = (sel) => document.querySelector(sel);

// ---------------------------------------------------------------------------
// Voreinstellungen

const PRESETS = {
  lossless: { format: 'jpg', mode: 'lossless' },
  email: { format: 'jpg', mode: 'lossy', quality: 80, maxEdge: 2048, maxKB: 0 },
  small: { format: 'jpg', mode: 'lossy', quality: 68, maxEdge: 1280, maxKB: 0 },
  'jxl-lossless': { format: 'jxl', mode: 'lossless', effort: 7 },
  'jxl-small': { format: 'jxl', mode: 'lossy', quality: 60, maxEdge: 2048, maxKB: 0, effort: 7 },
};
const DEFAULTS = {
  format: 'jpg', mode: 'lossy', quality: 80, maxEdge: 2048, maxKB: 0, effort: 7,
  keepIcc: true, keepExif: false, subsample444: false,
};

const STORE_KEY = 'jpgmini-settings-v1';

function loadStored() {
  try {
    return JSON.parse(localStorage.getItem(STORE_KEY)) || {};
  } catch {
    return {};
  }
}
function store(obj) {
  try {
    localStorage.setItem(STORE_KEY, JSON.stringify(obj));
  } catch { /* privat/blockiert – egal */ }
}

const stored = loadStored();
let preset = stored.preset in PRESETS || stored.preset === 'custom' ? stored.preset : 'email';
let settings = { ...DEFAULTS, ...(stored.settings || {}) };
if (preset !== 'custom') Object.assign(settings, PRESETS[preset]);

function readControls() {
  return {
    format: document.querySelector('input[name=format]:checked').value,
    mode: document.querySelector('input[name=mode]:checked').value,
    quality: +$('#quality').value,
    maxEdge: +$('#maxEdge').value,
    maxKB: +$('#maxKB').value,
    effort: +$('#effort').value,
    keepIcc: $('#keepIcc').checked,
    keepExif: $('#keepExif').checked,
    subsample444: $('#sub444').checked,
  };
}

function writeControls() {
  document.querySelector(`input[name=preset][value="${preset}"]`).checked = true;
  document.querySelector(`input[name=format][value="${settings.format}"]`).checked = true;
  document.querySelector(`input[name=mode][value="${settings.mode}"]`).checked = true;
  $('#quality').value = settings.quality;
  $('#qualityOut').textContent = settings.quality;
  $('#maxEdge').value = String(settings.maxEdge);
  $('#maxKB').value = String(settings.maxKB);
  $('#effort').value = String(settings.effort);
  $('#keepIcc').checked = settings.keepIcc;
  $('#keepExif').checked = settings.keepExif;
  $('#sub444').checked = settings.subsample444;
  updateVisibility();
}

function updateVisibility() {
  const lossy = settings.mode === 'lossy';
  const jxl = settings.format === 'jxl';
  document.querySelectorAll('.lossy-only').forEach((el) => el.classList.toggle('off', !lossy));
  document.querySelectorAll('.jxl-only').forEach((el) => el.classList.toggle('off', !jxl));
  document.querySelectorAll('.jpg-lossy-only').forEach((el) => el.classList.toggle('off', jxl || !lossy));
  $('#losslessNote').hidden = lossy;
  $('#jxlWarn').hidden = !jxl;
}

function settingsChanged() {
  store({ preset, settings });
  updateVisibility();
  scheduleReprocess();
}

document.querySelectorAll('input[name=preset]').forEach((el) =>
  el.addEventListener('change', () => {
    preset = el.value;
    if (preset === 'custom') {
      $('#advanced').open = true;
    } else {
      settings = { ...settings, ...PRESETS[preset] };
      writeControls();
    }
    settingsChanged();
  }));

$('#advanced').addEventListener('input', (e) => {
  settings = readControls();
  $('#qualityOut').textContent = settings.quality;
  // Wer Details ändert, verlässt die Voreinstellung
  if (preset !== 'custom') {
    preset = 'custom';
    document.querySelector('input[name=preset][value=custom]').checked = true;
  }
  // Die Qualität erst beim Loslassen neu berechnen
  if (e.target.id === 'quality' && e.type === 'input') {
    store({ preset, settings });
    return;
  }
  settingsChanged();
});
$('#quality').addEventListener('change', settingsChanged);

writeControls();

// ---------------------------------------------------------------------------
// Worker-Pool

const POOL_SIZE = Math.max(1, Math.min(4, (navigator.hardwareConcurrency || 2) - 1));
let workers = [];
let nextJobId = 1;
const pending = new Map(); // jobId -> {item, worker}
const queue = [];

function makeWorker() {
  const w = new Worker(new URL('./worker.js', import.meta.url), { type: 'module' });
  w.busy = false;
  w.onmessage = (e) => onResult(w, e.data);
  w.onerror = (e) => {
    e.preventDefault();
    for (const [id, p] of pending) {
      if (p.worker === w) {
        pending.delete(id);
        finishItem(p.item, { ok: false, error: 'Interner Fehler (evtl. zu wenig Speicher)' });
      }
    }
    workers = workers.filter((x) => x !== w);
    w.terminate();
    workers.push(makeWorker());
    pump();
  };
  return w;
}

function resetPool() {
  for (const w of workers) w.terminate();
  workers = [];
  pending.clear();
  queue.length = 0;
  for (let i = 0; i < POOL_SIZE; i++) workers.push(makeWorker());
}
resetPool();

function pump() {
  for (const w of workers) {
    if (w.busy || !queue.length) continue;
    const item = queue.shift();
    const id = nextJobId++;
    w.busy = true;
    pending.set(id, { item, worker: w });
    item.state = 'work';
    renderItem(item);
    w.postMessage({ id, file: item.file, settings: { ...item.settings } });
  }
  updateSummary();
}

function onResult(w, msg) {
  w.busy = false;
  const p = pending.get(msg.id);
  pending.delete(msg.id);
  if (p) finishItem(p.item, msg);
  pump();
}

// ---------------------------------------------------------------------------
// Dateiliste

/** @type {Array<any>} */
let items = [];

function addFiles(fileList) {
  const files = [...fileList].filter((f) => f.type.startsWith('image/') || /\.(jpe?g|png|webp|avif|heic|heif)$/i.test(f.name));
  if (!files.length) return;
  $('#results').hidden = false;
  for (const file of files) {
    const item = {
      file,
      thumb: URL.createObjectURL(file),
      state: 'wait',
      settings: { ...settings },
      result: null,
      el: null,
    };
    items.push(item);
    $('#list').append(createRow(item));
    queue.push(item);
  }
  pump();
}

function scheduleReprocess() {
  clearTimeout(scheduleReprocess.t);
  scheduleReprocess.t = setTimeout(() => {
    if (!items.length) return;
    resetPool();
    for (const item of items) {
      item.settings = { ...settings };
      if (item.result?.url) URL.revokeObjectURL(item.result.url);
      item.result = null;
      item.state = 'wait';
      renderItem(item);
      queue.push(item);
    }
    pump();
  }, 250);
}

function finishItem(item, msg) {
  if (msg.ok) {
    const blob = new Blob([msg.bytes], { type: msg.mime });
    item.result = {
      bytes: msg.bytes,
      size: blob.size,
      ext: msg.ext,
      mime: msg.mime,
      notes: msg.notes || [],
      url: URL.createObjectURL(blob),
      name: outName(item.file.name, msg.ext),
    };
    item.state = 'done';
  } else {
    item.state = 'error';
    item.error = msg.error;
  }
  renderItem(item);
  updateSummary();
}

function outName(name, ext) {
  const base = name.replace(/\.[^.]+$/, '') || 'bild';
  return `${base}.${ext}`;
}

function createRow(item) {
  const li = document.createElement('li');
  li.className = 'row';
  li.innerHTML = `
    <button class="thumb" title="Ergebnis ansehen"><img alt="" loading="lazy"></button>
    <div class="info">
      <div class="name"></div>
      <div class="sizes"></div>
      <div class="notes"></div>
    </div>
    <div class="row-actions">
      <span class="badge"></span>
      <a class="btn small dl" hidden>Laden</a>
      <button class="btn ghost small rm" aria-label="Entfernen">✕</button>
    </div>`;
  li.querySelector('img').src = item.thumb;
  li.querySelector('.name').textContent = item.file.name;
  li.querySelector('.thumb').addEventListener('click', () => openViewer(item));
  li.querySelector('.rm').addEventListener('click', () => removeItem(item));
  item.el = li;
  renderItem(item);
  return li;
}

function renderItem(item) {
  const li = item.el;
  if (!li) return;
  const sizes = li.querySelector('.sizes');
  const badge = li.querySelector('.badge');
  const notes = li.querySelector('.notes');
  const dl = li.querySelector('.dl');
  li.classList.toggle('working', item.state === 'work');
  notes.textContent = '';
  dl.hidden = true;
  badge.className = 'badge';
  if (item.state === 'wait' || item.state === 'work') {
    sizes.textContent = fmt(item.file.size);
    badge.textContent = item.state === 'work' ? 'wird komprimiert…' : 'wartet';
    badge.classList.add('muted');
  } else if (item.state === 'error') {
    sizes.textContent = fmt(item.file.size);
    badge.textContent = 'Fehler';
    badge.classList.add('bad');
    notes.textContent = item.error;
  } else {
    const r = item.result;
    const pct = (1 - r.size / item.file.size) * 100;
    sizes.innerHTML = `${fmt(item.file.size)} → <b>${fmt(r.size)}</b>`;
    badge.textContent = pct >= 0 ? `−${pct.toFixed(pct < 10 ? 1 : 0)} %` : `+${(-pct).toFixed(1)} %`;
    badge.classList.add(pct > 0 ? 'good' : 'bad');
    notes.textContent = r.notes.join(' · ');
    dl.hidden = false;
    dl.href = r.url;
    dl.download = r.name;
  }
}

function removeItem(item) {
  items = items.filter((x) => x !== item);
  const qi = queue.indexOf(item);
  if (qi >= 0) queue.splice(qi, 1);
  item.el.remove();
  URL.revokeObjectURL(item.thumb);
  if (item.result?.url) URL.revokeObjectURL(item.result.url);
  if (!items.length) $('#results').hidden = true;
  updateSummary();
}

$('#clearBtn').addEventListener('click', () => {
  for (const item of [...items]) removeItem(item);
  resetPool();
});

// ---------------------------------------------------------------------------
// Zusammenfassung, ZIP, Teilen

function fmt(bytes) {
  if (bytes < 1024) return `${bytes} B`;
  if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(0)} KB`;
  return `${(bytes / 1024 / 1024).toFixed(bytes < 10 * 1024 * 1024 ? 2 : 1).replace('.', ',')} MB`;
}

function updateSummary() {
  const done = items.filter((i) => i.state === 'done');
  const busy = items.some((i) => i.state === 'wait' || i.state === 'work');
  const before = done.reduce((s, i) => s + i.file.size, 0);
  const after = done.reduce((s, i) => s + i.result.size, 0);
  $('#sumBefore').textContent = fmt(before);
  $('#sumAfter').textContent = fmt(after);
  $('#sumSaved').textContent = before ? `(−${Math.max(0, (1 - after / before) * 100).toFixed(0)} %)` : '';
  $('#zipBtn').disabled = busy || !done.length;
  $('#shareBtn').disabled = busy || !done.length;

  const hint = $('#mailHint');
  hint.className = 'hint';
  if (busy) {
    const n = items.filter((i) => i.state === 'done' || i.state === 'error').length;
    hint.textContent = `${n} von ${items.length} fertig…`;
  } else if (!done.length) {
    hint.textContent = '';
  } else {
    const mb = after / 1024 / 1024;
    if (mb <= 15) {
      hint.textContent = `${done.length} ${done.length === 1 ? 'Bild passt' : 'Bilder passen'} in eine E-Mail.`;
      hint.classList.add('ok');
    } else if (mb <= 25) {
      hint.textContent = 'Knapp: Viele Anbieter lehnen E-Mails über 20–25 MB ab. Lieber auf zwei Mails aufteilen oder stärker komprimieren.';
      hint.classList.add('warn-text');
    } else {
      hint.textContent = `Zu groß für eine E-Mail. Auf ${Math.ceil(mb / 15)} Mails aufteilen oder stärker komprimieren.`;
      hint.classList.add('bad-text');
    }
  }
}

function doneFiles() {
  const used = new Set();
  return items.filter((i) => i.state === 'done').map((i) => {
    let name = i.result.name;
    let n = 2;
    while (used.has(name.toLowerCase())) name = i.result.name.replace(/(\.[^.]+)$/, `-${n++}$1`);
    used.add(name.toLowerCase());
    return { name, bytes: i.result.bytes, mime: i.result.mime };
  });
}

$('#zipBtn').addEventListener('click', () => {
  const files = doneFiles();
  if (files.length === 1) {
    download(new Blob([files[0].bytes], { type: files[0].mime }), files[0].name);
    return;
  }
  download(makeZip(files), 'jpgmini-bilder.zip');
});

function download(blob, name) {
  const a = document.createElement('a');
  a.href = URL.createObjectURL(blob);
  a.download = name;
  document.body.append(a);
  a.click();
  a.remove();
  setTimeout(() => URL.revokeObjectURL(a.href), 60_000);
}

// Auf Handys: direkt an die Mail-App übergeben
const canShareFiles = (() => {
  try {
    return !!navigator.canShare &&
      navigator.canShare({ files: [new File([new Uint8Array(1)], 'a.jpg', { type: 'image/jpeg' })] });
  } catch {
    return false;
  }
})();
if (canShareFiles) $('#shareBtn').hidden = false;
$('#shareBtn').addEventListener('click', async () => {
  const files = doneFiles().map((f) => new File([f.bytes], f.name, { type: f.mime }));
  try {
    await navigator.share({ files });
  } catch (err) {
    if (err.name !== 'AbortError') alert('Teilen ist fehlgeschlagen: ' + err.message);
  }
});

// ---------------------------------------------------------------------------
// Dateien annehmen

const drop = $('#drop');
const input = $('#fileInput');
drop.addEventListener('click', () => input.click());
drop.addEventListener('keydown', (e) => {
  if (e.key === 'Enter' || e.key === ' ') {
    e.preventDefault();
    input.click();
  }
});
input.addEventListener('change', () => {
  addFiles(input.files);
  input.value = '';
});
['dragenter', 'dragover'].forEach((t) => document.addEventListener(t, (e) => {
  e.preventDefault();
  drop.classList.add('over');
}));
['dragleave', 'drop'].forEach((t) => document.addEventListener(t, (e) => {
  e.preventDefault();
  if (t === 'drop' || e.relatedTarget === null) drop.classList.remove('over');
}));
document.addEventListener('drop', (e) => addFiles(e.dataTransfer.files));
document.addEventListener('paste', (e) => {
  const files = [...(e.clipboardData?.files || [])];
  if (files.length) addFiles(files);
});

// ---------------------------------------------------------------------------
// Vergleichsansicht

const viewer = $('#viewer');
let viewerItem = null;
function openViewer(item) {
  viewerItem = item;
  const img = $('#viewerImg');
  const msg = $('#viewerMsg');
  msg.hidden = true;
  img.hidden = false;
  $('#viewerTitle').textContent = item.result
    ? `${item.result.name} · ${fmt(item.result.size)}`
    : item.file.name;
  img.onerror = () => {
    if (img.src === item.result?.url) {
      img.hidden = true;
      msg.hidden = false;
      msg.textContent = 'Dein Browser kann JPEG XL nicht anzeigen. Die Datei ist trotzdem in Ordnung. Zum Ansehen z. B. Safari verwenden.';
    }
  };
  img.src = item.result?.url || item.thumb;
  viewer.showModal();
}
function showOriginal(on) {
  if (!viewerItem) return;
  const img = $('#viewerImg');
  img.hidden = false;
  $('#viewerMsg').hidden = true;
  img.src = on || !viewerItem.result ? viewerItem.thumb : viewerItem.result.url;
}
const hold = $('#holdOrig');
hold.addEventListener('pointerdown', () => showOriginal(true));
['pointerup', 'pointerleave', 'pointercancel'].forEach((t) => hold.addEventListener(t, () => showOriginal(false)));
$('#closeViewer').addEventListener('click', () => viewer.close());
viewer.addEventListener('click', (e) => {
  if (e.target === viewer) viewer.close();
});
