// Android implementation of the window.native bridge. The app is the web build
// running in a Capacitor WebView; this replaces the parts the browser can't do
// with the native EgPdf plugin (android/app/src/main/java/.../EgPdfPlugin.java):
// real file paths and content:// URIs, the system file pickers, Android print
// and share, and the self-updater (APK from GitHub releases). OCR, fonts and
// the spellfix dictionaries are exactly the web build's — all bundled, local.
import { Capacitor, registerPlugin } from '@capacitor/core';
import { createNativeWeb } from './native-web.js';

export const EgPdf = registerPlugin('EgPdf');

// ---- opened-file registry ---------------------------------------------------
// Files reachable as plain paths (the PDF list, and anything the plugin could
// map to one) are used as-is, so saving writes straight back to them.
// Everything else (Open with, Share, the system picker, Save As) is a
// content:// URI — those get a path-shaped key (egand/<n>/<name>) so the
// renderer's `path.split(/[\\/]/).pop()` still yields the real display name.
const uris = new Map();
let seq = 1;
export function registerUri(uri, name) {
  if (uri.startsWith('/')) return uri;
  const key = `egand/${seq++}/${(name || 'document.pdf').replace(/[\\/]/g, '_')}`;
  uris.set(key, uri);
  return key;
}
const targetOf = (p) => uris.get(p) || p;

function toBase64(bytes) {
  let s = '';
  const CH = 0x8000;
  for (let i = 0; i < bytes.length; i += CH) s += String.fromCharCode.apply(null, bytes.subarray(i, i + CH));
  return btoa(s);
}
function fromBase64(b64) {
  const bin = atob(b64);
  const out = new Uint8Array(bin.length);
  for (let i = 0; i < bin.length; i++) out[i] = bin.charCodeAt(i);
  return out;
}

// Bytes travel to the plugin base64-encoded; big files go in slices so no
// single bridge message gets huge. The plugin stages them and replaces the
// destination only after the last slice.
async function writeChunked(target, data) {
  const bytes = data instanceof Uint8Array ? data : new Uint8Array(data);
  const CHUNK = 3 * 1024 * 1024;
  for (let off = 0; off === 0 || off < bytes.length; off += CHUNK) {
    await EgPdf.writeFile({
      target,
      data: toBase64(bytes.subarray(off, off + CHUNK)),
      append: off > 0,
      done: off + CHUNK >= bytes.length,
    });
  }
}

export function createNativeAndroid() {
  const web = createNativeWeb();
  const openListeners = [];
  const progressListeners = [];
  const availableListeners = [];

  // Open with / Share into egPDF while the app is already running.
  EgPdf.addListener('openFiles', ({ files }) => {
    const keys = (files || []).map((f) => registerUri(f.uri, f.name));
    if (keys.length) openListeners.forEach((cb) => cb(keys));
  });
  EgPdf.addListener('updateProgress', ({ pct }) => progressListeners.forEach((cb) => cb(pct)));

  return {
    ...web,

    async openPdfDialog() {
      const { files } = await EgPdf.openDocuments();
      return (files || []).map((f) => registerUri(f.uri, f.name));
    },

    async savePdfDialog(defaultName) {
      const res = await EgPdf.createDocument({ name: defaultName || 'document.pdf' });
      return res?.uri ? registerUri(res.uri, res.name || defaultName) : null;
    },

    async readFile(p) {
      const target = targetOf(p);
      if (!target.startsWith('/') && !target.startsWith('content:')) return web.readFile(p); // bundled asset
      // Fast path: the WebView's local server streams the file (no base64).
      try {
        const res = await fetch(Capacitor.convertFileSrc(target.startsWith('/') ? 'file://' + target : target));
        if (res.ok) return await res.arrayBuffer();
      } catch { /* fall back to the plugin */ }
      const { data } = await EgPdf.readFile({ target });
      return fromBase64(data).buffer;
    },

    async writeFile(p, data) {
      const target = targetOf(p);
      try {
        await writeChunked(target, data);
      } catch (e) {
        // Files shared into egPDF are often read-only (WhatsApp, Gmail):
        // save the edited copy wherever the user picks instead.
        if (!target.startsWith('content:')) throw e;
        const res = await EgPdf.createDocument({ name: p.split('/').pop() });
        if (!res?.uri) throw new Error('not saved');
        uris.set(p, res.uri);
        await writeChunked(res.uri, data);
      }
      return true;
    },

    setTitle() { /* no window title on a phone */ },
    pathForFile() { return null; },
    onOpenPaths(cb) {
      openListeners.push(cb);
      // files the app was launched with (Open with… from WhatsApp, Gmail, …)
      EgPdf.getIntentFiles().then(({ files }) => {
        const keys = (files || []).map((f) => registerUri(f.uri, f.name));
        if (keys.length) cb(keys);
      });
    },

    async listPrinters() {
      return [{ name: 'android', displayName: 'Android printing', isDefault: true }];
    },
    async printNow(opts) {
      // Android prints the WebView itself; the print stylesheet shows only the
      // pages print.js rendered into #print-container. Copies, duplex, paper
      // and color are chosen in Android's own print dialog.
      try {
        await EgPdf.print({ name: document.title || 'egPDF', landscape: !!opts?.landscape });
        return { ok: true };
      } catch (err) {
        return { ok: false, reason: String(err?.message || err) };
      }
    },

    async share(bytes, name) {
      const target = await EgPdf.shareTarget({ name });
      await writeChunked(target.path, bytes);
      await EgPdf.share({ path: target.path, name });
    },

    async getVersion() { return (await EgPdf.getVersion()).version; },
    openExternal(url) { if (/^(https?|mailto|tel):/i.test(url)) EgPdf.openExternal({ url }); },
    async resolveLink(basePath, rawTarget) {
      const raw = String(rawTarget || '').trim();
      if (!raw) return { ok: false, error: 'Empty link target.' };
      if (!basePath || !basePath.startsWith('/')) {
        const name = raw.split('#')[0].replace(/\\/g, '/').split('/').pop() || raw;
        return {
          ok: false,
          error: `Cannot resolve relative link "${name}" — open the document from device storage.`,
        };
      }
      const IN_APP = new Set(['.pdf', '.udf', '.epub']);
      const BLOCKED = new Set([
        '.exe', '.bat', '.cmd', '.com', '.msi', '.ps1', '.vbs', '.js', '.sh', '.apk',
      ]);
      const safeDec = (s) => { try { return decodeURIComponent(s); } catch { return s; } };
      const normalizePosix = (p) => {
        const parts = p.split('/');
        const stack = [];
        for (const seg of parts) {
          if (!seg || seg === '.') continue;
          if (seg === '..') stack.pop();
          else stack.push(seg);
        }
        return '/' + stack.join('/');
      };
      const baseDir = basePath.slice(0, Math.max(0, basePath.lastIndexOf('/'))) || '/';
      const hashIdx = raw.indexOf('#');
      const candidates = [];
      const push = (pathStr, fragment = null) => {
        if (!pathStr) return;
        if (!candidates.some((c) => c.pathStr === pathStr && c.fragment === fragment)) {
          candidates.push({ pathStr, fragment });
        }
      };
      if (hashIdx >= 0) {
        const before = raw.slice(0, hashIdx);
        const frag = raw.slice(hashIdx + 1) || null;
        push(safeDec(before), frag);
        push(before, frag);
        push(safeDec(raw), null);
        push(raw, null);
      } else {
        push(safeDec(raw), null);
        push(raw, null);
      }
      let firstResolved = null;
      for (const c of candidates) {
        let p = c.pathStr;
        if (/^file:/i.test(p)) p = safeDec(p.replace(/^file:(?:\/\/)?/i, ''));
        p = p.replace(/\\/g, '/');
        const resolved = p.startsWith('/') ? normalizePosix(p) : normalizePosix(`${baseDir}/${p}`);
        if (!firstResolved) firstResolved = resolved;
        try {
          const st = await EgPdf.statFile({ path: resolved });
          if (!st?.exists) continue;
          const base = resolved.split('/').pop() || resolved;
          const ext = (base.match(/\.[^./]+$/)?.[0] || '').toLowerCase();
          if (!st.isDirectory && BLOCKED.has(ext)) {
            return { ok: false, blocked: true, error: `Blocked unsafe link target: ${base}` };
          }
          if (!st.isDirectory && IN_APP.has(ext)) {
            return { ok: true, kind: 'in-app', filePath: resolved, fragment: c.fragment };
          }
          return { ok: true, kind: 'external-file', filePath: resolved };
        } catch { /* try next candidate */ }
      }
      const display = (firstResolved || raw).split('/').pop() || raw;
      return { ok: false, notFound: true, error: `Linked file not found: ${display}` };
    },
    async openPath(filePath) {
      try {
        await EgPdf.openPath({ path: filePath });
        return { ok: true };
      } catch (e) {
        return { ok: false, error: String(e?.message || e) };
      }
    },

    // Self-update: the plugin talks to GitHub (latest release version, then the
    // egPDF.apk asset on request) — never with document data.
    update: {
      check: () => EgPdf.updateCheck(),
      download: async (info) => (await EgPdf.updateDownload({ url: info.url, version: info.version })).path,
      install: (filePath) => EgPdf.updateInstall({ path: filePath }),
      getAutoCheck: async () => (await EgPdf.getAutoCheck()).value,
      setAutoCheck: (v) => EgPdf.setAutoCheck({ value: !!v }),
      onProgress: (cb) => progressListeners.push(cb),
      onAvailable: (cb) => availableListeners.push(cb),
    },

    // used by mobile-ui.js for the startup auto-check
    _emitUpdateAvailable(info) { availableListeners.forEach((cb) => cb(info)); },
  };
}
