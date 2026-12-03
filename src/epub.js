// EPUB (2 & 3) reader: parses container.xml, OPF metadata/manifest/spine,
// cover image, TOC (EPUB 3 nav or EPUB 2 toc.ncx), and XHTML chapters, then
// lays the book out cleanly into a real PDF (pdf-lib + bundled Liberation/Noto
// fonts) so viewing, Book Read View, search, selection, highlights, notes,
// bookmarks, and printing work identically across desktop, web, and Android.
import { PDFDocument, rgb } from 'pdf-lib';
import fontkit from '@pdf-lib/fontkit';

// ---------------------------------------------------------------- zip helpers

const u32 = (b, o) => (b[o] | (b[o + 1] << 8) | (b[o + 2] << 16) | (b[o + 3] << 24)) >>> 0;
const u16 = (b, o) => b[o] | (b[o + 1] << 8);

function zipEntries(b) {
  let eocd = -1;
  for (let i = b.length - 22; i >= Math.max(0, b.length - 66000); i--) {
    if (u32(b, i) === 0x06054b50) { eocd = i; break; }
  }
  if (eocd < 0) return [];
  const count = u16(b, eocd + 10);
  let p = u32(b, eocd + 16);
  const out = [];
  for (let k = 0; k < count && p + 46 <= b.length && u32(b, p) === 0x02014b50; k++) {
    const nameLen = u16(b, p + 28), extraLen = u16(b, p + 30), commentLen = u16(b, p + 32);
    out.push({
      name: new TextDecoder().decode(b.subarray(p + 46, p + 46 + nameLen)),
      method: u16(b, p + 10),
      compSize: u32(b, p + 20),
      size: u32(b, p + 24),
      local: u32(b, p + 42),
    });
    p += 46 + nameLen + extraLen + commentLen;
  }
  return out;
}

async function readZipEntry(b, entries, targetName) {
  const norm = (s) => s.replace(/\\/g, '/').replace(/^\/+/, '');
  const want = norm(targetName);
  let e = entries.find((x) => norm(x.name) === want);
  if (!e) {
    const low = want.toLowerCase();
    e = entries.find((x) => norm(x.name).toLowerCase() === low);
  }
  if (!e) return null;
  const start = e.local + 30 + u16(b, e.local + 26) + u16(b, e.local + 28);
  const len = e.compSize || e.size;
  const raw = b.subarray(start, start + len);
  if (e.method === 0) return raw;
  if (e.method !== 8) throw new Error(`unsupported zip compression (${e.method})`);
  const stream = new Blob([raw]).stream().pipeThrough(new DecompressionStream('deflate-raw'));
  return new Uint8Array(await new Response(stream).arrayBuffer());
}

export function isEpub(bytes) {
  if (!bytes || bytes.length < 30) return false;
  if (bytes[0] !== 0x50 || bytes[1] !== 0x4b || bytes[2] !== 0x03 || bytes[3] !== 0x04) return false;
  const entries = zipEntries(bytes);
  if (entries.some((e) => e.name === 'META-INF/container.xml')) return true;
  const mime = entries.find((e) => e.name === 'mimetype');
  if (!mime) return false;
  try {
    const start = mime.local + 30 + u16(bytes, mime.local + 26) + u16(bytes, mime.local + 28);
    const txt = new TextDecoder().decode(bytes.subarray(start, start + (mime.compSize || mime.size)));
    return txt.includes('application/epub+zip');
  } catch { return false; }
}

function resolvePath(baseDir, href) {
  const clean = String(href || '').split('#')[0].split('?')[0];
  let decoded = clean;
  try { decoded = decodeURIComponent(clean); } catch {}
  const joined = baseDir && !decoded.startsWith('/') ? `${baseDir}/${decoded}` : decoded;
  const parts = [];
  for (const seg of joined.replace(/\\/g, '/').split('/')) {
    if (!seg || seg === '.') continue;
    if (seg === '..') parts.pop();
    else parts.push(seg);
  }
  return parts.join('/');
}

function dirOf(path) {
  const i = path.lastIndexOf('/');
  return i >= 0 ? path.slice(0, i) : '';
}

// ---------------------------------------------------------------- XML / XHTML

function parseXml(bytes, preferHtml = false) {
  const text = new TextDecoder('utf-8').decode(bytes);
  const parser = new DOMParser();
  const mime = preferHtml ? 'text/html' : 'application/xml';
  let doc = parser.parseFromString(text, mime);
  if (!preferHtml && doc.querySelector('parsererror')) {
    doc = parser.parseFromString(text, 'text/html');
  }
  return doc;
}

function textOf(el) {
  return (el?.textContent || '').replace(/\s+/g, ' ').trim();
}

function findFirstByTag(root, localName) {
  const low = localName.toLowerCase();
  for (const el of root.getElementsByTagName('*')) {
    const ln = (el.localName || el.tagName || '').toLowerCase();
    if (ln === low) return el;
  }
  return null;
}

function findAllByTag(root, localName) {
  const low = localName.toLowerCase();
  const out = [];
  for (const el of root.getElementsByTagName('*')) {
    const ln = (el.localName || el.tagName || '').toLowerCase();
    if (ln === low) out.push(el);
  }
  return out;
}

// ---------------------------------------------------------------- fonts

const FACES = {
  serif: ['LiberationSerif-Regular.ttf', 'LiberationSerif-Bold.ttf', 'LiberationSerif-Italic.ttf', 'LiberationSerif-BoldItalic.ttf'],
  sans: ['LiberationSans-Regular.ttf', 'LiberationSans-Bold.ttf', 'LiberationSans-Italic.ttf', 'LiberationSans-BoldItalic.ttf'],
  mono: ['LiberationMono-Regular.ttf', 'LiberationMono-Regular.ttf', 'LiberationMono-Regular.ttf', 'LiberationMono-Regular.ttf'],
};

function faceFile(family, bold, italic) {
  const set = family === 'mono' ? FACES.mono : family === 'sans' ? FACES.sans : FACES.serif;
  return set[(bold ? 1 : 0) + (italic ? 2 : 0)];
}

const ARABIC_RE = /[\u0600-\u06FF\u0750-\u077F\u08A0-\u08FF]/;

function sanitizeForPdf(s) {
  // Replace control characters / zero-width chars that fonts may lack
  return String(s || '')
    .replace(/[\u0000-\u0008\u000B\u000C\u000E-\u001F\u007F\u200B-\u200D\uFEFF]/g, '')
    .replace(/[\u2018\u2019]/g, "'")
    .replace(/[\u201C\u201D]/g, '"')
    .replace(/\u2026/g, '...')
    .replace(/\u00A0/g, ' ');
}

function toBase64(bytes) {
  let s = '';
  const CH = 0x8000;
  for (let i = 0; i < bytes.length; i += CH) s += String.fromCharCode.apply(null, bytes.subarray(i, i + CH));
  return btoa(s);
}

async function normalizeImageForPdf(bytes, mime = '') {
  if (!bytes || bytes.length < 8) return null;
  if (bytes[0] === 0x89 && bytes[1] === 0x50 && bytes[2] === 0x4e && bytes[3] === 0x47) {
    return { bytes, kind: 'png', mime: 'image/png' };
  }
  if (bytes[0] === 0xff && bytes[1] === 0xd8) {
    return { bytes, kind: 'jpg', mime: 'image/jpeg' };
  }
  // Transcode WebP / GIF / SVG via browser canvas to PNG
  try {
    const type = mime || 'image/png';
    const blob = new Blob([bytes], { type });
    const url = URL.createObjectURL(blob);
    try {
      const img = new Image();
      img.src = url;
      await img.decode();
      const w = Math.min(1400, img.naturalWidth || 600);
      const h = Math.min(1800, Math.round(w * ((img.naturalHeight || 800) / Math.max(1, img.naturalWidth || 600))));
      const canvas = document.createElement('canvas');
      canvas.width = Math.max(1, w);
      canvas.height = Math.max(1, h);
      const ctx = canvas.getContext('2d');
      ctx.fillStyle = '#ffffff';
      ctx.fillRect(0, 0, canvas.width, canvas.height);
      ctx.drawImage(img, 0, 0, canvas.width, canvas.height);
      const pngBlob = await new Promise((res) => canvas.toBlob(res, 'image/png'));
      if (!pngBlob) return null;
      return { bytes: new Uint8Array(await pngBlob.arrayBuffer()), kind: 'png', mime: 'image/png' };
    } finally {
      URL.revokeObjectURL(url);
    }
  } catch {
    return null;
  }
}

// ---------------------------------------------------------------- TOC parser

function parseNavToc(navDoc, navBase) {
  const toc = [];
  const navs = findAllByTag(navDoc, 'nav');
  let tocNav = navs.find((n) => {
    const t = (n.getAttribute('epub:type') || n.getAttribute('type') || n.getAttribute('role') || '').toLowerCase();
    return t.includes('toc') || t.includes('doc-toc');
  }) || navs[0];
  if (!tocNav) return toc;

  const walkList = (listEl, level) => {
    for (const li of listEl.children) {
      if ((li.localName || li.tagName || '').toLowerCase() !== 'li') continue;
      let a = null;
      let subList = null;
      for (const ch of li.children) {
        const tag = (ch.localName || ch.tagName || '').toLowerCase();
        if (tag === 'a' || tag === 'span') { if (!a) a = ch; }
        else if (tag === 'ol' || tag === 'ul') subList = ch;
      }
      const title = textOf(a);
      const href = a?.getAttribute?.('href') || '';
      if (title && href) {
        toc.push({ title, path: resolvePath(navBase, href), level });
      }
      if (subList) walkList(subList, Math.min(3, level + 1));
    }
  };
  const rootList = findFirstByTag(tocNav, 'ol') || findFirstByTag(tocNav, 'ul');
  if (rootList) walkList(rootList, 0);
  return toc;
}

function parseNcxToc(ncxDoc, ncxBase) {
  const toc = [];
  const navMap = findFirstByTag(ncxDoc, 'navMap');
  if (!navMap) return toc;
  const walk = (parent, level) => {
    for (const ch of parent.children) {
      if ((ch.localName || ch.tagName || '').toLowerCase() !== 'navpoint') continue;
      const labelEl = findFirstByTag(ch, 'text');
      const contentEl = findFirstByTag(ch, 'content');
      const title = textOf(labelEl);
      const src = contentEl?.getAttribute('src') || '';
      if (title && src) {
        toc.push({ title, path: resolvePath(ncxBase, src), level });
      }
      walk(ch, Math.min(3, level + 1));
    }
  };
  walk(navMap, 0);
  return toc;
}

// ---------------------------------------------------------------- converter

/**
 * epubToPdf(bytes, loadFont, opts) → { bytes, meta, chapters, coverImage }
 */
export async function epubToPdf(bytes, loadFont, opts = {}) {
  const entries = zipEntries(bytes);
  const containerBytes = await readZipEntry(bytes, entries, 'META-INF/container.xml');
  if (!containerBytes) throw new Error('Invalid EPUB: missing container.xml');
  const containerDoc = parseXml(containerBytes);
  const rootfile = findFirstByTag(containerDoc, 'rootfile');
  const opfPath = rootfile?.getAttribute('full-path');
  if (!opfPath) throw new Error('Invalid EPUB: missing OPF rootfile');
  const opfBytes = await readZipEntry(bytes, entries, opfPath);
  if (!opfBytes) throw new Error(`Invalid EPUB: missing ${opfPath}`);
  const opfDir = dirOf(opfPath);
  const opfDoc = parseXml(opfBytes);

  // Metadata
  const titleEl = findFirstByTag(opfDoc, 'title');
  const creatorEl = findFirstByTag(opfDoc, 'creator');
  const langEl = findFirstByTag(opfDoc, 'language');
  const meta = {
    title: textOf(titleEl) || 'Untitled Book',
    author: textOf(creatorEl) || '',
    language: textOf(langEl) || '',
  };

  // Manifest
  const manifest = new Map();
  let navItem = null;
  let ncxItem = null;
  for (const item of findAllByTag(opfDoc, 'item')) {
    const id = item.getAttribute('id') || '';
    const href = item.getAttribute('href') || '';
    const mediaType = (item.getAttribute('media-type') || '').toLowerCase();
    const properties = (item.getAttribute('properties') || '').toLowerCase();
    const path = resolvePath(opfDir, href);
    const rec = { id, href, path, mediaType, properties };
    if (id) manifest.set(id, rec);
    if (properties.split(/\s+/).includes('nav')) navItem = rec;
    if (mediaType === 'application/x-dtbncx+xml' || id.toLowerCase() === 'ncx') ncxItem = rec;
  }

  // Spine
  const spineEl = findFirstByTag(opfDoc, 'spine');
  const spineItems = [];
  for (const ref of findAllByTag(opfDoc, 'itemref')) {
    const linear = (ref.getAttribute('linear') || 'yes').toLowerCase();
    if (linear === 'no') continue;
    const item = manifest.get(ref.getAttribute('idref') || '');
    if (item) spineItems.push(item);
  }
  if (!ncxItem && spineEl) {
    const tocId = spineEl.getAttribute('toc');
    if (tocId && manifest.has(tocId)) ncxItem = manifest.get(tocId);
  }

  // Cover discovery
  let coverItem = null;
  for (const rec of manifest.values()) {
    if (rec.properties.split(/\s+/).includes('cover-image') && rec.mediaType.startsWith('image/')) {
      coverItem = rec;
      break;
    }
  }
  if (!coverItem) {
    for (const m of findAllByTag(opfDoc, 'meta')) {
      if ((m.getAttribute('name') || '').toLowerCase() === 'cover') {
        const cand = manifest.get(m.getAttribute('content') || '');
        if (cand && cand.mediaType.startsWith('image/')) { coverItem = cand; break; }
      }
    }
  }
  if (!coverItem) {
    for (const rec of manifest.values()) {
      if (rec.mediaType.startsWith('image/') && /cover/i.test(rec.id + ' ' + rec.href)) {
        coverItem = rec;
        break;
      }
    }
  }

  // Parse TOC
  let rawToc = [];
  if (navItem) {
    const navBytes = await readZipEntry(bytes, entries, navItem.path);
    if (navBytes) rawToc = parseNavToc(parseXml(navBytes, true), dirOf(navItem.path));
  }
  if (!rawToc.length && ncxItem) {
    const ncxBytes = await readZipEntry(bytes, entries, ncxItem.path);
    if (ncxBytes) rawToc = parseNcxToc(parseXml(ncxBytes), dirOf(ncxItem.path));
  }

  // Typography & page geometry (6x9 trade book: 432 x 648 pt)
  const baseFamily = opts.fontFamily === 'sans' ? 'sans' : 'serif';
  const baseSize = Math.min(20, Math.max(9, Number(opts.fontSize) || 11.5));
  const lineMult = Math.min(1.8, Math.max(1.2, Number(opts.lineHeight) || 1.45));
  const pageW = 432;
  const pageH = 648;
  const M = { left: 36, right: 36, top: 38, bottom: 42 };
  const contentW = pageW - M.left - M.right;

  const doc = await PDFDocument.create();
  doc.registerFontkit(fontkit);
  doc.setTitle(meta.title);
  if (meta.author) doc.setAuthor(meta.author);
  doc.setProducer('egPDF (from EPUB)');

  const fontCache = new Map();
  async function getFont(family, bold = false, italic = false) {
    const file = family === 'arabic' ? 'NotoSansArabic-Regular.ttf' : faceFile(family, bold, italic);
    if (!fontCache.has(file)) {
      fontCache.set(file, doc.embedFont(new Uint8Array(await loadFont(file)), { subset: true }));
    }
    return fontCache.get(file);
  }

  const embeddedImgs = new Map();
  let coverImage = null;
  async function loadEmbeddedImage(path, mime = '') {
    if (embeddedImgs.has(path)) return embeddedImgs.get(path);
    const raw = await readZipEntry(bytes, entries, path);
    if (!raw) { embeddedImgs.set(path, null); return null; }
    const norm = await normalizeImageForPdf(raw, mime);
    if (!norm) { embeddedImgs.set(path, null); return null; }
    try {
      const emb = norm.kind === 'png' ? await doc.embedPng(norm.bytes) : await doc.embedJpg(norm.bytes);
      const out = { emb, rawBytes: norm.bytes, mime: norm.mime };
      embeddedImgs.set(path, out);
      return out;
    } catch {
      embeddedImgs.set(path, null);
      return null;
    }
  }

  // Fallback cover image from first spine item if OPF didn't name one
  if (!coverItem && spineItems.length) {
    const firstBytes = await readZipEntry(bytes, entries, spineItems[0].path);
    if (firstBytes) {
      const firstDoc = parseXml(firstBytes, true);
      const firstBase = dirOf(spineItems[0].path);
      const imgEl = findFirstByTag(firstDoc, 'img') || findFirstByTag(firstDoc, 'image');
      const src = imgEl?.getAttribute('src') || imgEl?.getAttribute('xlink:href') || imgEl?.getAttribute('href');
      if (src) {
        const p = resolvePath(firstBase, src);
        const raw = await readZipEntry(bytes, entries, p);
        if (raw && (firstDoc.body ? textOf(firstDoc.body).length < 120 : true)) {
          coverItem = { path: p, mediaType: '' };
        }
      }
    }
  }

  // ---- Page 1: Book Cover --------------------------------------------------
  const coverPage = doc.addPage([pageW, pageH]);
  let loadedCover = null;
  if (coverItem) {
    loadedCover = await loadEmbeddedImage(coverItem.path, coverItem.mediaType);
  }
  if (loadedCover) {
    const { emb, rawBytes, mime } = loadedCover;
    const scale = Math.min((pageW - 16) / emb.width, (pageH - 16) / emb.height);
    const dw = emb.width * scale;
    const dh = emb.height * scale;
    coverPage.drawImage(emb, {
      x: (pageW - dw) / 2,
      y: (pageH - dh) / 2,
      width: dw,
      height: dh,
    });
    coverImage = {
      base64: toBase64(rawBytes),
      mime,
    };
  } else {
    // Clean typographic cover
    coverPage.drawRectangle({ x: 0, y: 0, width: pageW, height: pageH, color: rgb(0.97, 0.96, 0.93) });
    coverPage.drawRectangle({ x: 24, y: 24, width: pageW - 48, height: pageH - 48, borderColor: rgb(0.75, 0.72, 0.66), borderWidth: 1 });
    const titleFont = await getFont(baseFamily, true, false);
    const authorFont = await getFont(baseFamily, false, true);
    const titleWords = sanitizeForPdf(meta.title).split(/\s+/).filter(Boolean);
    const titleLines = wrapSimpleWords(titleWords, titleFont, 22, contentW - 32);
    let ty = pageH * 0.62;
    for (const line of titleLines) {
      const w = safeWidth(titleFont, line, 22);
      coverPage.drawText(line, { x: (pageW - w) / 2, y: ty, size: 22, font: titleFont, color: rgb(0.12, 0.12, 0.14) });
      ty -= 30;
    }
    if (meta.author) {
      coverPage.drawLine({
        start: { x: pageW / 2 - 36, y: ty - 6 },
        end: { x: pageW / 2 + 36, y: ty - 6 },
        thickness: 1,
        color: rgb(0.55, 0.52, 0.48),
      });
      const authorLines = wrapSimpleWords(sanitizeForPdf(meta.author).split(/\s+/).filter(Boolean), authorFont, 13, contentW - 40);
      let ay = ty - 30;
      for (const line of authorLines) {
        const w = safeWidth(authorFont, line, 13);
        coverPage.drawText(line, { x: (pageW - w) / 2, y: ay, size: 13, font: authorFont, color: rgb(0.35, 0.35, 0.38) });
        ay -= 18;
      }
    }
  }

  // ---- Render Spine Chapters -----------------------------------------------
  let page = null;
  let curY = 0;
  let pageNum = 1; // page 1 is cover
  const footerFont = await getFont(baseFamily, false, false);

  function addTextPage() {
    page = doc.addPage([pageW, pageH]);
    pageNum++;
    curY = pageH - M.top;
    const numStr = String(pageNum);
    const nw = safeWidth(footerFont, numStr, 8.5);
    page.drawText(numStr, {
      x: (pageW - nw) / 2,
      y: 18,
      size: 8.5,
      font: footerFont,
      color: rgb(0.52, 0.52, 0.55),
    });
  }

  function ensureRoom(h) {
    if (!page || curY - h < M.bottom) addTextPage();
  }

  const spineStartPage = new Map(); // spine path -> first PDF page number
  const fallbackChapters = [];

  for (let sIdx = 0; sIdx < spineItems.length; sIdx++) {
    const item = spineItems[sIdx];
    const htmlBytes = await readZipEntry(bytes, entries, item.path);
    if (!htmlBytes) continue;
    const xhtml = parseXml(htmlBytes, true);
    const body = xhtml.body || xhtml.documentElement;
    if (!body) continue;

    // Skip standalone cover wrapper document (only cover image & < 20 chars text)
    if (sIdx === 0 && coverItem && textOf(body).length < 20 && findFirstByTag(body, 'img')) {
      spineStartPage.set(item.path, 1);
      continue;
    }

    addTextPage();
    spineStartPage.set(item.path, pageNum);
    const itemDir = dirOf(item.path);

    const blocks = [];
    collectBlocks(body, blocks, { bold: false, italic: false, mono: false });

    const firstHeading = blocks.find((b) => b.kind === 'heading' && b.text.trim());
    if (firstHeading) {
      fallbackChapters.push({ title: firstHeading.text.trim(), page: pageNum, level: 0 });
    } else if (!rawToc.length) {
      fallbackChapters.push({ title: `Section ${fallbackChapters.length + 1}`, page: pageNum, level: 0 });
    }

    for (const blk of blocks) {
      if (blk.kind === 'hr') {
        ensureRoom(16);
        curY -= 6;
        page.drawLine({
          start: { x: M.left + 40, y: curY },
          end: { x: pageW - M.right - 40, y: curY },
          thickness: 0.6,
          color: rgb(0.75, 0.75, 0.78),
        });
        curY -= 10;
        continue;
      }
      if (blk.kind === 'img') {
        const imgPath = resolvePath(itemDir, blk.src);
        const loaded = await loadEmbeddedImage(imgPath);
        if (!loaded) continue;
        const { emb } = loaded;
        const maxH = pageH - M.top - M.bottom - 12;
        const sc = Math.min(1, contentW / emb.width, maxH / emb.height);
        const dw = emb.width * sc;
        const dh = emb.height * sc;
        ensureRoom(dh + 10);
        page.drawImage(emb, {
          x: M.left + (contentW - dw) / 2,
          y: curY - dh,
          width: dw,
          height: dh,
        });
        curY -= dh + 10;
        continue;
      }

      // Paragraph / heading / blockquote / list item
      const isHeading = blk.kind === 'heading';
      const isQuote = blk.kind === 'quote';
      const isList = blk.kind === 'list';
      const isCode = blk.kind === 'code';
      const size = isHeading
        ? (blk.level === 1 ? baseSize * 1.45 : blk.level === 2 ? baseSize * 1.25 : baseSize * 1.12)
        : isCode ? Math.max(8.5, baseSize - 1.5) : baseSize;
      const lh = size * (isHeading ? 1.28 : lineMult);
      const indent = isQuote ? 16 : isList ? 18 : 0;
      const availW = Math.max(60, contentW - indent);
      const paraColor = isQuote ? rgb(0.32, 0.32, 0.36) : rgb(0.08, 0.08, 0.1);

      const tokens = [];
      for (const run of blk.runs) {
        const cleaned = sanitizeForPdf(run.text);
        if (!cleaned) continue;
        const fam = run.mono || isCode ? 'mono' : (ARABIC_RE.test(cleaned) ? 'arabic' : baseFamily);
        const f = await getFont(fam, run.bold || isHeading, run.italic || isQuote);
        for (const piece of cleaned.split(/(\s+)/)) {
          if (!piece) continue;
          tokens.push({ text: piece, font: f, space: /^\s+$/.test(piece), br: piece === '\n' });
        }
      }
      if (!tokens.length) continue;

      if (isHeading) curY -= 6;
      const lines = layoutInlineLines(tokens, size, availW);
      if (isList && lines.length) {
        // draw bullet / number before first line
        const prefix = blk.bullet || '•';
        const pf = await getFont(baseFamily, false, false);
        ensureRoom(lh);
        page.drawText(prefix, { x: M.left + 4, y: curY - size, size, font: pf, color: paraColor });
      }

      for (const line of lines) {
        ensureRoom(lh);
        if (isQuote) {
          page.drawRectangle({
            x: M.left + 4,
            y: curY - lh + 2,
            width: 2,
            height: lh,
            color: rgb(0.7, 0.72, 0.78),
          });
        }
        let lx = M.left + indent;
        if (isHeading && blk.align === 'center') {
          lx = M.left + Math.max(0, (contentW - line.width) / 2);
        }
        for (const it of line.items) {
          drawSafeText(page, it.text, { x: lx, y: curY - size, size, font: it.font, color: paraColor });
          lx += it.w;
        }
        curY -= lh;
      }
      curY -= isHeading ? 8 : (baseSize * 0.45);
    }
  }

  // Fallback if book produced no extra pages beyond cover
  if (doc.getPageCount() === 1) {
    addTextPage();
  }

  // Resolve TOC chapter pages
  const chapters = [];
  if (rawToc.length) {
    for (const c of rawToc) {
      const p = spineStartPage.get(c.path);
      if (p) chapters.push({ title: c.title, page: p, level: c.level });
    }
  }
  if (!chapters.length) chapters.push(...fallbackChapters);

  const outBytes = await doc.save();
  return {
    bytes: new Uint8Array(outBytes),
    meta,
    chapters,
    coverImage,
  };
}

// ---- block / inline layout helpers ----------------------------------------

const BLOCK_TAGS = new Set(['p', 'div', 'section', 'article', 'blockquote', 'pre', 'li', 'h1', 'h2', 'h3', 'h4', 'h5', 'h6', 'tr']);

function collectBlocks(node, out, style, ctx = {}) {
  for (const child of node.childNodes) {
    if (child.nodeType !== 1) continue;
    const tag = (child.localName || child.tagName || '').toLowerCase();
    if (tag === 'script' || tag === 'style' || tag === 'head' || tag === 'title') continue;
    if (tag === 'hr') { out.push({ kind: 'hr' }); continue; }
    if (tag === 'img' || tag === 'image') {
      const src = child.getAttribute('src') || child.getAttribute('xlink:href') || child.getAttribute('href');
      if (src) out.push({ kind: 'img', src });
      continue;
    }
    if (tag === 'ul' || tag === 'ol') {
      let idx = 1;
      for (const li of child.children) {
        if ((li.localName || li.tagName || '').toLowerCase() === 'li') {
          const runs = [];
          collectInlineOrNested(li, runs, out, style, tag === 'ol' ? `${idx++}.` : '•');
          if (runs.length) out.push({ kind: 'list', bullet: tag === 'ol' ? `${idx - 1}.` : '•', runs });
        }
      }
      continue;
    }
    if (/^h([1-6])$/.test(tag)) {
      const level = parseInt(RegExp.$1, 10);
      const runs = [];
      collectInline(child, runs, { ...style, bold: true });
      const text = runs.map((r) => r.text).join('');
      if (text.trim()) {
        const st = (child.getAttribute('style') || '').toLowerCase();
        out.push({ kind: 'heading', level, text, runs, align: st.includes('center') ? 'center' : 'left' });
      }
      continue;
    }
    if (tag === 'blockquote') {
      const sub = [];
      collectBlocks(child, sub, { ...style, italic: true }, { quote: true });
      if (sub.length) {
        for (const b of sub) out.push(b.kind === 'p' ? { ...b, kind: 'quote' } : b);
      } else {
        const runs = [];
        collectInline(child, runs, { ...style, italic: true });
        if (runs.some((r) => r.text.trim())) out.push({ kind: 'quote', runs });
      }
      continue;
    }
    if (tag === 'pre') {
      const runs = [{ text: child.textContent || '', bold: false, italic: false, mono: true }];
      if (runs[0].text.trim()) out.push({ kind: 'code', runs });
      continue;
    }
    if (tag === 'p' || tag === 'tr') {
      // If p contains an img and text, extract both cleanly
      const imgs = findAllByTag(child, 'img');
      for (const im of imgs) {
        const src = im.getAttribute('src');
        if (src) out.push({ kind: 'img', src });
      }
      const runs = [];
      collectInline(child, runs, style);
      if (runs.some((r) => r.text.trim())) out.push({ kind: ctx.quote ? 'quote' : 'p', runs });
      continue;
    }

    // Container element (div, section, body, etc.)
    const hasChildBlock = [...child.children].some((c) => {
      const t = (c.localName || c.tagName || '').toLowerCase();
      return BLOCK_TAGS.has(t) || t === 'ul' || t === 'ol' || t === 'hr' || t === 'img' || t === 'svg';
    });
    if (hasChildBlock) {
      collectBlocks(child, out, style, ctx);
    } else {
      const runs = [];
      collectInline(child, runs, style);
      if (runs.some((r) => r.text.trim())) out.push({ kind: ctx.quote ? 'quote' : 'p', runs });
    }
  }
}

function collectInlineOrNested(li, runs, out, style, bullet) {
  let emittedList = false;
  for (const ch of li.childNodes) {
    if (ch.nodeType === 3) {
      if (ch.nodeValue) runs.push({ text: ch.nodeValue, ...style });
      continue;
    }
    if (ch.nodeType !== 1) continue;
    const t = (ch.localName || ch.tagName || '').toLowerCase();
    if (t === 'ul' || t === 'ol') {
      if (runs.some((r) => r.text.trim())) {
        out.push({ kind: 'list', bullet: emittedList ? '' : bullet, runs: runs.splice(0) });
        emittedList = true;
      }
      collectBlocks(ch.parentNode === li ? li : ch, [], style);
      let subIdx = 1;
      for (const subLi of ch.children) {
        if ((subLi.localName || subLi.tagName || '').toLowerCase() === 'li') {
          const subRuns = [];
          collectInline(subLi, subRuns, style);
          if (subRuns.some((r) => r.text.trim())) {
            out.push({ kind: 'list', bullet: t === 'ol' ? `${subIdx++}.` : '◦', runs: subRuns });
          }
        }
      }
    } else {
      collectInline(ch, runs, style);
    }
  }
}

function collectInline(node, runs, style) {
  for (const ch of node.childNodes) {
    if (ch.nodeType === 3) {
      const v = ch.nodeValue.replace(/\s+/g, ' ');
      if (v) runs.push({ text: v, ...style });
      continue;
    }
    if (ch.nodeType !== 1) continue;
    const tag = (ch.localName || ch.tagName || '').toLowerCase();
    if (tag === 'script' || tag === 'style' || tag === 'img') continue;
    if (tag === 'br') { runs.push({ text: '\n', ...style }); continue; }
    const next = {
      bold: style.bold || tag === 'b' || tag === 'strong',
      italic: style.italic || tag === 'i' || tag === 'em' || tag === 'cite',
      mono: style.mono || tag === 'code' || tag === 'tt' || tag === 'kbd',
    };
    collectInline(ch, runs, next);
  }
}

function safeWidth(font, str, size) {
  try { return font.widthOfTextAtSize(str, size); } catch { return str.length * size * 0.5; }
}

function drawSafeText(page, str, opts) {
  try {
    page.drawText(str, opts);
  } catch {
    // Drop unencodable characters individually rather than failing the whole chapter
    const safe = [...str].filter((c) => {
      try { opts.font.encodeText(c); return true; } catch { return false; }
    }).join('');
    if (safe) page.drawText(safe, opts);
  }
}

function wrapSimpleWords(words, font, size, maxW) {
  const lines = [];
  let cur = '';
  for (const w of words) {
    const cand = cur ? `${cur} ${w}` : w;
    if (cur && safeWidth(font, cand, size) > maxW) {
      lines.push(cur);
      cur = w;
    } else {
      cur = cand;
    }
  }
  if (cur) lines.push(cur);
  return lines;
}

function layoutInlineLines(tokens, size, maxW) {
  const lines = [];
  let line = { items: [], width: 0 };
  const flush = () => {
    while (line.items.length && line.items[line.items.length - 1].space) {
      const popped = line.items.pop();
      line.width -= popped.w;
    }
    if (line.items.length) lines.push(line);
    line = { items: [], width: 0 };
  };

  for (const tok of tokens) {
    if (tok.br) { flush(); continue; }
    if (tok.space && !line.items.length) continue;
    const text = tok.space ? ' ' : tok.text;
    const w = safeWidth(tok.font, text, size);
    if (!tok.space && line.width + w > maxW && line.items.length) {
      flush();
    }
    if (!tok.space && w > maxW) {
      // Break an extra-long token across lines
      let chunk = '';
      for (const ch of text) {
        const cw = safeWidth(tok.font, chunk + ch, size);
        if (chunk && line.width + cw > maxW) {
          const sw = safeWidth(tok.font, chunk, size);
          line.items.push({ text: chunk, font: tok.font, w: sw, space: false });
          line.width += sw;
          flush();
          chunk = ch;
        } else {
          chunk += ch;
        }
      }
      if (chunk) {
        const sw = safeWidth(tok.font, chunk, size);
        line.items.push({ text: chunk, font: tok.font, w: sw, space: false });
        line.width += sw;
      }
      continue;
    }
    line.items.push({ text, font: tok.font, w, space: tok.space });
    line.width += w;
  }
  flush();
  return lines;
}
