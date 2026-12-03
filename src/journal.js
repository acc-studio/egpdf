// Persistent local Reading Journal (bookmarks, multi-color highlights with
// quoted passages, notes, and last-read page progress). Stored strictly on the
// device in localStorage under `egpdf.journal.v1`.

const STORAGE_KEY = 'egpdf.journal.v1';
const MAX_BOOKS = 200;

function loadStore() {
  try {
    const raw = localStorage.getItem(STORAGE_KEY);
    const parsed = raw ? JSON.parse(raw) : null;
    return parsed && typeof parsed === 'object' ? parsed : {};
  } catch { return {}; }
}

function saveStore(store) {
  try {
    const entries = Object.entries(store);
    if (entries.length > MAX_BOOKS) {
      entries.sort((a, b) => (b[1].updatedAt || 0) - (a[1].updatedAt || 0));
      store = Object.fromEntries(entries.slice(0, MAX_BOOKS));
    }
    localStorage.setItem(STORAGE_KEY, JSON.stringify(store));
  } catch { /* storage unavailable or full */ }
}

export function docKey(pathOrSource, title = '', numPages = 0) {
  if (pathOrSource) return `path:${pathOrSource}`;
  const clean = String(title || 'untitled').replace(/\.(pdf|epub|udf)$/i, '').trim().toLowerCase();
  return `title:${clean}:${numPages || 0}`;
}

function ensureRecord(store, key, meta = {}) {
  if (!store[key]) {
    store[key] = {
      key,
      title: meta.title || '',
      author: meta.author || '',
      numPages: meta.numPages || 0,
      lastPage: 1,
      updatedAt: Date.now(),
      bookmarks: [],
      highlights: [],
      notes: [],
    };
  }
  const rec = store[key];
  if (meta.title) rec.title = meta.title;
  if (meta.author) rec.author = meta.author;
  if (meta.numPages) rec.numPages = meta.numPages;
  rec.updatedAt = Date.now();
  return rec;
}

export function getRecord(key) {
  if (!key) return null;
  return loadStore()[key] || null;
}

export function getAllProgress() {
  const store = loadStore();
  const out = {};
  for (const [k, rec] of Object.entries(store)) {
    if (!rec || !rec.numPages) continue;
    const last = Math.min(rec.numPages, Math.max(1, rec.lastPage || 1));
    out[k] = {
      lastPage: last,
      numPages: rec.numPages,
      pct: Math.round((last / rec.numPages) * 100),
      bookmarks: rec.bookmarks?.length || 0,
      highlights: rec.highlights?.length || 0,
      notes: rec.notes?.length || 0,
    };
  }
  return out;
}

export function saveProgress(key, { title, author, page, numPages }) {
  if (!key || !page) return;
  const store = loadStore();
  const rec = ensureRecord(store, key, { title, author, numPages });
  rec.lastPage = page;
  saveStore(store);
}

export function isBookmarked(key, page) {
  const rec = getRecord(key);
  return !!rec?.bookmarks?.some((b) => b.page === page);
}

export function toggleBookmark(key, page, chapter = '', meta = {}) {
  if (!key || !page) return { bookmarked: false, bookmarks: [] };
  const store = loadStore();
  const rec = ensureRecord(store, key, meta);
  const idx = rec.bookmarks.findIndex((b) => b.page === page);
  let bookmarked;
  if (idx >= 0) {
    rec.bookmarks.splice(idx, 1);
    bookmarked = false;
  } else {
    rec.bookmarks.push({ page, chapter: chapter || '', createdAt: Date.now() });
    rec.bookmarks.sort((a, b) => a.page - b.page);
    bookmarked = true;
  }
  saveStore(store);
  return { bookmarked, bookmarks: rec.bookmarks };
}

export function addHighlight(key, entry, meta = {}) {
  if (!key) return null;
  const store = loadStore();
  const rec = ensureRecord(store, key, meta);
  const item = {
    id: entry.id || `hl_${Date.now()}_${Math.random().toString(36).slice(2, 7)}`,
    page: entry.page,
    color: entry.color || 'yellow',
    quote: entry.quote || '',
    note: entry.note || '',
    rects: entry.rects || [],
    chapter: entry.chapter || '',
    createdAt: entry.createdAt || Date.now(),
  };
  rec.highlights.push(item);
  saveStore(store);
  return item;
}

export function updateHighlight(key, id, patch) {
  if (!key || !id) return null;
  const store = loadStore();
  const rec = store[key];
  if (!rec) return null;
  const item = rec.highlights.find((h) => h.id === id);
  if (!item) return null;
  Object.assign(item, patch);
  rec.updatedAt = Date.now();
  saveStore(store);
  return item;
}

export function removeHighlight(key, id) {
  if (!key || !id) return false;
  const store = loadStore();
  const rec = store[key];
  if (!rec) return false;
  const idx = rec.highlights.findIndex((h) => h.id === id);
  if (idx < 0) return false;
  rec.highlights.splice(idx, 1);
  rec.updatedAt = Date.now();
  saveStore(store);
  return true;
}

export function addNote(key, entry, meta = {}) {
  if (!key) return null;
  const store = loadStore();
  const rec = ensureRecord(store, key, meta);
  const item = {
    id: entry.id || `nt_${Date.now()}_${Math.random().toString(36).slice(2, 7)}`,
    page: entry.page,
    x: entry.x ?? 60,
    yTop: entry.yTop ?? 560,
    text: entry.text || '',
    quote: entry.quote || '',
    author: entry.author || '',
    chapter: entry.chapter || '',
    createdAt: entry.createdAt || Date.now(),
  };
  rec.notes.push(item);
  saveStore(store);
  return item;
}

export function updateNote(key, id, patch) {
  if (!key || !id) return null;
  const store = loadStore();
  const rec = store[key];
  if (!rec) return null;
  const item = rec.notes.find((n) => n.id === id);
  if (!item) return null;
  Object.assign(item, patch);
  rec.updatedAt = Date.now();
  saveStore(store);
  return item;
}

export function removeNote(key, id) {
  if (!key || !id) return false;
  const store = loadStore();
  const rec = store[key];
  if (!rec) return false;
  const idx = rec.notes.findIndex((n) => n.id === id);
  if (idx < 0) return false;
  rec.notes.splice(idx, 1);
  rec.updatedAt = Date.now();
  saveStore(store);
  return true;
}

export function exportMarkdown(title, author, record) {
  const lines = [`# ${title || record?.title || 'Book Notes'}`];
  if (author || record?.author) lines.push(`*by ${author || record.author}*`);
  lines.push('');

  const bookmarks = [...(record?.bookmarks || [])].sort((a, b) => a.page - b.page);
  if (bookmarks.length) {
    lines.push('## Bookmarks');
    for (const b of bookmarks) {
      lines.push(`- Page ${b.page}${b.chapter ? ` — ${b.chapter}` : ''}`);
    }
    lines.push('');
  }

  const items = [
    ...(record?.highlights || []).map((h) => ({ kind: 'highlight', ...h })),
    ...(record?.notes || []).map((n) => ({ kind: 'note', ...n })),
  ].sort((a, b) => (a.page - b.page) || (a.createdAt - b.createdAt));

  if (items.length) {
    lines.push('## Highlights & Notes');
    for (const it of items) {
      const loc = `Page ${it.page}${it.chapter ? ` · ${it.chapter}` : ''}`;
      if (it.kind === 'highlight') {
        lines.push(`- **${loc}** (${it.color || 'yellow'})`);
        if (it.quote) lines.push(`  > ${it.quote}`);
        if (it.note) lines.push(`  - Note: ${it.note}`);
      } else {
        lines.push(`- **${loc}** (Note)`);
        if (it.quote) lines.push(`  > ${it.quote}`);
        if (it.text) lines.push(`  - ${it.text}`);
      }
    }
    lines.push('');
  }
  return lines.join('\n');
}
