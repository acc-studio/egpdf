import { applyIcons } from './icons.js';
import { DocView, loadPdf, extractPdfOutline } from './viewer.js';
import { classifyLink, safeDecodeURIComponent } from './links.js';
import {
  editState, setTool, onEditsChanged, onToolChanged, onOcrArea,
  undoLast, deleteSelected, clearSelection, applyTextSize, applyFontFamily,
  addSelectionRects, addSelectionHighlight, editTextFromSelection, commitActiveTextEdits,
  createNoteAt, removeEditsByJournalId, recolorEditsByJournalId, getNoteAuthor,
} from './edits.js';
import { ocrArea } from './ocrbox.js';
import { openPrintPreview, isPrintPreviewOpen } from './print.js';
import { detectAvailableFonts } from './fonts.js';
import { buildSavedPdf, reorderPages, rotatePage, rotateAllPages, deletePage, insertPagesFrom, extractPages } from './save.js';
import { ocrRun, scannedPages, pageHasText } from './ocr.js';
import { Search } from './search.js';
import { compareDocs } from './compare.js';
import { Organizer } from './organizer.js';
import { Combine } from './combine.js';
import { SplitPdf, parsePageRange } from './split.js';
import { initUpdates } from './update.js';
import { isUdf, udfToPdf } from './udf.js';
import { isEpub, epubToPdf } from './epub.js';
import { looksEncrypted, decryptPdf, encryptPdf, WrongPasswordError } from './crypt.js';
import {
  docKey, getRecord, saveProgress, isBookmarked, toggleBookmark,
  addHighlight, updateHighlight, removeHighlight,
  addNote, updateNote, removeNote, exportMarkdown,
} from './journal.js';

const $ = (id) => document.getElementById(id);
const native = window.native;

const tabs = [];
let active = null;
let tabSeq = 1;

let split = false;
let focusedPane = 0;
const paneEls = [$('pane-0'), $('pane-1')];
const paneTabs = [null, null];
let sidebarVisible = false;
const spreadListeners = [];

const TOOL_HINTS = {
  select: '',
  redact: 'Drag over content to redact — permanently removed when you save',
  whiteout: 'Drag to cover an area with white — then add text over it if needed',
  highlight: 'Drag to highlight',
  text: 'Click where you want to add text',
  image: 'Click where you want to place the image',
  note: 'Click where you want to attach a comment',
  ocrarea: 'Drag over an area to read its text (OCR) — nothing is added to the document',
};

// ---------------------------------------------------------------- views & panes

function chapterForPage(tab, pageNum) {
  if (!tab?.chapters?.length) return '';
  let cur = '';
  for (const c of tab.chapters) {
    if (c.page <= pageNum) cur = c.title;
    else break;
  }
  return cur;
}

function isSpreadBookmarked(tab) {
  if (!tab?.docKey || !tab?.view) return false;
  if (tab.view.isBookMode()) {
    const sp = tab.view.spreads[tab.view.currentSpreadIndex];
    if (sp) return (!!sp[0] && isBookmarked(tab.docKey, sp[0])) || (!!sp[1] && isBookmarked(tab.docKey, sp[1]));
  }
  return isBookmarked(tab.docKey, tab.view.currentPageNum);
}

function syncDogEar(tab) {
  if (!tab?.view) return;
  tab.view.setBookmarked(isSpreadBookmarked(tab));
}

function handleToggleBookmark(tab, page = null) {
  if (!tab?.docKey) return false;
  const target = page || tab.view.getBookmarkTargetPage() || tab.view.currentPageNum;
  const res = toggleBookmark(tab.docKey, target, chapterForPage(tab, target), {
    title: tab.bookMeta?.title || tab.title,
    author: tab.bookMeta?.author || '',
    numPages: tab.pdf.numPages,
  });
  syncDogEar(tab);
  setStatus(res.bookmarked ? `Bookmarked page ${target}` : `Bookmark removed (page ${target})`);
  if (drawerVisible && tab === active) renderDrawer();
  for (const cb of spreadListeners) cb(tab);
  return res.bookmarked;
}

function makeView(tab, rootEl, extraOpts = {}) {
  return new DocView({
    tab,
    root: rootEl,
    viewMode: extraOpts.viewMode || 'scroll',
    coverPage: !!extraOpts.coverPage,
    onCurrentPage: (n) => {
      if (tab.docKey && !window.testMode) {
        saveProgress(tab.docKey, {
          title: tab.bookMeta?.title || tab.title,
          author: tab.bookMeta?.author || '',
          page: n,
          numPages: tab.pdf.numPages,
        });
      }
      if (tab === active) {
        $('page-input').value = n;
        if (sidebarVisible) organizer.setCurrent(n);
        if (drawerVisible) renderDrawer();
      }
      syncDogEar(tab);
    },
    onPageRendered: (n, holder) => { if (tab === active) search.onPageRendered(n, holder); },
    onZoom: () => { if (tab === active) updateZoomLabel(); },
    onScroll: () => updatePageNav(),
    onSpreadChange: () => {
      if (tab === active) updateBookBtn();
      syncDogEar(tab);
      updatePageNav();
      for (const cb of spreadListeners) cb(tab);
    },
    onToggleBookmark: (targetPage) => handleToggleBookmark(tab, targetPage),
    onOpenLink: (url, linkOpts) => handleOpenLink(tab, url, linkOpts),
  });
}

function isDisplayed(tab) {
  return paneTabs[0] === tab || (split && paneTabs[1] === tab);
}

function showInPane(tab, i) {
  const other = 1 - i;
  if (split && paneTabs[other] === tab) { focusPane(other); return; }
  if (paneTabs[i] && paneTabs[i] !== tab) paneTabs[i].view.hide();
  paneTabs[i] = tab;
  tab.view.attachTo(paneEls[i]);
  tab.view.show();
  tab.view.refit();
  updatePaneUI();
}

function focusPane(i) {
  focusedPane = i;
  paneEls.forEach((p, j) => p.classList.toggle('focused', j === i));
  const t = paneTabs[i] || null;
  if (t !== active) {
    active = t;
    clearSelection();
  }
  updateChrome();
  renderTabBar();
}

function activateTab(tab) {
  if (!tab) {
    active = null;
    updateChrome();
    renderTabBar();
    updatePaneUI();
    return;
  }
  showInPane(tab, focusedPane);
  active = paneTabs[focusedPane];
  clearSelection();
  updateChrome();
  renderTabBar();
}

function updatePaneUI() {
  paneEls.forEach((pane, i) => {
    const ph = pane.querySelector('.pane-empty');
    const relevant = i === 0 || split;
    ph.classList.toggle('hidden', !relevant || !!paneTabs[i] || tabs.length === 0);
  });
  $('empty-state').classList.toggle('hidden', tabs.length > 0);
  updatePageNav();
}

// Page up/down buttons at the bottom-right of each pane: shown only when the
// pane has a document, with each button disabled at the document's ends.
function updatePageNav() {
  paneEls.forEach((pane, i) => {
    const nav = pane.querySelector('.page-nav');
    if (!nav) return;
    const view = paneTabs[i]?.view;
    const show = !!view && (i === 0 || split) && view.holders.length > 0;
    nav.classList.toggle('hidden', !show);
    if (!show) return;
    nav.querySelector('.page-nav-up').disabled = !view.canStep(-1);
    nav.querySelector('.page-nav-down').disabled = !view.canStep(1);
  });
}

function updateBookBtn() {
  const btn = $('btn-book');
  if (!btn) return;
  const on = !!active?.view.isBookMode();
  btn.classList.toggle('active', on);
  btn.title = on ? 'Scroll view — continuous pages (Ctrl+Shift+B)' : 'Book view — two pages side by side (Ctrl+Shift+B)';
}

function setViewMode(mode, opts = {}) {
  if (!active) return;
  const next = mode === 'book' ? 'book' : 'scroll';
  if (next === 'book' && split) toggleSplit(false);
  active.view.setViewMode(next, opts);
  updateBookBtn();
  updateZoomLabel();
  updatePageNav();
  syncDogEar(active);
}

function toggleBookMode(force = null) {
  if (!active) return;
  const next = force !== null ? (force ? 'book' : 'scroll') : (active.view.isBookMode() ? 'scroll' : 'book');
  setViewMode(next);
}

function updateChrome() {
  if (active) {
    $('page-count').textContent = `/ ${active.pdf.numPages}`;
    $('page-input').value = active.view.currentPageNum;
    native.setTitle(`${active.title} — egPDF`);
    setStatus(active.filePath || active.title);
  } else {
    native.setTitle('egPDF');
    setStatus('');
    $('page-count').textContent = '/ 0';
    $('page-input').value = '1';
  }
  updateZoomLabel();
  updateBookBtn();
  $('btn-password').classList.toggle('active', !!active?.password);
  syncDogEar(active);
  if (sidebarVisible && organizer.tab !== active) organizer.show(active);
  if (drawerVisible) renderDrawer();
}

function toggleSplit(forceState = null) {
  split = forceState !== null ? forceState : !split;
  document.body.classList.toggle('split', split);
  paneEls[1].classList.toggle('hidden', !split);
  $('btn-split')?.classList.toggle('active', split);
  if ($('btn-split')) $('btn-split').title = split ? 'Exit split view (Single pane)' : 'Split view — two documents side by side';
  if (split) {
    if (paneTabs[0]?.view.isBookMode()) paneTabs[0].view.setViewMode('scroll', { fit: false });
    if (paneTabs[1] === paneTabs[0]) paneTabs[1] = null;
    if (!paneTabs[1]) {
      const candidate = tabs.find((t) => t !== paneTabs[0]);
      if (candidate) showInPane(candidate, 1);
    } else {
      if (paneTabs[1].view.isBookMode()) paneTabs[1].view.setViewMode('scroll', { fit: false });
      paneTabs[1].view.attachTo(paneEls[1]);
      paneTabs[1].view.show();
    }
  } else {
    closeComparePanel();
    paneTabs[1]?.view.hide();
    if (focusedPane === 1) focusPane(0);
  }
  updateBookBtn();
  updatePaneUI();
  refitAll();
}

function refitAll() {
  requestAnimationFrame(() => {
    for (const t of [paneTabs[0], split ? paneTabs[1] : null]) {
      if (t && t.view.el.clientWidth > 0) t.view.refit();
    }
    updateZoomLabel();
  });
}

// ---------------------------------------------------------------- tabs

function isDirty(tab) {
  return tab.formsDirty || tab.edits.some((e) => !e._fromJournal) || tab.structDirty || !!tab.passwordDirty;
}

function getEpubPrefs() {
  try {
    const p = JSON.parse(localStorage.getItem('egpdf.epubPrefs') || '{}');
    return {
      fontFamily: p.fontFamily === 'sans' ? 'sans' : 'serif',
      fontSize: Math.min(18, Math.max(9.5, Number(p.fontSize) || 11.5)),
    };
  } catch {
    return { fontFamily: 'serif', fontSize: 11.5 };
  }
}

function hydrateJournalEdits(tab) {
  if (!tab?.docKey) return;
  const rec = getRecord(tab.docKey);
  if (!rec) return;
  const existingIds = new Set(tab.edits.map((e) => e.journalId).filter(Boolean));
  let added = 0;
  for (const h of rec.highlights || []) {
    if (existingIds.has(h.id)) continue;
    for (const r of h.rects || []) {
      const page = r.page || h.page;
      if (page < 1 || page > tab.pdf.numPages) continue;
      tab.edits.push({
        id: 500000 + Math.floor(Math.random() * 400000),
        kind: 'highlight',
        page,
        x: r.x,
        y: r.y,
        w: r.w,
        h: r.h,
        color: h.color || 'yellow',
        quote: h.quote || '',
        note: h.note || '',
        journalId: h.id,
        date: new Date(h.createdAt || Date.now()).toISOString(),
        _fromJournal: true,
      });
      added++;
    }
  }
  for (const n of rec.notes || []) {
    if (existingIds.has(n.id)) continue;
    if (n.page < 1 || n.page > tab.pdf.numPages) continue;
    tab.edits.push({
      id: 500000 + Math.floor(Math.random() * 400000),
      kind: 'note',
      page: n.page,
      x: n.x ?? 60,
      yTop: n.yTop ?? 560,
      text: n.text || '',
      quote: n.quote || '',
      author: n.author || getNoteAuthor(),
      date: new Date(n.createdAt || Date.now()).toISOString(),
      journalId: n.id,
      _fromJournal: true,
    });
    added++;
  }
  if (added) {
    for (const h of tab.view.holders) {
      if (h._rendered) tab.view.refreshEditLayer(+h.dataset.page);
    }
  }
}

function sameLocalPath(a, b) {
  if (!a || !b) return false;
  let na = String(a).replace(/\\/g, '/');
  let nb = String(b).replace(/\\/g, '/');
  const winLike = /^[A-Za-z]:\//.test(na) || /^[A-Za-z]:\//.test(nb) || String(a).includes('\\') || String(b).includes('\\');
  if (winLike) {
    na = na.toLowerCase();
    nb = nb.toLowerCase();
  }
  return na === nb;
}

function linkBasename(raw) {
  const withoutFrag = String(raw || '').split('#')[0];
  const decoded = safeDecodeURIComponent(withoutFrag).replace(/\\/g, '/');
  return decoded.split('/').pop() || decoded;
}

async function handleOpenLink(sourceTab, rawUrl) {
  const info = classifyLink(rawUrl);
  if (info.kind === 'invalid') return;
  if (info.kind === 'blocked') {
    setStatus(info.reason, true);
    return;
  }
  if (info.kind === 'internal-fragment') {
    await sourceTab?.view?.navigateToFragment(info.fragment);
    return;
  }
  if (info.kind === 'external') {
    native.openExternal(info.url);
    return;
  }

  // Local / relative link (file:, /GoToR, /Launch, relative /URI)
  const basePath = sourceTab?.filePath || sourceTab?.sourcePath || null;
  let res;
  try {
    res = await native.resolveLink?.(basePath, info.target);
  } catch (e) {
    setStatus(`Could not resolve link: ${e?.message || e}`, true);
    return;
  }

  if (res?.ok && res.kind === 'in-app') {
    let targetTab = tabs.find((t) =>
      sameLocalPath(t.filePath, res.filePath) || sameLocalPath(t.sourcePath, res.filePath));
    if (targetTab) {
      activateTab(targetTab);
    } else {
      try {
        const buf = await native.readFile(res.filePath);
        const name = res.filePath.split(/[\\/]/).pop() || 'document.pdf';
        targetTab = await openBytes(new Uint8Array(buf), name, res.filePath);
      } catch (e) {
        setStatus(`Could not open ${res.filePath}: ${e?.message || e}`, true);
        return;
      }
    }
    if (targetTab && res.fragment) {
      await targetTab.view.navigateToFragment(res.fragment);
    }
    return;
  }

  if (res?.ok && res.kind === 'in-app-url') {
    let targetTab = tabs.find((t) => t.sourcePath === res.url);
    if (targetTab) {
      activateTab(targetTab);
    } else {
      try {
        const resp = await fetch(res.url, { credentials: 'include' });
        if (!resp.ok) throw new Error(`HTTP ${resp.status}`);
        const bytes = new Uint8Array(await resp.arrayBuffer());
        const name = linkBasename(res.url) || 'document.pdf';
        targetTab = await openBytes(bytes, name, null, res.url);
      } catch (e) {
        setStatus(`Could not open ${res.url}: ${e?.message || e}`, true);
        return;
      }
    }
    if (targetTab && res.fragment) {
      await targetTab.view.navigateToFragment(res.fragment);
    }
    return;
  }

  if (res?.ok && res.kind === 'external-file') {
    const out = await native.openPath?.(res.filePath);
    const name = res.filePath.split(/[\\/]/).pop() || res.filePath;
    if (out && out.ok === false) {
      setStatus(out.error || `Could not open ${name}`, true);
    } else {
      setStatus(`Opened ${name}`);
    }
    return;
  }

  if (res?.ok && res.kind === 'external-url') {
    native.openExternal(res.url);
    return;
  }

  if (res?.code === 'web-no-fs') {
    const wantName = linkBasename(info.target).toLowerCase();
    const fragIdx = info.target.indexOf('#');
    const frag = fragIdx >= 0 ? info.target.slice(fragIdx + 1) : null;
    const match = wantName && tabs.find((t) => {
      const title = (t.title || '').toLowerCase();
      const srcName = (t.sourcePath || '').split(/[\\/]/).pop().toLowerCase();
      return title === wantName || srcName === wantName;
    });
    if (match) {
      activateTab(match);
      if (frag) await match.view.navigateToFragment(frag);
      return;
    }
    setStatus(res.error || `Browsers cannot open sibling local file: ${linkBasename(info.target)}`, true);
    return;
  }

  setStatus(res?.error || `Could not open link: ${info.target}`, true);
}

async function openBytes(bytes, name, filePath = null, sourcePathOverride = null) {
  let data = bytes instanceof Uint8Array ? bytes : new Uint8Array(bytes);
  // EPUB books (.epub) and UYAP documents (.udf) are laid out into a PDF on
  // open; filePath is cleared so Save writes a new PDF rather than overwriting.
  let sourcePath = sourcePathOverride || filePath;
  let fromUdf = false;
  let fromEpub = false;
  let epubBytes = null;
  let epubRes = null;

  if (isEpub(data)) {
    try {
      setStatus(`Opening EPUB book ${name}…`);
      epubBytes = data;
      epubRes = await epubToPdf(data, (file) => native.bundledFont(file), getEpubPrefs());
      data = epubRes.bytes;
    } catch (e) {
      console.error(e);
      setStatus(`Could not read ${name}: ${e.message || e}`, true);
      return;
    }
    name = epubRes.meta?.title ? `${epubRes.meta.title}.pdf` : name.replace(/\.epub$/i, '') + '.pdf';
    filePath = null;
    fromEpub = true;
  } else if (isUdf(data)) {
    try {
      setStatus(`Reading UYAP document ${name}…`);
      data = await udfToPdf(data, (file) => native.bundledFont(file));
    } catch (e) {
      console.error(e);
      setStatus(`Could not read ${name}: ${e.message || e}`, true);
      return;
    }
    name = name.replace(/\.udf$/i, '') + '.pdf';
    filePath = null;
    fromUdf = true;
  }
  // Password-protected PDFs are decrypted once here; the tab works on plain
  // bytes and Save encrypts again with the same password (see crypt.js).
  let password = null;
  let droppedRestrictions = false;
  if (!fromEpub && !fromUdf && looksEncrypted(data)) {
    const res = await unlockPdf(data, name);
    if (!res) { setStatus(`${name} was not opened — it needs a password`); return; }
    if (res.bytes) {
      data = res.bytes;
      password = res.password || null;
      droppedRestrictions = !res.password;
    }
  }
  let pdf;
  try {
    pdf = await loadPdf(data);
  } catch (e) {
    setStatus(`Could not open ${name}: ${e.message || e}`, true);
    return;
  }
  const tab = {
    id: tabSeq++,
    title: name,
    filePath,
    sourcePath, // where it was opened from (differs from filePath for .udf/.epub)
    isEpub: fromEpub,
    epubBytes,
    bookMeta: epubRes?.meta || { title: name.replace(/\.(pdf|epub|udf)$/i, ''), author: '' },
    chapters: epubRes?.chapters || [],
    coverImage: epubRes?.coverImage || null,
    docKey: docKey(sourcePath || filePath, name, pdf.numPages),
    origBytes: data,
    pdf,
    password, // non-null: the file is password-protected and Save keeps it so
    passwordDirty: false,
    edits: [],
    formsDirty: false,
    structDirty: false,
    history: [],
    pageTexts: null,
    compareCache: {},
    view: null,
  };
  hookStorage(tab);
  tab.view = makeView(tab, paneEls[focusedPane]);
  await tab.view.init();
  hydrateJournalEdits(tab);
  tabs.push(tab);
  activateTab(tab);

  if (!fromEpub) {
    extractPdfOutline(pdf).then((outline) => {
      if (outline.length) {
        tab.chapters = outline;
        if (drawerVisible && tab === active) renderDrawer();
      }
    });
  }

  const savedRec = getRecord(tab.docKey);
  if (!window.testMode && savedRec?.lastPage > 1 && savedRec.lastPage <= pdf.numPages) {
    tab.view.scrollToPage(savedRec.lastPage);
  }
  syncDogEar(tab);

  if (fromUdf) setStatus(`${name.replace(/\.pdf$/i, '.udf')}: UYAP document, shown as PDF. Save creates a PDF copy.`);
  else if (fromEpub) setStatus(`${epubRes.meta?.title || name} · ${pdf.numPages} pages`);
  else if (password) setStatus(`${name}: unlocked — saving keeps it password-protected`);
  else if (droppedRestrictions) setStatus(`${name}: had permission restrictions (no open password) — they are not kept when you save`);
  return tab;
}

// Decrypt an encrypted PDF, asking for its password when the file needs one.
// Resolves to { bytes, password } (bytes null if it was not really
// encrypted), or null when the user cancels.
async function unlockPdf(data, name) {
  try {
    // Files that only restrict permissions open with an empty password.
    const bytes = await decryptPdf(data, '');
    return { bytes, password: '' };
  } catch (e) {
    if (!(e instanceof WrongPasswordError)) {
      setStatus(`Could not decrypt ${name}: ${e.message || e}`, true);
      return null;
    }
  }
  let result = null;
  const ok = await askPassword({
    mode: 'open',
    title: 'Password required',
    sub: `“${name}” is protected. Enter its password to open it.`,
    verify: async (pw) => {
      try {
        result = { bytes: await decryptPdf(data, pw), password: pw };
        return null;
      } catch (e) {
        if (e instanceof WrongPasswordError) return 'Incorrect password — try again.';
        return `Could not decrypt: ${e.message || e}`;
      }
    },
  });
  return ok ? result : null;
}

// ---------------------------------------------------------------- password dialog

let pwPending = null;

/**
 * mode 'open': one field; `verify(pw)` returns an error string to keep the
 *   dialog open, or null to accept. Resolves true/false.
 * mode 'set': new password + confirmation, plus "Remove password" when the
 *   tab already has one. Resolves { password } | { remove: true } | null.
 */
function askPassword({ mode, title, sub, verify = null, canRemove = false }) {
  if (pwPending) pwPending(null);
  const setMode = mode === 'set';
  $('pw-title').textContent = title;
  $('pw-sub').textContent = sub || '';
  $('pw-error').textContent = '';
  $('pw-input').value = '';
  $('pw-confirm').value = '';
  $('pw-input').placeholder = setMode ? 'New password' : 'Password';
  $('pw-confirm').classList.toggle('hidden', !setMode);
  $('pw-remove').classList.toggle('hidden', !(setMode && canRemove));
  $('pw-ok').textContent = setMode ? 'Protect' : 'Open';
  $('pw-modal').classList.remove('hidden');
  setTimeout(() => $('pw-input').focus(), 0);
  return new Promise((resolve) => {
    let busy = false;
    const finish = (value) => {
      pwPending = null;
      $('pw-card').onsubmit = null;
      $('pw-remove').onclick = null;
      $('pw-modal').classList.add('hidden');
      $('pw-input').value = '';
      $('pw-confirm').value = '';
      resolve(value);
    };
    pwPending = (v) => finish(mode === 'open' ? false : v);
    $('pw-remove').onclick = () => finish({ remove: true });
    $('pw-card').onsubmit = async (ev) => {
      ev.preventDefault();
      if (busy) return;
      const pw = $('pw-input').value;
      if (setMode) {
        if (!pw) { $('pw-error').textContent = 'Enter a password.'; return; }
        if (pw !== $('pw-confirm').value) { $('pw-error').textContent = 'The passwords do not match.'; return; }
        finish({ password: pw });
        return;
      }
      busy = true;
      $('pw-ok').disabled = true;
      $('pw-error').textContent = '';
      const err = await verify(pw);
      busy = false;
      $('pw-ok').disabled = false;
      if (err) {
        $('pw-error').textContent = err;
        $('pw-input').select();
        return;
      }
      finish(true);
    };
  });
}

function cancelPasswordDialog() {
  if (pwPending) { pwPending(null); return true; }
  return false;
}

$('pw-cancel').addEventListener('click', cancelPasswordDialog);
$('pw-close').addEventListener('click', cancelPasswordDialog);
$('pw-modal').addEventListener('pointerdown', (e) => { if (e.target === $('pw-modal')) cancelPasswordDialog(); });
// Keys typed in the dialog never reach the app's shortcuts.
$('pw-card').addEventListener('keydown', (e) => {
  if (e.key === 'Escape') cancelPasswordDialog();
  e.stopPropagation();
});

async function passwordCommand() {
  if (!active) return;
  const tab = active;
  if (tab.isEpub) { setStatus('Books opened from EPUB cannot be password-protected', true); return; }
  const res = await askPassword({
    mode: 'set',
    title: tab.password ? 'Change password' : 'Protect with password',
    sub: tab.password
      ? 'This PDF is password-protected. Set a new password, or remove it. Takes effect when you save.'
      : 'Anyone opening the saved PDF will need this password. It is encrypted with AES-256 — if you forget the password, the file cannot be recovered.',
    canRemove: !!tab.password,
  });
  if (!res) return;
  tab.password = res.remove ? null : res.password;
  tab.passwordDirty = true;
  renderTabBar();
  updateChrome();
  setStatus(res.remove ? 'Password will be removed when you save' : 'Password set — save to apply it');
}

// Bytes as they should be written to disk: encrypted when the tab has a password.
async function diskBytes(tab) {
  const bytes = await buildSavedPdf(tab);
  return tab.password ? await encryptPdf(bytes, tab.password) : bytes;
}

async function reformatEpub(tab, nextPrefs) {
  if (!tab?.isEpub || !tab.epubBytes) return;
  const prefs = { ...getEpubPrefs(), ...nextPrefs };
  try { localStorage.setItem('egpdf.epubPrefs', JSON.stringify(prefs)); } catch {}
  setStatus('Reflowing book…');
  const ratio = tab.pdf.numPages > 1 ? (tab.view.currentPageNum - 1) / (tab.pdf.numPages - 1) : 0;
  try {
    const res = await epubToPdf(tab.epubBytes, (file) => native.bundledFont(file), prefs);
    tab.chapters = res.chapters;
    tab.coverImage = res.coverImage;
    tab.bookMeta = res.meta;
    await reloadTab(tab, res.bytes, { edits: [], resetHistory: true });
    hydrateJournalEdits(tab);
    const targetPage = Math.max(1, Math.min(tab.pdf.numPages, Math.round(ratio * (tab.pdf.numPages - 1)) + 1));
    tab.view.scrollToPage(targetPage);
    syncDogEar(tab);
    if (drawerVisible && tab === active) renderDrawer();
    setStatus('');
  } catch (e) {
    console.error(e);
    setStatus(`Reflow failed: ${e.message || e}`, true);
  }
}

function hookStorage(tab) {
  tab.pdf.annotationStorage.onSetModified = () => {
    tab.formsDirty = true;
    renderTabBar();
  };
}

async function openPaths(paths) {
  for (const p of paths) {
    try {
      const buf = await native.readFile(p);
      await openBytes(new Uint8Array(buf), p.split(/[\\/]/).pop(), p);
    } catch {
      setStatus(`Could not read ${p}`, true);
    }
  }
}

function closeTab(tab) {
  if (isDirty(tab) && !confirm(`"${tab.title}" has unsaved changes. Close anyway?`)) return false;
  tabs.splice(tabs.indexOf(tab), 1);
  for (let i = 0; i < 2; i++) if (paneTabs[i] === tab) paneTabs[i] = null;
  tab.view.destroy();

  if (!tabs.length) {
    if (split) toggleSplit();
    active = null;
    updateChrome();
    renderTabBar();
    updatePaneUI();
    return true;
  }
  if (!paneTabs[0]) {
    const repl = tabs.find((t) => t !== paneTabs[1]);
    if (repl) showInPane(repl, 0);
  }
  if (split && !paneTabs[1]) {
    const repl = tabs.find((t) => t !== paneTabs[0]);
    if (repl) showInPane(repl, 1);
  }
  active = paneTabs[focusedPane];
  updateChrome();
  renderTabBar();
  updatePaneUI();
  return true;
}

// Listeners for any change to the open documents (opened, closed, switched,
// edited, saved) — the phone layout (mobile-ui.js) follows along through these.
const shellListeners = [];

function renderTabBar() {
  for (const cb of shellListeners) cb();
  const box = $('tabs');
  box.replaceChildren();
  for (const tab of tabs) {
    const el = document.createElement('div');
    el.className = 'tab' + (tab === active ? ' active' : '');
    el.innerHTML = `${isDirty(tab) ? '<span class="tab-dirty">•</span>' : ''}
      <span class="tab-title"></span><button class="tab-close" title="Close (Ctrl+W)">✕</button>`;
    el.querySelector('.tab-title').textContent = tab.title;
    el.title = tab.filePath || tab.title;
    el.addEventListener('mousedown', (e) => {
      if (e.target.classList.contains('tab-close')) return;
      if (e.button === 1) { e.preventDefault(); closeTab(tab); }
      else if (tab !== active) activateTab(tab);
    });
    el.querySelector('.tab-close').addEventListener('click', () => closeTab(tab));
    box.appendChild(el);
  }
}

// ---------------------------------------------------------------- reload / save

async function reloadTab(tab, bytes, { filePath = tab.filePath, edits = tab.edits, structDirty = false, resetHistory = false, changeInfo = null } = {}) {
  const scroll = tab.view.el.scrollTop;
  const scale = tab.view.scale;
  const fitMode = tab.view.fitMode;
  const viewMode = tab.view.viewMode;
  const coverPage = tab.view.coverPage;
  const pageNum = tab.view.currentPageNum;
  const paneIdx = paneTabs.indexOf(tab);
  tab.view.destroy();
  tab.pdf = await loadPdf(bytes);
  tab.origBytes = new Uint8Array(bytes);
  tab.filePath = filePath;
  if (filePath) tab.title = filePath.split(/[\\/]/).pop();
  tab.edits = edits;
  tab.formsDirty = false;
  tab.structDirty = structDirty;
  tab.pageTexts = null;
  tab.compareCache = {};
  if (resetHistory) tab.history = [];
  hookStorage(tab);
  tab.view = makeView(tab, paneEls[paneIdx >= 0 ? paneIdx : focusedPane], { viewMode, coverPage });
  tab.view.scale = scale;
  tab.view.fitMode = fitMode;
  await tab.view.init();
  if (isDisplayed(tab)) {
    tab.view.show();
    if (viewMode === 'book') tab.view.scrollToPage(Math.min(pageNum, tab.pdf.numPages));
    else tab.view.el.scrollTop = scroll;
  } else {
    tab.view.hide();
  }
  if (tab === active) updateChrome();
  if (sidebarVisible && tab === active) {
    if (changeInfo?.op === 'delete') {
      organizer.deleteThumb(changeInfo.index + 1, tab.pdf);
    } else if (changeInfo?.op === 'rotate') {
      organizer.rotateThumb(changeInfo.index + 1, tab.pdf);
    } else if (changeInfo?.op === 'reorder') {
      organizer.reorderThumb(changeInfo.from, changeInfo.to, tab.pdf, changeInfo.map);
    } else if (changeInfo?.op === 'insert') {
      organizer.insertThumbs(changeInfo.at, changeInfo.count, tab.pdf);
    } else {
      if (tab._thumbStore) tab._thumbStore.cache.clear();
      organizer.show(tab);
    }
  } else if (!changeInfo) {
    if (tab._thumbStore) tab._thumbStore.cache.clear();
  }
  renderTabBar();
}

let saving = false;
async function saveActive(saveAs = false) {
  if (!active || saving) return;
  commitActiveTextEdits();
  const tab = active;
  let target = tab.filePath;
  if (saveAs || !target) {
    target = await native.savePdfDialog(tab.title.endsWith('.pdf') ? tab.title : tab.title + '.pdf');
    if (!target) return;
  }
  saving = true;
  setStatus('Saving…');
  try {
    const bytes = await buildSavedPdf(tab);
    await native.writeFile(target, tab.password ? await encryptPdf(bytes, tab.password) : bytes);
    // the edits are now baked into the saved bytes — drop the overlays (the
    // tab keeps working on the plain bytes; only the file is encrypted)
    tab.passwordDirty = false;
    await reloadTab(tab, bytes, { filePath: target, edits: [], resetHistory: true });
    setStatus(`Saved  ${target}${tab.password ? '  (password-protected)' : ''}`);
  } catch (e) {
    console.error(e);
    setStatus(`Save failed: ${e.message || e}`, true);
  } finally {
    saving = false;
  }
}

// ---------------------------------------------------------------- structural ops

async function structuralOp(tab, opRunner) {
  if (!tab || saving) return;
  setStatus('Applying…');
  try {
    const baked = tab.formsDirty ? new Uint8Array(await tab.pdf.saveDocument()) : tab.origBytes;
    tab.history.push({
      bytes: baked,
      edits: tab.edits.map((e) => ({ ...e })),
      structDirty: tab.structDirty || tab.formsDirty,
    });
    if (tab.history.length > 5) tab.history.shift();
    const res = await opRunner(baked);
    const newEdits = [];
    for (const e of tab.edits) {
      const np = res.map(e.page);
      if (np !== null) newEdits.push({ ...e, page: np });
    }
    await reloadTab(tab, res.bytes, { edits: newEdits, structDirty: true, changeInfo: res });
    setStatus('');
  } catch (e) {
    console.error(e);
    tab.history.pop();
    setStatus(`Could not modify pages: ${e.message || e}`, true);
  }
}

// OCR the given pages (or, with no argument, every page lacking a text
// layer). Runs as a structural op, so Ctrl+Z undoes it until the next save.
async function runOcr(pageNums = null) {
  if (!active || saving) return;
  const tab = active;
  let pages = pageNums;
  if (!pages) {
    setStatus('Looking for scanned pages…');
    pages = await scannedPages(tab.pdf);
    if (!pages.length) {
      setStatus('No scanned pages found — every page already has a text layer');
      return;
    }
  } else {
    for (const n of pages) {
      if (await pageHasText(tab.pdf, n)
        && !confirm(`Page ${n} already contains text. Run OCR on it anyway?`)) return;
    }
  }
  const stats = {};
  await structuralOp(tab, (b) =>
    ocrRun(b, pages, (i, total) => setStatus(`OCR — page ${i}/${total}…`), stats));
  if (stats.words != null) {
    setStatus(`OCR done — ${stats.words} words recognized on ${pages.length} page${pages.length > 1 ? 's' : ''}`);
  }
}

// ---------------------------------------------------------------- area OCR

let ocrAreaBusy = false;

function showOcrPopup(text, sub = '') {
  $('ocr-popup-sub').textContent = sub;
  $('ocr-popup-text').value = text;
  $('ocr-popup').classList.remove('hidden');
  $('ocr-popup-text').focus();
  $('ocr-popup-text').select();
}

function closeOcrPopup() {
  $('ocr-popup').classList.add('hidden');
}

async function extractAreaText(tab, pageNum, rect) {
  if (ocrAreaBusy) return null;
  ocrAreaBusy = true;
  setStatus('Reading the selected area…');
  try {
    const text = await ocrArea(tab.pdf, pageNum, rect);
    if (!text) {
      setStatus('No text could be recognized in that area', true);
      return '';
    }
    const words = text.split(/\s+/).filter(Boolean).length;
    showOcrPopup(text, `page ${pageNum} · ${words} word${words === 1 ? '' : 's'}`);
    setStatus('');
    return text;
  } catch (e) {
    console.error(e);
    setStatus(`Could not read the area: ${e.message || e}`, true);
    return null;
  } finally {
    ocrAreaBusy = false;
  }
}

onOcrArea((tab, pageNum, rect) => { extractAreaText(tab, pageNum, rect); });

$('ocr-popup-close').addEventListener('click', closeOcrPopup);
$('ocr-popup').addEventListener('pointerdown', (e) => {
  if (e.target === $('ocr-popup')) closeOcrPopup();
});
$('ocr-copy').addEventListener('click', async () => {
  try {
    await navigator.clipboard.writeText($('ocr-popup-text').value);
    $('ocr-copy').textContent = 'Copied';
    setTimeout(() => { $('ocr-copy').textContent = 'Copy'; }, 1200);
  } catch {
    setStatus('Could not access the clipboard', true);
  }
});

async function structuralUndo(tab) {
  if (!tab || !tab.history.length) return false;
  const h = tab.history.pop();
  await reloadTab(tab, h.bytes, { edits: h.edits, structDirty: h.structDirty });
  setStatus('Page change undone');
  return true;
}

function undo() {
  if (!active) return;
  if (!undoLast(active)) structuralUndo(active);
}

const organizer = new Organizer({
  el: $('sidebar'),
  onSelect: (n) => active?.view.scrollToPage(n),
  onRotate: (n) => structuralOp(active, (b) => rotatePage(b, n - 1)),
  onOcr: (n) => runOcr([n]),
  onDelete: (n) => {
    if (!active) return;
    if (confirm(`Delete page ${n}? (Ctrl+Z restores it until you save)`)) {
      structuralOp(active, (b) => deletePage(b, n - 1));
    }
  },
  onReorder: (from, to) => structuralOp(active, (b) => reorderPages(b, from, to)),
});

function toggleSidebar(force = null) {
  sidebarVisible = force !== null ? !!force : !sidebarVisible;
  $('sidebar').classList.toggle('hidden', !sidebarVisible);
  if (sidebarVisible) organizer.show(active);
  else organizer.show(null);
  refitAll();
}

// ---------------------------------------------------------------- compare

async function runCompare() {
  if (!split) toggleSplit();
  const [ta, tb] = paneTabs;
  if (!ta || !tb || ta === tb) {
    setStatus('Open two different documents side by side, then press Compare', true);
    return null;
  }
  setStatus('Comparing…');
  let res;
  try {
    res = await compareDocs(ta.pdf, tb.pdf, ta.compareCache, tb.compareCache);
  } catch (e) {
    setStatus(`Compare failed: ${e.message || e}`, true);
    return null;
  }
  renderComparePanel(res, ta, tb);
  setStatus('');
  return res;
}

function renderComparePanel(res, ta, tb) {
  $('compare-panel').classList.remove('hidden');
  $('compare-title').textContent = `${ta.title}  ↔  ${tb.title}`;
  const list = $('compare-list');
  list.replaceChildren();
  if (res.tooDifferent) {
    $('compare-sub').textContent = '';
    list.innerHTML = '<div class="compare-note">The documents differ too much for a word-level comparison.</div>';
    return;
  }
  if (res.identical) {
    $('compare-sub').textContent = 'text is identical';
    list.innerHTML = '<div class="compare-note">No text differences found. (Images and formatting are not compared.)</div>';
    return;
  }
  $('compare-sub').textContent =
    `${res.hunks.length} difference${res.hunks.length === 1 ? '' : 's'} · text only`;
  for (const h of res.hunks) {
    const row = document.createElement('div');
    row.className = 'hunk';
    const pg = document.createElement('span');
    pg.className = 'hunk-page';
    pg.textContent = `p.${h.pageA} → p.${h.pageB}`;
    const body = document.createElement('span');
    body.className = 'hunk-body';
    const add = (tag, cls, text) => {
      if (!text) return;
      const el = document.createElement(tag);
      if (cls) el.className = cls;
      el.textContent = text;
      body.appendChild(el);
      body.appendChild(document.createTextNode(' '));
    };
    add('span', 'ctx', h.ctxBefore ? '…' + h.ctxBefore : '');
    add('del', '', h.del);
    add('ins', '', h.ins);
    add('span', 'ctx', h.ctxAfter ? h.ctxAfter + '…' : '');
    row.append(pg, body);
    row.addEventListener('click', () => {
      paneTabs[0]?.view.scrollToPage(h.pageA);
      paneTabs[1]?.view.scrollToPage(h.pageB);
    });
    list.appendChild(row);
  }
}

function closeComparePanel() {
  $('compare-panel').classList.add('hidden');
}

// ---------------------------------------------------------------- combine

// Copy pages (1-based) from one open tab into another at a 0-based index. Runs
// as a structural op on the target (undoable, remaps its overlay edits); the
// source is untouched. The copy comes from the source's *saved* form, so its
// edits/redactions come across baked in.
async function combineInsert(targetTab, sourceTab, pages, atIndex) {
  const srcBytes = await buildSavedPdf(sourceTab);
  const indices = pages.map((p) => p - 1);
  await structuralOp(targetTab, (b) => insertPagesFrom(b, srcBytes, indices, atIndex));
  setStatus(`Copied ${pages.length} page${pages.length === 1 ? '' : 's'} from “${sourceTab.title}” into “${targetTab.title}” · Ctrl+Z to undo`);
}

const combine = new Combine({
  el: $('combine-overlay'),
  colsEl: $('combine-cols'),
  previewEl: $('combine-preview'),
  getTabs: () => tabs,
  onInsert: combineInsert,
});

function openCombine() {
  if (tabs.length < 2) {
    setStatus('Open at least two PDFs, then use Combine to drag pages between them', true);
    return;
  }
  combine.open();
}

// ---------------------------------------------------------------- printing

let printing = false;
async function printActive() {
  if (!active || printing || isPrintPreviewOpen()) return;
  printing = true;
  try {
    await openPrintPreview(active, setStatus);
  } catch (e) {
    console.error(e);
    setStatus(`Print failed: ${e.message || e}`, true);
  } finally {
    printing = false;
  }
}

// ---------------------------------------------------------------- selection popup

let popupTab = null;
let selectionSuppressed = false;

function findTabForNode(node) {
  const el = node?.nodeType === 3 ? node.parentElement : node;
  const scrollEl = el?.closest?.('.doc-scroll');
  if (!scrollEl) return null;
  return tabs.find((t) => t.view.el === scrollEl) || null;
}

function hideSelectionPopup() {
  $('selection-popup').classList.add('hidden');
  popupTab = null;
}

function setSelectionSuppressed(on) {
  selectionSuppressed = !!on;
  if (selectionSuppressed) hideSelectionPopup();
}

function updateSelectionPopup() {
  if (selectionSuppressed) {
    hideSelectionPopup();
    return;
  }
  const sel = window.getSelection();
  const popup = $('selection-popup');
  if (!sel || sel.isCollapsed || !sel.rangeCount || editState.tool !== 'select') {
    hideSelectionPopup();
    return;
  }
  const anchorEl = sel.anchorNode?.nodeType === 3 ? sel.anchorNode.parentElement : sel.anchorNode;
  if (!anchorEl?.closest?.('.textLayer')) { hideSelectionPopup(); return; }
  const tab = findTabForNode(sel.anchorNode);
  if (!tab) { hideSelectionPopup(); return; }

  // Compute the full bounding union of all selected lines so the popup never
  // covers the selected passage, teardrop handles, or Android magnifier loupe.
  let minTop = Infinity, maxBottom = -Infinity, minLeft = Infinity, maxRight = -Infinity;
  for (let i = 0; i < sel.rangeCount; i++) {
    for (const r of sel.getRangeAt(i).getClientRects()) {
      if (r.width < 1 || r.height < 1) continue;
      if (r.top < minTop) minTop = r.top;
      if (r.bottom > maxBottom) maxBottom = r.bottom;
      if (r.left < minLeft) minLeft = r.left;
      if (r.right > maxRight) maxRight = r.right;
    }
  }
  if (!Number.isFinite(minTop)) { hideSelectionPopup(); return; }

  popupTab = tab;
  popup.classList.remove('hidden');
  const w = popup.offsetWidth, h = popup.offsetHeight;
  const isMobile = document.documentElement.classList.contains('mobile');
  const minSafeTop = isMobile ? 56 : 92;
  const clearanceAbove = isMobile ? 24 : 10;
  const clearanceBelow = isMobile ? 42 : 10;

  let top = minTop - h - clearanceAbove;
  if (top < minSafeTop) {
    const below = maxBottom + clearanceBelow;
    top = below + h + 8 <= window.innerHeight ? below : Math.max(8, minSafeTop);
  }
  const cx = (minLeft + maxRight) / 2;
  popup.style.top = Math.min(window.innerHeight - h - 8, Math.max(8, top)) + 'px';
  popup.style.left = Math.min(window.innerWidth - w - 8, Math.max(8, cx - w / 2)) + 'px';
}

document.addEventListener('pointerup', () => {
  if (!document.documentElement.classList.contains('mobile')) {
    setTimeout(updateSelectionPopup, 10);
  }
});
document.addEventListener('selectionchange', () => {
  if (window.getSelection()?.isCollapsed) hideSelectionPopup();
});
document.addEventListener('scroll', hideSelectionPopup, true);

function highlightSelectionWithColor(tab, color = 'yellow', noteText = '') {
  if (!tab) return null;
  const journalId = `hl_${Date.now()}_${Math.random().toString(36).slice(2, 7)}`;
  const res = addSelectionHighlight(tab, { kind: 'highlight', color, journalId, note: noteText });
  if (!res.count) return null;
  const entry = addHighlight(tab.docKey, {
    id: journalId,
    page: res.page,
    color,
    quote: res.quote,
    note: noteText,
    rects: res.rects,
    chapter: chapterForPage(tab, res.page),
  }, {
    title: tab.bookMeta?.title || tab.title,
    author: tab.bookMeta?.author || '',
    numPages: tab.pdf.numPages,
  });
  if (drawerVisible && tab === active) renderDrawer();
  return { ...res, entry };
}

// keep the selection alive when clicking popup buttons
$('selection-popup').addEventListener('pointerdown', (e) => e.preventDefault());
$('selection-popup').querySelectorAll('.sp-color').forEach((btn) => {
  btn.addEventListener('click', () => {
    if (popupTab) highlightSelectionWithColor(popupTab, btn.dataset.color || 'yellow');
    hideSelectionPopup();
  });
});
$('selection-popup').querySelector('.sp-note').addEventListener('click', () => {
  const tab = popupTab;
  if (!tab) return;
  const res = highlightSelectionWithColor(tab, 'yellow');
  hideSelectionPopup();
  if (res) {
    openQuickNote({
      tab,
      page: res.page,
      quote: res.quote,
      highlightId: res.entry?.id,
      color: 'yellow',
    });
  }
});
$('selection-popup').querySelector('.sp-redact').addEventListener('click', () => {
  if (popupTab) addSelectionRects(popupTab, 'redact');
  hideSelectionPopup();
});
$('selection-popup').querySelector('.sp-edittext').addEventListener('click', () => {
  if (popupTab) editTextFromSelection(popupTab);
  hideSelectionPopup();
});

// ---------------------------------------------------------------- reader drawer & quick note

let drawerVisible = false;
let drawerTab = 'toc'; // 'toc' | 'bookmarks' | 'notes'
let drawerColorFilter = 'all';

function toggleDrawer(force = null, initialTab = null) {
  if (initialTab) drawerTab = initialTab;
  drawerVisible = force !== null ? !!force : !drawerVisible;
  $('reader-drawer').classList.toggle('hidden', !drawerVisible);
  $('btn-journal')?.classList.toggle('active', drawerVisible);
  if (drawerVisible) renderDrawer();
}

function renderDrawer() {
  const tab = active;
  const body = $('drawer-body');
  if (!tab) {
    $('drawer-title').textContent = 'Notebook';
    $('drawer-sub').textContent = '';
    body.replaceChildren();
    return;
  }
  const rec = getRecord(tab.docKey) || { bookmarks: [], highlights: [], notes: [] };
  const chapters = tab.chapters || [];
  const curPage = tab.view.currentPageNum;
  const pct = Math.round((curPage / Math.max(1, tab.pdf.numPages)) * 100);
  $('drawer-title').textContent = tab.bookMeta?.title || tab.title.replace(/\.(pdf|epub|udf)$/i, '');
  $('drawer-sub').textContent = `${tab.bookMeta?.author ? tab.bookMeta.author + ' · ' : ''}Page ${curPage} of ${tab.pdf.numPages} (${pct}%)`;
  $('db-toc').textContent = chapters.length;
  $('db-bm').textContent = rec.bookmarks?.length || 0;
  $('db-notes').textContent = (rec.highlights?.length || 0) + (rec.notes?.length || 0);

  document.querySelectorAll('.drawer-tab').forEach((b) =>
    b.classList.toggle('active', b.dataset.dtab === drawerTab));
  $('drawer-filters').classList.toggle('hidden', drawerTab !== 'notes');
  body.replaceChildren();

  if (drawerTab === 'toc') {
    if (!chapters.length) {
      body.innerHTML = '<div class="drawer-empty">No chapter outline found in this document.</div>';
      return;
    }
    let activeIdx = -1;
    chapters.forEach((c, idx) => { if (c.page <= curPage) activeIdx = idx; });
    chapters.forEach((c, idx) => {
      const btn = document.createElement('button');
      btn.className = 'drawer-toc-row' + (idx === activeIdx ? ' current' : '');
      btn.style.paddingLeft = `${10 + (c.level || 0) * 14}px`;
      btn.innerHTML = '<span class="drawer-toc-title"></span><span class="drawer-toc-page"></span>';
      btn.querySelector('.drawer-toc-title').textContent = c.title;
      btn.querySelector('.drawer-toc-page').textContent = `p. ${c.page}`;
      btn.addEventListener('click', () => {
        tab.view.scrollToPage(c.page);
        if (document.documentElement.classList.contains('mobile')) toggleDrawer(false);
        else renderDrawer();
      });
      body.appendChild(btn);
    });
    return;
  }

  if (drawerTab === 'bookmarks') {
    const bms = [...(rec.bookmarks || [])].sort((a, b) => a.page - b.page);
    if (!bms.length) {
      body.innerHTML = '<div class="drawer-empty">No bookmarks yet. Click or tap the top-right corner of a page in Book view to fold a dog-ear bookmark.</div>';
      return;
    }
    for (const bm of bms) {
      const card = document.createElement('div');
      card.className = 'drawer-item';
      card.innerHTML = `
        <div class="drawer-item-head">
          <button class="drawer-jump"></button>
          <span class="drawer-bm-ch"></span>
          <button class="drawer-del" title="Remove bookmark">✕</button>
        </div>`;
      card.querySelector('.drawer-jump').textContent = `Page ${bm.page}`;
      card.querySelector('.drawer-bm-ch').textContent = bm.chapter || '';
      card.querySelector('.drawer-jump').addEventListener('click', () => {
        tab.view.scrollToPage(bm.page);
        if (document.documentElement.classList.contains('mobile')) toggleDrawer(false);
      });
      card.querySelector('.drawer-del').addEventListener('click', () => {
        toggleBookmark(tab.docKey, bm.page, bm.chapter);
        syncDogEar(tab);
        renderDrawer();
      });
      body.appendChild(card);
    }
    return;
  }

  // Notes & Highlights
  const q = ($('drawer-filter-q').value || '').trim().toLowerCase();
  const combined = [
    ...(rec.highlights || []).map((h) => ({ kind: 'highlight', ...h })),
    ...(rec.notes || []).map((n) => ({ kind: 'note', ...n })),
  ].sort((a, b) => (a.page - b.page) || ((a.createdAt || 0) - (b.createdAt || 0)));

  const filtered = combined.filter((it) => {
    if (drawerColorFilter === 'note' && it.kind !== 'note' && !it.note) return false;
    if (['yellow', 'green', 'blue', 'pink'].includes(drawerColorFilter)) {
      if (it.kind !== 'highlight' || (it.color || 'yellow') !== drawerColorFilter) return false;
    }
    if (q) {
      const hay = `${it.quote || ''} ${it.note || ''} ${it.text || ''} ${it.chapter || ''}`.toLowerCase();
      if (!hay.includes(q)) return false;
    }
    return true;
  });

  if (!filtered.length) {
    body.innerHTML = '<div class="drawer-empty">Select text to highlight or add a note — everything you mark is saved here for future reference.</div>';
    return;
  }

  for (const it of filtered) {
    const card = document.createElement('div');
    card.className = 'drawer-item';
    const dotCls = it.kind === 'note' ? 'note' : `hl-${it.color || 'yellow'}`;
    card.innerHTML = `
      <div class="drawer-item-head">
        <span class="drawer-dot ${dotCls}"></span>
        <button class="drawer-jump"></button>
        <span class="drawer-loc-ch"></span>
        <button class="drawer-del" title="Delete">✕</button>
      </div>`;
    card.querySelector('.drawer-jump').textContent = `p. ${it.page}`;
    card.querySelector('.drawer-loc-ch').textContent = it.chapter ? `· ${it.chapter}` : '';
    card.querySelector('.drawer-jump').addEventListener('click', () => {
      tab.view.scrollToPage(it.page);
      tab.view.pulseJournalItem(it.id);
      if (document.documentElement.classList.contains('mobile')) toggleDrawer(false);
    });
    card.querySelector('.drawer-del').addEventListener('click', () => {
      if (it.kind === 'highlight') removeHighlight(tab.docKey, it.id);
      else removeNote(tab.docKey, it.id);
      removeEditsByJournalId(tab, it.id);
      renderDrawer();
    });
    if (it.quote) {
      const bq = document.createElement('blockquote');
      bq.className = 'drawer-quote';
      bq.textContent = it.quote;
      card.appendChild(bq);
    }
    const noteText = it.kind === 'note' ? it.text : it.note;
    if (noteText) {
      const nb = document.createElement('div');
      nb.className = 'drawer-note-body';
      nb.textContent = noteText;
      card.appendChild(nb);
    }
    const editBtn = document.createElement('button');
    editBtn.className = 'drawer-note-edit';
    editBtn.textContent = noteText ? 'Edit note' : '+ Add note';
    editBtn.addEventListener('click', () => {
      const ta = document.createElement('textarea');
      ta.className = 'drawer-note-editor';
      ta.rows = 3;
      ta.value = noteText || '';
      editBtn.replaceWith(ta);
      ta.focus();
      const saveEdit = () => {
        const val = ta.value.trim();
        if (it.kind === 'highlight') updateHighlight(tab.docKey, it.id, { note: val });
        else if (val) updateNote(tab.docKey, it.id, { text: val });
        renderDrawer();
      };
      ta.addEventListener('blur', saveEdit);
      ta.addEventListener('keydown', (ev) => {
        if (ev.key === 'Enter' && (ev.ctrlKey || ev.metaKey)) { ev.preventDefault(); ta.blur(); }
        else if (ev.key === 'Escape') renderDrawer();
      });
    });
    card.appendChild(editBtn);
    body.appendChild(card);
  }
}

$('drawer-close')?.addEventListener('click', () => toggleDrawer(false));
document.querySelectorAll('.drawer-tab').forEach((btn) => {
  btn.addEventListener('click', () => {
    drawerTab = btn.dataset.dtab;
    renderDrawer();
  });
});
$('drawer-filter-q')?.addEventListener('input', renderDrawer);
document.querySelectorAll('#drawer-color-pills .dcp').forEach((btn) => {
  btn.addEventListener('click', () => {
    drawerColorFilter = btn.dataset.filter;
    document.querySelectorAll('#drawer-color-pills .dcp').forEach((b) =>
      b.classList.toggle('active', b === btn));
    renderDrawer();
  });
});
$('drawer-export-md')?.addEventListener('click', async () => {
  if (!active) return;
  const rec = getRecord(active.docKey) || { bookmarks: [], highlights: [], notes: [] };
  const md = exportMarkdown(active.bookMeta?.title || active.title, active.bookMeta?.author || '', rec);
  try {
    await navigator.clipboard.writeText(md);
    setStatus('Notes & highlights copied as Markdown');
  } catch {
    setStatus('Could not access clipboard', true);
  }
});

// Quick Note Modal
let qnContext = null;

function openQuickNote(ctx = {}) {
  const tab = ctx.tab || active;
  if (!tab) return;
  const page = ctx.page || tab.view.currentPageNum;
  qnContext = {
    tab,
    page,
    quote: ctx.quote || '',
    highlightId: ctx.highlightId || null,
    color: ctx.color || 'yellow',
  };
  $('qn-title').textContent = qnContext.highlightId ? 'Note on Highlight' : 'Add Book Note';
  const ch = chapterForPage(tab, page);
  $('qn-loc').textContent = `Page ${page}${ch ? ` · ${ch}` : ''}`;
  const qEl = $('qn-quote');
  if (qnContext.quote) {
    qEl.textContent = qnContext.quote;
    qEl.classList.remove('hidden');
  } else {
    qEl.classList.add('hidden');
  }
  const cEl = $('qn-colors');
  cEl.classList.toggle('hidden', !qnContext.highlightId);
  cEl.querySelectorAll('.sp-color').forEach((b) =>
    b.classList.toggle('active', b.dataset.color === qnContext.color));
  $('qn-input').value = '';
  $('quick-note-modal').classList.remove('hidden');
  setTimeout(() => $('qn-input').focus(), 20);
}

function closeQuickNote() {
  $('quick-note-modal').classList.add('hidden');
  qnContext = null;
}

$('qn-colors')?.addEventListener('click', (e) => {
  const b = e.target.closest('.sp-color');
  if (!b || !qnContext) return;
  qnContext.color = b.dataset.color || 'yellow';
  $('qn-colors').querySelectorAll('.sp-color').forEach((x) =>
    x.classList.toggle('active', x === b));
  if (qnContext.highlightId) {
    updateHighlight(qnContext.tab.docKey, qnContext.highlightId, { color: qnContext.color });
    recolorEditsByJournalId(qnContext.tab, qnContext.highlightId, qnContext.color);
    if (drawerVisible) renderDrawer();
  }
});
$('qn-close')?.addEventListener('click', closeQuickNote);
$('qn-cancel')?.addEventListener('click', closeQuickNote);
$('quick-note-modal')?.addEventListener('pointerdown', (e) => {
  if (e.target === $('quick-note-modal')) closeQuickNote();
});
$('qn-save')?.addEventListener('click', () => {
  if (!qnContext) return;
  const text = $('qn-input').value.trim();
  const { tab, page, quote, highlightId } = qnContext;
  if (!text) { closeQuickNote(); return; }
  if (highlightId) {
    updateHighlight(tab.docKey, highlightId, { note: text });
    for (const ed of tab.edits) {
      if (ed.journalId === highlightId) ed.note = text;
    }
    setStatus('Note attached to highlight');
  } else {
    const ch = chapterForPage(tab, page);
    const id = `nt_${Date.now()}_${Math.random().toString(36).slice(2, 7)}`;
    addNote(tab.docKey, {
      id, page, x: 56, yTop: 560, text, quote, author: getNoteAuthor(), chapter: ch,
    }, {
      title: tab.bookMeta?.title || tab.title,
      author: tab.bookMeta?.author || '',
      numPages: tab.pdf.numPages,
    });
    createNoteAt(tab, page, 56, 560, { text, quote, journalId: id });
    setStatus(`Note saved on page ${page}`);
  }
  if (drawerVisible && tab === active) renderDrawer();
  closeQuickNote();
});
$('qn-input')?.addEventListener('keydown', (e) => {
  if (e.key === 'Escape') { e.stopPropagation(); closeQuickNote(); }
  else if (e.key === 'Enter' && (e.ctrlKey || e.metaKey)) { e.preventDefault(); $('qn-save').click(); }
});

// ---------------------------------------------------------------- ui glue

function setStatus(msg, isError = false) {
  const el = $('status-left');
  el.textContent = msg || '';
  el.style.color = isError ? 'var(--danger)' : '';
}

function updateZoomLabel() {
  const el = $('zoom-input');
  if (document.activeElement === el) return; // don't clobber a value being typed
  el.value = active ? Math.round(active.view.scale * 100) + '%' : '100%';
}

function applyTypedZoom() {
  const el = $('zoom-input');
  const n = parseInt(el.value.replace('%', '').trim(), 10);
  if (active && n >= 20 && n <= 600) active.view.setZoom(n / 100);
  el.blur();
  // refresh explicitly — the blur event alone isn't delivered reliably when
  // the window is unfocused (e.g. during the self-test)
  updateZoomLabel();
}

function zoomBy(f) {
  if (!active) return;
  active.view.setZoom(active.view.scale * f);
  updateZoomLabel();
}

const search = new Search(() => active, $('search-status'));

function toggleSearch(show) {
  const bar = $('searchbar');
  if (show) {
    bar.classList.remove('hidden');
    $('search-input').focus();
    $('search-input').select();
  } else {
    bar.classList.add('hidden');
    search.close();
  }
}

async function startImageTool() {
  const img = await native.pickImage();
  if (!img) { setTool('select'); return; }
  const probe = new Image();
  probe.src = `data:${img.mime};base64,${img.data}`;
  await probe.decode().catch(() => {});
  editState.pendingImage = {
    data: img.data, mime: img.mime,
    naturalW: probe.naturalWidth || 300, naturalH: probe.naturalHeight || 300,
  };
  setTool('image');
}

// ---------------------------------------------------------------- wiring

applyIcons({
  'btn-sidebar': 'sidebar', 'btn-rotate-doc': 'rotate', 'btn-ocr': 'ocr',
  'btn-open': 'open', 'btn-save': 'save', 'btn-saveas': 'saveas', 'btn-print': 'print',
  'btn-password': 'lock',
  'btn-zoom-out': 'zoomout', 'btn-zoom-in': 'zoomin', 'btn-fit': 'fit', 'btn-book': 'book',
  'btn-journal': 'journal',
  'btn-split': 'split', 'btn-compare': 'compare', 'btn-combine': 'combine',
  'btn-split-pdf': 'splitPdf',
  'tool-select': 'select', 'tool-redact': 'redact', 'tool-whiteout': 'whiteout',
  'tool-highlight': 'highlight', 'tool-text': 'text', 'tool-image': 'image',
  'tool-note': 'note', 'tool-ocrarea': 'ocrarea',
  'btn-undo': 'undo', 'btn-search': 'search',
});

const openDialog = async () => { const ps = await native.openPdfDialog(); if (ps.length) openPaths(ps); };
$('btn-open').addEventListener('click', openDialog);
$('btn-newtab').addEventListener('click', openDialog);
$('btn-open-empty').addEventListener('click', openDialog);
$('btn-save').addEventListener('click', () => saveActive(false));
$('btn-saveas').addEventListener('click', () => saveActive(true));
$('btn-print').addEventListener('click', printActive);
$('btn-password').addEventListener('click', passwordCommand);
$('btn-zoom-in').addEventListener('click', () => zoomBy(1.15));
$('btn-zoom-out').addEventListener('click', () => zoomBy(1 / 1.15));
$('btn-fit').addEventListener('click', () => {
  if (!active) return;
  active.view.setZoom(active.view.computeFitScale(), true);
  updateZoomLabel();
});
$('btn-book')?.addEventListener('click', () => toggleBookMode());
$('btn-journal')?.addEventListener('click', () => toggleDrawer());
$('btn-sidebar').addEventListener('click', toggleSidebar);
$('btn-rotate-doc').addEventListener('click', () => structuralOp(active, (b) => rotateAllPages(b)));
$('btn-ocr').addEventListener('click', () => runOcr());
$('btn-split').addEventListener('click', toggleSplit);
$('btn-compare').addEventListener('click', runCompare);
$('btn-combine').addEventListener('click', openCombine);
$('combine-close').addEventListener('click', () => combine.close());
$('combine-done').addEventListener('click', () => combine.close());
$('compare-close').addEventListener('click', closeComparePanel);

const splitPdf = new SplitPdf({
  el: $('split-overlay'),
  getActiveTab: () => active,
  onExtractToTab: async (tab, pageNums) => {
    setStatus('Extracting pages…');
    try {
      const baked = await buildSavedPdf(tab);
      const zeroBased = pageNums.map((n) => n - 1);
      const bytes = await extractPages(baked, zeroBased);
      const baseName = (tab.title || 'document').replace(/\.pdf$/i, '');
      await openBytes(bytes, `${baseName}-extracted.pdf`);
      setStatus(`Extracted ${pageNums.length} page${pageNums.length === 1 ? '' : 's'} to new tab`);
    } catch (e) {
      console.error(e);
      setStatus(`Extract failed: ${e.message || e}`, true);
    }
  },
  onSaveExtracted: async (tab, pageNums) => {
    const baseName = (tab.title || 'document').replace(/\.pdf$/i, '');
    const defaultName = `${baseName}-extracted.pdf`;
    const target = await native.savePdfDialog(defaultName);
    if (!target) return;
    setStatus('Extracting and saving…');
    try {
      const baked = await buildSavedPdf(tab);
      const zeroBased = pageNums.map((n) => n - 1);
      const bytes = await extractPages(baked, zeroBased);
      await native.writeFile(target, bytes);
      await openPaths([target]);
      setStatus(`Saved ${target}`);
    } catch (e) {
      console.error(e);
      setStatus(`Save failed: ${e.message || e}`, true);
    }
  },
});
$('btn-split-pdf').addEventListener('click', () => {
  if (active) splitPdf.open();
});

const updates = initUpdates({ native, setStatus });
$('btn-undo').addEventListener('click', undo);
$('btn-search').addEventListener('click', () => toggleSearch($('searchbar').classList.contains('hidden')));

paneEls.forEach((pane, i) => {
  pane.addEventListener('pointerdown', () => {
    if (focusedPane !== i) focusPane(i);
  }, true);
  pane.querySelector('.pane-open-btn').addEventListener('click', () => {
    focusPane(i);
    openDialog();
  });
  pane.querySelector('.page-nav-up').addEventListener('click', () => {
    paneTabs[i]?.view.stepPage(-1);
  });
  pane.querySelector('.page-nav-down').addEventListener('click', () => {
    paneTabs[i]?.view.stepPage(1);
  });
  pane.querySelector('.pane-close-btn')?.addEventListener('click', (e) => {
    e.stopPropagation();
    if (i === 1) {
      toggleSplit(false);
    } else {
      if (paneTabs[1]) showInPane(paneTabs[1], 0);
      toggleSplit(false);
    }
  });
});

// Desktop/Web Book Mode click-to-turn on left/right thirds
let bookClickDown = null;
$('viewer-root').addEventListener('pointerdown', (e) => {
  if (document.documentElement.classList.contains('mobile') || e.button !== 0) {
    bookClickDown = null;
    return;
  }
  bookClickDown = [e.clientX, e.clientY];
});
$('viewer-root').addEventListener('click', (e) => {
  if (document.documentElement.classList.contains('mobile')) return;
  if (editState.tool !== 'select' || !active?.view.isBookMode()) return;
  if (e.target.closest('a, button, input, textarea, select, .annotationLayer a, .annotationLayer button, .annotationLayer input, .annotationLayer textarea, .annotationLayer select, .annotationLayer .textAnnotation, .annotationLayer .popup, .edit-item, .note-card, #selection-popup')) return;
  if (bookClickDown && Math.hypot(e.clientX - bookClickDown[0], e.clientY - bookClickDown[1]) >= 6) return;
  const sel = window.getSelection();
  if (sel && !sel.isCollapsed) return;
  const scrollEl = e.target.closest('.doc-scroll');
  if (!scrollEl || scrollEl !== active.view.el) return;
  if (!active.view.fitMode && scrollEl.classList.contains('book-zoomed')) return;
  const r = scrollEl.getBoundingClientRect();
  const rx = (e.clientX - r.left) / Math.max(1, r.width);
  if (rx < 0.32 && active.view.canStep(-1)) active.view.stepPage(-1);
  else if (rx > 0.68 && active.view.canStep(1)) active.view.stepPage(1);
});

for (const btn of document.querySelectorAll('.tool')) {
  btn.addEventListener('click', () => {
    const tool = btn.dataset.tool;
    if (tool === 'image') startImageTool();
    else setTool(tool);
  });
}

function updateTextControls() {
  const show = editState.tool === 'text' || editState.selected?.edit.kind === 'text';
  $('text-size').classList.toggle('visible', show);
  $('text-font').classList.toggle('visible', show);
}

onToolChanged((tool) => {
  if (tool !== 'select') hideSelectionPopup();
  document.querySelectorAll('.tool').forEach((b) =>
    b.classList.toggle('active', b.dataset.tool === tool));
  updateTextControls();
  setStatus(TOOL_HINTS[tool] ?? '');
});

onEditsChanged(() => {
  renderTabBar();
  updateTextControls();
});

$('text-size').addEventListener('change', (e) => applyTextSize(+e.target.value));
$('text-font').addEventListener('change', (e) => applyFontFamily(e.target.value));

let availableFonts = [];
(async () => {
  availableFonts = await detectAvailableFonts(native);
  const sel = $('text-font');
  sel.replaceChildren();
  for (const f of availableFonts) {
    const o = document.createElement('option');
    o.value = o.textContent = f.name;
    o.style.fontFamily = `"${f.name}"`;
    sel.appendChild(o);
  }
  const def = availableFonts.some((f) => f.name === 'Arial') ? 'Arial' : availableFonts[0].name;
  sel.value = def;
  editState.fontFamily = def;
})();

$('page-input').addEventListener('keydown', (e) => {
  if (e.key === 'Enter' && active) {
    const n = parseInt(e.target.value, 10);
    if (n >= 1) active.view.scrollToPage(n);
    e.target.blur();
  }
});

// zoom field: type a percentage, Enter applies, Esc/blur restores
$('zoom-input').addEventListener('keydown', (e) => {
  if (e.key === 'Enter') applyTypedZoom();
  else if (e.key === 'Escape') { e.stopPropagation(); e.target.blur(); }
});
$('zoom-input').addEventListener('focus', (e) => e.target.select());
$('zoom-input').addEventListener('blur', updateZoomLabel);

// search bar
$('search-input').addEventListener('keydown', (e) => {
  if (e.key === 'Enter') {
    if ($('search-input').value.toLowerCase().trim() !== search.query) search.run($('search-input').value);
    else search.next(e.shiftKey ? -1 : 1);
  } else if (e.key === 'Escape') toggleSearch(false);
});
$('search-next').addEventListener('click', () => search.next(1));
$('search-prev').addEventListener('click', () => search.next(-1));
$('search-close').addEventListener('click', () => toggleSearch(false));

// keyboard shortcuts
window.addEventListener('keydown', (e) => {
  const inField = e.target.closest('input, select, textarea, [contenteditable="true"], .annotationLayer');
  const mod = e.ctrlKey || e.metaKey;

  // Global Function keys
  if (e.key === 'F1') {
    e.preventDefault();
    updates.openAbout();
    return;
  }
  if (e.key === 'F3') {
    e.preventDefault();
    if (search.query) search.next(e.shiftKey ? -1 : 1);
    else toggleSearch(true);
    return;
  }
  if (e.key === 'F4') {
    e.preventDefault();
    toggleSidebar();
    return;
  }
  if (e.key === 'F11') {
    e.preventDefault();
    if (document.fullscreenElement) document.exitFullscreen?.();
    else document.documentElement.requestFullscreen?.();
    return;
  }

  if (mod) {
    const k = e.key.toLowerCase();
    if (k === 'o' && !e.shiftKey) { e.preventDefault(); openDialog(); }
    else if (k === 's') { e.preventDefault(); saveActive(e.shiftKey); }
    else if (k === 'p') { e.preventDefault(); printActive(); }
    else if (k === 'w' && !e.shiftKey) { e.preventDefault(); if (active) closeTab(active); }
    else if (k === 'w' && e.shiftKey) {
      e.preventDefault();
      const dirty = tabs.filter(isDirty);
      if (dirty.length && !confirm(`You have ${dirty.length} document${dirty.length === 1 ? '' : 's'} with unsaved changes. Close all anyway?`)) return;
      while (tabs.length) closeTab(tabs[0]);
    }
    else if (k === 'q') {
      e.preventDefault();
      const dirty = tabs.filter(isDirty);
      if (dirty.length && !confirm(`You have ${dirty.length} document${dirty.length === 1 ? '' : 's'} with unsaved changes. Quit anyway?`)) return;
      window.close();
    }
    else if (k === 'f') { e.preventDefault(); toggleSearch(true); }
    else if (k === 'g') {
      e.preventDefault();
      $('page-input').focus();
      $('page-input').select();
    }
    else if (k === 'b' && e.shiftKey) { e.preventDefault(); toggleBookMode(); }
    else if (k === 'n' && e.shiftKey) { e.preventDefault(); toggleDrawer(); }
    else if (k === 'b') { e.preventDefault(); toggleSidebar(); }
    else if (k === 'r' && e.shiftKey) { e.preventDefault(); if (active) structuralOp(active, (b) => rotateAllPages(b)); }
    else if (k === 'e' && e.shiftKey) { e.preventDefault(); if (active) splitPdf.open(); }
    else if ((k === 'c' && e.shiftKey) || (k === 'm' && !e.shiftKey)) { e.preventDefault(); if (tabs.length >= 2) openCombine(); }
    else if (k === 'k' && e.shiftKey) { e.preventDefault(); if (tabs.length >= 2) runCompare(); }
    else if ((k === 'o' || k === 'x') && e.shiftKey) { e.preventDefault(); if (active) runOcr(); }
    else if ((k === 'z' || k === 'y') && !inField) { e.preventDefault(); undo(); }
    else if (k === '/' || k === '?') { e.preventDefault(); updates.openAbout(); }
    else if (e.key === '=' || e.key === '+') { e.preventDefault(); zoomBy(1.15); }
    else if (e.key === '-') { e.preventDefault(); zoomBy(1 / 1.15); }
    else if (e.key === '0') { e.preventDefault(); if (active) { active.view.setZoom(1); updateZoomLabel(); } }
    else if (e.key === '\\') { e.preventDefault(); toggleSplit(); }
    else if (e.key === 'Home') { e.preventDefault(); if (active) active.view.scrollToPage(1); }
    else if (e.key === 'End') { e.preventDefault(); if (active) active.view.scrollToPage(active.pdf.numPages); }
    else if (e.key >= '1' && e.key <= '8') {
      const idx = parseInt(e.key, 10) - 1;
      if (tabs[idx]) { e.preventDefault(); activateTab(tabs[idx]); }
    }
    else if (e.key === '9') {
      if (tabs.length) { e.preventDefault(); activateTab(tabs[tabs.length - 1]); }
    }
    else if (e.key === 'Tab' && tabs.length > 1) {
      e.preventDefault();
      const i = tabs.indexOf(active);
      activateTab(tabs[(i + (e.shiftKey ? -1 : 1) + tabs.length) % tabs.length]);
    }
    return;
  }
  if (inField) return;

  // While the combine overlay / Split overlay / About dialog is up, swallow the single-key
  // tool shortcuts — only Escape (to close) does anything.
  if (splitPdf.isOpen()) {
    if (e.key === 'Escape') splitPdf.close();
    return;
  }
  if (combine.isOpen()) {
    if (e.key === 'Escape') combine.close();
    return;
  }
  if (updates.isAboutOpen()) {
    if (e.key === 'Escape') updates.closeAbout();
    return;
  }
  if (e.key === 'Delete' || e.key === 'Backspace') {
    if (deleteSelected()) e.preventDefault();
  } else if (e.key === 'Escape') {
    clearSelection();
    hideSelectionPopup();
    setTool('select');
    closeComparePanel();
    closeOcrPopup();
    if (drawerVisible) toggleDrawer(false);
    if (!$('quick-note-modal').classList.contains('hidden')) closeQuickNote();
  } else if (e.key === 'd' && active) {
    handleToggleBookmark(active);
  } else if (e.key === 'PageDown' || e.key === ' ' || e.key === 'j' || e.key === 'n') {
    if (active) {
      e.preventDefault();
      if (active.view.isBookMode()) active.view.stepPage(1);
      else active.view.scrollToPage(Math.min(active.pdf.numPages, active.view.currentPageNum + 1));
    }
  } else if (e.key === 'PageUp' || (e.key === ' ' && e.shiftKey) || e.key === 'k' || e.key === 'p') {
    if (active) {
      e.preventDefault();
      if (active.view.isBookMode()) active.view.stepPage(-1);
      else active.view.scrollToPage(Math.max(1, active.view.currentPageNum - 1));
    }
  } else if (e.key === 'ArrowRight' && active?.view.isBookMode() && !editState.selected) {
    e.preventDefault();
    active.view.stepPage(1);
  } else if (e.key === 'ArrowLeft' && active?.view.isBookMode() && !editState.selected) {
    e.preventDefault();
    active.view.stepPage(-1);
  } else if (e.key === 'Home') {
    if (active) { e.preventDefault(); active.view.scrollToPage(1); }
  } else if (e.key === 'End') {
    if (active) { e.preventDefault(); active.view.scrollToPage(active.pdf.numPages); }
  } else if (e.key === 'v' || e.key === 's') setTool('select');
  else if (e.key === 'r') setTool('redact');
  else if (e.key === 'w' || e.key === 'e') setTool('whiteout');
  else if (e.key === 'h') setTool('highlight');
  else if (e.key === 't') setTool('text');
  else if (e.key === 'c') setTool('note');
  else if (e.key === 'x') setTool('ocrarea');
  else if (e.key === 'i') startImageTool();
});

// Helper for native window close check
window.getDirtyTabInfo = () => {
  const dirty = tabs.filter(isDirty);
  return {
    count: dirty.length,
    title: dirty[0]?.title || '',
  };
};

// Save reminder when quitting or reloading in web browser mode
window.addEventListener('beforeunload', (e) => {
  if (window.testMode || window.native?.setTitle) return;
  const dirty = tabs.filter(isDirty);
  if (dirty.length > 0) {
    e.preventDefault();
    e.returnValue = '';
    return '';
  }
});

// drag & drop
window.addEventListener('dragover', (e) => {
  e.preventDefault();
  if (e.dataTransfer?.types?.includes('Files')) document.body.classList.add('dragging');
});
window.addEventListener('dragleave', (e) => {
  if (!e.relatedTarget) document.body.classList.remove('dragging');
});
window.addEventListener('drop', async (e) => {
  e.preventDefault();
  document.body.classList.remove('dragging');
  for (const file of e.dataTransfer.files) {
    if (!/\.(pdf|udf|epub)$/i.test(file.name)) continue;
    const path = native.pathForFile(file);
    const buf = await file.arrayBuffer();
    await openBytes(new Uint8Array(buf), file.name, path || null);
  }
});

window.addEventListener('resize', refitAll);

native.onOpenPaths((paths) => openPaths(paths));
native.testConfig?.().then((cfg) => { if (cfg) window.testMode = true; });

// Programmatic open hook — used by the web build's smoke test and available
// to anything embedding the app.
window.egpdfOpenBytes = (bytes, name, sourceUrl = null) => openBytes(bytes, name, null, sourceUrl);

// Shell hooks for the phone layout (mobile-ui.js): it renders its own chrome
// around the same tabs, panes and tools.
window.egpdfShell = {
  getTabs: () => tabs,
  getActive: () => active,
  activateTab,
  closeTab,
  isDirty,
  openPaths,
  save: () => saveActive(false),
  savedBytes: (tab) => diskBytes(tab),
  undo,
  setStatus,
  toggleSearch,
  isSplit: () => split,
  toggleSplit,
  getViewMode: () => active?.view.viewMode || 'scroll',
  setViewMode,
  toggleBookMode,
  getCoverPage: () => !!active?.view.coverPage,
  setCoverPage: (on) => { active?.view.setCoverPage(on); },
  refitAll,
  onSpreadChange: (cb) => spreadListeners.push(cb),
  isSidebarVisible: () => sidebarVisible,
  toggleSidebar,
  isDrawerVisible: () => drawerVisible,
  toggleDrawer,
  openQuickNote,
  toggleBookmark: (page = null) => handleToggleBookmark(active, page),
  isSpreadBookmarked: () => isSpreadBookmarked(active),
  chapterForPage: (tab, p) => chapterForPage(tab || active, p || active?.view?.currentPageNum || 1),
  getEpubPrefs,
  reformatEpub,
  setSelectionSuppressed,
  refreshSelectionPopup: updateSelectionPopup,
  hideSelectionPopup,
  closeOverlays: () => {
    if (cancelPasswordDialog()) return true;
    if (!$('quick-note-modal').classList.contains('hidden')) { closeQuickNote(); return true; }
    if (drawerVisible) { toggleDrawer(false); return true; }
    if (splitPdf.isOpen()) { splitPdf.close(); return true; }
    if (combine.isOpen()) { combine.close(); return true; }
    if (isPrintPreviewOpen()) { $('print-close').click(); return true; }
    if (updates.isAboutOpen()) { updates.closeAbout(); return true; }
    if (!$('ocr-popup').classList.contains('hidden')) { closeOcrPopup(); return true; }
    if (!$('compare-panel').classList.contains('hidden')) { closeComparePanel(); return true; }
    if (!$('searchbar').classList.contains('hidden')) { toggleSearch(false); return true; }
    if (editState.tool !== 'select') { setTool('select'); return true; }
    return false;
  },
  openAbout: () => updates.openAbout(),
  onChange: (cb) => shellListeners.push(cb),
};

updateZoomLabel();
setTool('select');

import('./autotest.js').then((m) =>
  m.maybeRunAutotest({
    getActive: () => active,
    getTabs: () => tabs,
    activateTab,
    openPaths,
    diskBytes,
    passwordCommand,
    isDirty,
    search,
    toggleSplit,
    toggleBookMode,
    setViewMode,
    setCoverPage: (on) => active?.view.setCoverPage(on),
    toggleDrawer,
    highlightSelectionWithColor,
    openQuickNote,
    exportMarkdown: () => {
      if (!active) return '';
      return exportMarkdown(active.bookMeta?.title || active.title, active.bookMeta?.author || '', getRecord(active.docKey));
    },
    getJournalRecord: (tab = active) => tab ? getRecord(tab.docKey) : null,
    updateSelectionPopup,
    runCompare,
    toggleSidebar,
    getPanes: () => paneTabs,
    getFonts: () => availableFonts,
    organizer: {
      getThumbsCount: () => document.querySelectorAll('#sidebar .thumb').length,
      getRenderedThumbsCount: () => document.querySelectorAll('#sidebar .thumb-canvas-box canvas').length,
      getThumbPages: () => [...document.querySelectorAll('#sidebar .thumb')].map((t) => +t.dataset.page),
    },
    combine: {
      open: () => openCombine(),
      close: () => combine.close(),
      columns: () => combine.columnCount(),
      preview: (i = 0) => combine.previewTab(tabs[i]),
      previewRendered: () => document.querySelectorAll('#combine-preview .cp-page canvas').length,
      // Drive the real drop path: copy `pages` from another open tab into the
      // active one at index `at`, returning page counts so the test can verify
      // the target grew and the source was left alone.
      testInsert: async (pages = [1], at = 0) => {
        const target = active;
        const source = tabs.find((t) => t !== target);
        if (!source) return null;
        const before = target.pdf.numPages;
        const sourcePages = source.pdf.numPages;
        await combineInsert(target, source, pages, at);
        return { before, after: target.pdf.numPages, sourcePages, sourceAfter: source.pdf.numPages };
      },
    },
    split: {
      open: () => splitPdf.open(),
      close: () => splitPdf.close(),
      isOpen: () => splitPdf.isOpen(),
      selectAll: () => splitPdf.selectAll(),
      clearAll: () => splitPdf.clearAll(),
      selectPattern: (pred) => splitPdf.selectPattern(pred),
      selectRange: (rangeStr) => {
        if (!active) return;
        const pages = parsePageRange(rangeStr, active.pdf.numPages);
        splitPdf.selectedPages = new Set(pages);
        splitPdf.syncSelection();
      },
      getSelectedCount: () => splitPdf.selectedPages.size,
      getSelectedPages: () => [...splitPdf.selectedPages].sort((a, b) => a - b),
      extractToTab: () => splitPdf.doExtract(false),
      saveAs: () => splitPdf.doExtract(true),
    },
    ops: {
      rotate: (n) => structuralOp(active, (b) => rotatePage(b, n - 1)),
      reorder: (from, to) => structuralOp(active, (b) => reorderPages(b, from, to)),
      del: (n) => structuralOp(active, (b) => deletePage(b, n - 1)),
      ocr: (pages) => runOcr(pages),
      ocrBox: (n, rect) => extractAreaText(active, n, rect),
    },
  }));
