// Pure shared hyperlink helpers (no Node deps — runs in Electron, web,
// browser extension, and Android WebView).
import { PDFDocument, PDFDict, PDFName, PDFRef, PDFString, PDFHexString } from 'pdf-lib';

const SAFE_EXTERNAL_SCHEMES = new Set(['http', 'https', 'mailto', 'tel', 'ftp']);
const ALLOWED_SCHEMES = new Set([...SAFE_EXTERNAL_SCHEMES, 'file']);

// Matches a URI scheme of 2+ characters so Windows drive letters like `C:\`
// are not mistaken for URL schemes.
const SCHEME_RE = /^([A-Za-z][A-Za-z0-9+.-]+):/;

/**
 * Decode a PDF string value that pdf.js may hand back as UTF-16BE with BOM or
 * as raw UTF-8 bytes stored inside Latin-1 code units (e.g. "ek belge Å\x9F.pdf").
 */
export function decodePdfString(raw) {
  if (raw == null) return '';
  const s = String(raw);
  if (!s) return '';

  // UTF-16BE BOM (\u00FE\u00FF)
  if (s.length >= 2 && s.charCodeAt(0) === 0xfe && s.charCodeAt(1) === 0xff) {
    let out = '';
    for (let i = 2; i + 1 < s.length; i += 2) {
      out += String.fromCharCode((s.charCodeAt(i) << 8) | s.charCodeAt(i + 1));
    }
    return out;
  }

  // Only try UTF-8 byte decoding if all code units fit in a byte and at least
  // one byte is non-ASCII (0x80..0xFF).
  let hasHighByte = false;
  let allLatin1 = true;
  for (let i = 0; i < s.length; i++) {
    const c = s.charCodeAt(i);
    if (c > 0xff) { allLatin1 = false; break; }
    if (c >= 0x80) hasHighByte = true;
  }
  if (allLatin1 && hasHighByte) {
    try {
      const bytes = new Uint8Array(s.length);
      for (let i = 0; i < s.length; i++) bytes[i] = s.charCodeAt(i);
      return new TextDecoder('utf-8', { fatal: true }).decode(bytes);
    } catch {
      return s;
    }
  }
  return s;
}

export function safeDecodeURIComponent(str) {
  try {
    return decodeURIComponent(str);
  } catch {
    return str;
  }
}

/**
 * True if `str` uses a URI scheme outside the allow-list (http, https, mailto,
 * tel, ftp, file). Windows drive paths (`C:\foo.pdf`) return false.
 */
export function isDangerousScheme(str) {
  const s = String(str || '').trim();
  const m = SCHEME_RE.exec(s);
  if (!m) return false;
  return !ALLOWED_SCHEMES.has(m[1].toLowerCase());
}

/**
 * Classify a link target extracted from a PDF annotation.
 * Returns one of:
 *   { kind: 'invalid' }
 *   { kind: 'internal-fragment', fragment }
 *   { kind: 'external', url }
 *   { kind: 'local', target }
 *   { kind: 'blocked', reason }
 */
export function classifyLink(rawTarget) {
  const target = decodePdfString(rawTarget).trim();
  if (!target) return { kind: 'invalid' };
  if (target.startsWith('#')) {
    return { kind: 'internal-fragment', fragment: target.slice(1) };
  }
  const m = SCHEME_RE.exec(target);
  if (m) {
    const scheme = m[1].toLowerCase();
    if (SAFE_EXTERNAL_SCHEMES.has(scheme)) {
      return { kind: 'external', url: target };
    }
    if (scheme === 'file') {
      return { kind: 'local', target };
    }
    return { kind: 'blocked', reason: `Blocked unsupported link scheme: ${scheme}:` };
  }
  return { kind: 'local', target };
}

/**
 * Parse a `#` fragment for PDF navigation (either pdf.js JSON remote dest
 * arrays like `[1,{"name":"Fit"}]`, RFC 8118 open params like `page=2` or
 * `nameddest=Intro`, or a plain named destination string).
 */
export function parseRemoteFragment(fragment) {
  const raw = String(fragment || '').replace(/^#/, '').trim();
  if (!raw) return null;
  const decoded = safeDecodeURIComponent(raw);

  // pdf.js fetchRemoteDest() serializes explicit dest arrays as JSON.
  for (const candidate of [decoded, raw]) {
    if (candidate.startsWith('[')) {
      try {
        const arr = JSON.parse(candidate);
        if (Array.isArray(arr) && typeof arr[0] === 'number' && Number.isFinite(arr[0])) {
          return { dest: arr };
        }
      } catch { /* fall through */ }
    }
  }

  // RFC 8118 PDF open parameters (e.g. page=3&zoom=100 or nameddest=Chapter1)
  const parts = decoded.split('&');
  for (const part of parts) {
    const eq = part.indexOf('=');
    if (eq <= 0) continue;
    const key = part.slice(0, eq).trim().toLowerCase();
    const val = part.slice(eq + 1).trim();
    if (key === 'page') {
      const n = parseInt(val, 10);
      if (Number.isInteger(n) && n >= 1) return { page: n };
    } else if (key === 'nameddest' && val) {
      return { dest: safeDecodeURIComponent(val) };
    }
  }

  return { dest: decoded };
}

/**
 * Format a clean human-readable tooltip for a link annotation.
 */
export function formatLinkTooltip(rawTarget) {
  const decoded = decodePdfString(rawTarget).trim();
  if (!decoded) return '';
  const hashIdx = decoded.indexOf('#');
  if (hashIdx < 0) return safeDecodeURIComponent(decoded);

  const base = safeDecodeURIComponent(decoded.slice(0, hashIdx));
  const frag = decoded.slice(hashIdx + 1);
  const parsed = parseRemoteFragment(frag);
  let suffix = '';
  if (parsed?.page) {
    suffix = ` (page ${parsed.page})`;
  } else if (Array.isArray(parsed?.dest) && typeof parsed.dest[0] === 'number') {
    suffix = ` (page ${parsed.dest[0] + 1})`;
  } else if (typeof parsed?.dest === 'string' && parsed.dest) {
    suffix = ` #${parsed.dest}`;
  } else if (frag) {
    suffix = `#${safeDecodeURIComponent(frag)}`;
  }
  return base ? `${base}${suffix}` : suffix.trim();
}

function pdfStringValue(obj) {
  if (!obj) return '';
  if (obj instanceof PDFString || obj instanceof PDFHexString) {
    return decodePdfString(obj.decodeText());
  }
  if (typeof obj.decodeText === 'function') {
    try { return decodePdfString(obj.decodeText()); } catch { /* ignore */ }
  }
  if (typeof obj === 'string') return decodePdfString(obj);
  return '';
}

function isAbsoluteTarget(p) {
  return /^(?:[A-Za-z]:[\\/]|\\\\|\/|[A-Za-z][A-Za-z0-9+.-]+:)/.test(p);
}

/**
 * Lazy fallback for PDF /Launch and /GoToR link actions that only populate
 * the Windows-specific `/Win` dictionary (no top-level `/F`), which pdf.js's
 * parseDestDictionary ignores.
 *
 * Parses `tab.origBytes` with pdf-lib only when orphan link annotation IDs
 * exist on a rendered page.
 */
export async function recoverWinLaunchTargets(tab, orphanIds) {
  const out = new Map();
  if (!tab?.origBytes || !orphanIds?.length) return out;

  try {
    if (!tab._winLaunchPdf) {
      tab._winLaunchPdf = PDFDocument.load(tab.origBytes, { ignoreEncryption: true })
        .catch(() => null);
    }
    const doc = await tab._winLaunchPdf;
    if (!doc) return out;
    const ctx = doc.context;

    for (const id of orphanIds) {
      const m = /^(\d+)R(\d+)?$/.exec(String(id));
      if (!m) continue;
      const num = parseInt(m[1], 10);
      const gen = m[2] ? parseInt(m[2], 10) : 0;
      const annot = ctx.lookup(PDFRef.of(num, gen));
      if (!(annot instanceof PDFDict)) continue;

      const action = ctx.lookup(annot.get(PDFName.of('A')));
      if (!(action instanceof PDFDict)) continue;

      const sName = action.get(PDFName.of('S'));
      const actionType = sName instanceof PDFName ? sName.decodeText() : '';
      if (actionType !== 'Launch' && actionType !== 'GoToR') continue;

      const winDict = ctx.lookup(action.get(PDFName.of('Win')));
      if (!(winDict instanceof PDFDict)) continue;

      const fileRaw = pdfStringValue(ctx.lookup(winDict.get(PDFName.of('F'))));
      if (!fileRaw) continue;

      const dirRaw = pdfStringValue(ctx.lookup(winDict.get(PDFName.of('D'))));
      let combined = fileRaw;
      if (dirRaw && !isAbsoluteTarget(fileRaw)) {
        const sep = dirRaw.endsWith('\\') || dirRaw.endsWith('/') ? '' : (dirRaw.includes('\\') ? '\\' : '/');
        combined = `${dirRaw}${sep}${fileRaw}`;
      }
      out.set(id, combined);
    }
  } catch {
    // malformed PDF or lookup failure — leave orphan links unbound
  }
  return out;
}
