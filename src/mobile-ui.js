// Adaptive touch & foldable layout for the Android app. The desktop renderer
// runs unchanged underneath (same tabs, panes, edit tools, save pipeline); this
// module hides its toolbars and provides:
//
//   - Folded (cover screen): compact one-handed Home + slim top bar + bottom
//     Tools sheet + active-tool pill.
//   - Unfolded (Z Fold / large screen): Bookshelf cover grid on Home, floating
//     two-page Book Read View with immersive HUD, spread scrubber, reading tones,
//     quick markup dock, tab pills, and anchored tools popover.
//   - Tabletop (half-opened horizontal hinge): document in upper half, ergonomic
//     control deck in lower half.
import { ICONS } from './icons.js';
import { EgPdf } from './native-android.js';
import { DocView } from './viewer.js';
import { initFoldable } from './foldable.js';
import { getAllProgress, docKey } from './journal.js';

const $ = (id) => document.getElementById(id);
const svg = (inner) => `<svg viewBox="0 0 24 24" aria-hidden="true">${inner}</svg>`;
const MICONS = {
  home: svg('<path d="M4 10.5 12 4l8 6.5V19a1 1 0 0 1-1 1h-4.5v-5.5h-5V20H5a1 1 0 0 1-1-1v-8.5Z"/>'),
  more: svg('<rect x="4" y="4" width="6.5" height="6.5" rx="1.5"/><rect x="13.5" y="4" width="6.5" height="6.5" rx="1.5"/><rect x="4" y="13.5" width="6.5" height="6.5" rx="1.5"/><rect x="13.5" y="13.5" width="6.5" height="6.5" rx="1.5"/>'),
  share: svg('<circle cx="17.5" cy="5.5" r="2.5"/><circle cx="6.5" cy="12" r="2.5"/><circle cx="17.5" cy="18.5" r="2.5"/><path d="m8.7 10.8 6.6-4M8.7 13.2l6.6 4"/>'),
  info: svg('<circle cx="12" cy="12" r="8.5"/><path d="M12 11v5.5M12 7.6v.2"/>'),
  folder: ICONS.open,
  close: svg('<path d="M6 6l12 12M18 6 6 18"/>'),
  pdf: svg('<path d="M14 3.5H6.5A1.5 1.5 0 0 0 5 5v14a1.5 1.5 0 0 0 1.5 1.5h11A1.5 1.5 0 0 0 19 19V8.5l-5-5Z"/><path d="M14 3.5v5h5"/>'),
};

// ---------------------------------------------------------------- helpers

function el(tag, cls, html) {
  const e = document.createElement(tag);
  if (cls) e.className = cls;
  if (html != null) e.innerHTML = html;
  return e;
}

function relTime(ms) {
  const s = Math.max(0, (Date.now() - ms) / 1000);
  if (s < 60) return 'just now';
  if (s < 3600) return `${Math.floor(s / 60)} min ago`;
  if (s < 86400) return `${Math.floor(s / 3600)} h ago`;
  const d = new Date(ms);
  const days = Math.floor(s / 86400);
  if (days === 1) return 'yesterday';
  if (days < 7) return `${days} days ago`;
  return d.toLocaleDateString(undefined, { day: 'numeric', month: 'short', year: d.getFullYear() === new Date().getFullYear() ? undefined : 'numeric' });
}

function fmtSize(b) {
  if (b < 1024) return `${b} B`;
  if (b < 1024 * 1024) return `${Math.round(b / 1024)} KB`;
  return `${(b / 1024 / 1024).toFixed(1)} MB`;
}

// Where a file came from, read off its folder.
function sourceOf(path) {
  const p = path.toLowerCase();
  if (p.includes('whatsapp')) return 'WhatsApp';
  if (p.includes('telegram')) return 'Telegram';
  if (p.includes('/download')) return 'Downloads';
  if (p.includes('/documents')) return 'Documents';
  if (p.includes('/dcim') || p.includes('/pictures')) return 'Photos';
  const parts = path.split('/');
  return parts[parts.length - 2] || '';
}

function readPref(key, fallback) {
  try {
    const v = localStorage.getItem(key);
    return v === null ? fallback : JSON.parse(v);
  } catch { return fallback; }
}

function writePref(key, val) {
  try { localStorage.setItem(key, JSON.stringify(val)); } catch {}
}

// ---------------------------------------------------------------- init

export function initMobile() {
  const shell = window.egpdfShell;
  const native = window.native;

  let foldAutoBook = readPref('egpdf.foldAutoBook', true);
  let coverPagePref = readPref('egpdf.coverPage', false);
  let coverDisplayPref = readPref('egpdf.coverDisplay', false);
  let readTonePref = readPref('egpdf.readTone', 'original');
  let homeLayoutPref = readPref('egpdf.homeLayout', 'grid');
  let hudHidden = false;
  let markupOpen = false;
  let bookOptsOpen = false;
  let lastImmersive = null;
  let wasInBookScreen = false;
  let lastCoverKey = '';

  const syncImmersive = (enabled) => {
    const next = !!enabled;
    if (next === lastImmersive) return;
    lastImmersive = next;
    EgPdf.setImmersive({ enabled: next }).catch(() => {});
    if (next) {
      setTimeout(() => shell.refitAll(), 150);
      setTimeout(() => shell.refitAll(), 380);
    }
  };

  const syncCoverDisplay = async () => {
    const tab = shell.getActive();
    const state = foldable.getState();
    const want = !!coverDisplayPref && state.isUnfolded && state.posture !== 'tabletop'
      && !homeVisible() && !!tab?.view.isBookMode();
    if (!want) {
      if (lastCoverKey !== 'off') {
        lastCoverKey = 'off';
        EgPdf.setCoverDisplay({ enabled: false }).catch(() => {});
      }
      return;
    }
    const key = `${tab.id}:${tab.pdf.numPages}`;
    if (lastCoverKey === key) return;
    lastCoverKey = key;
    let b64 = tab._coverB64 || tab.coverImage?.base64 || null;
    if (!b64 && tab.view) {
      b64 = await tab.view.renderCoverBase64(720);
      if (b64) tab._coverB64 = b64;
    }
    if (lastCoverKey !== key) return;
    EgPdf.setCoverDisplay({
      enabled: true,
      imageBase64: b64 || null,
      title: tab.bookMeta?.title || tab.title.replace(/\.(pdf|epub|udf)$/i, ''),
      author: tab.bookMeta?.author || '',
    }).catch(() => {});
  };

  const applyReadTone = (tone) => {
    readTonePref = tone === 'sepia' || tone === 'night' ? tone : 'original';
    writePref('egpdf.readTone', readTonePref);
    document.documentElement.classList.remove('read-tone-sepia', 'read-tone-night');
    if (readTonePref === 'sepia') document.documentElement.classList.add('read-tone-sepia');
    else if (readTonePref === 'night') document.documentElement.classList.add('read-tone-night');
    document.querySelectorAll('.m-tone-btn').forEach((b) =>
      b.classList.toggle('active', b.dataset.tone === readTonePref));
  };
  applyReadTone(readTonePref);

  const setHudHidden = (hide) => {
    hudHidden = !!hide && !homeVisible() && !!shell.getActive()?.view.isBookMode()
      && !toolActive() && !markupOpen && !bookOptsOpen && !sheetOpen()
      && $('searchbar').classList.contains('hidden') && !shell.isSidebarVisible()
      && !shell.isDrawerVisible();
    document.body.classList.toggle('m-hud-hidden', hudHidden);
  };

  // ---- top bar -------------------------------------------------------------
  const top = el('header', '', `
    <button id="m-home" class="m-icon" aria-label="Home">${MICONS.home}</button>
    <div id="m-tabs"></div>
    <div id="m-title"><span id="m-title-text"></span><span id="m-dirty">•</span></div>
    <button id="m-page" aria-label="Go to page"></button>
    <button id="m-book-toggle" class="m-pill-btn" aria-label="Toggle Book View">${ICONS.book}<span>Book</span></button>
    <button id="m-journal-btn" class="m-icon" aria-label="Contents, Bookmarks and Notes">${ICONS.journal}</button>
    <button id="m-markup-btn" class="m-icon" aria-label="Quick markup tools">${ICONS.markup}</button>
    <button id="m-sidebar-btn" class="m-icon" aria-label="Pages">${ICONS.sidebar}</button>
    <button id="m-search" class="m-icon" aria-label="Search">${ICONS.search}</button>
    <button id="m-more" class="m-icon" aria-label="Tools">${MICONS.more}</button>`);
  top.id = 'm-top';
  document.body.prepend(top);

  // ---- status toasts (the desktop status bar is hidden) --------------------
  const toast = el('div', 'hidden');
  toast.id = 'm-toast';
  document.body.appendChild(toast);
  let toastTimer = null;
  let lastToast = '';
  const statusEl = $('status-left');
  new MutationObserver(() => {
    const msg = statusEl.textContent.trim();
    const isErr = !!statusEl.style.color;
    const act = shell.getActive();
    if (!msg || msg === act?.filePath || msg === act?.title) { hideToast(); return; }
    if (toolActive()) { updatePill(); return; }
    if (msg === lastToast && !toast.classList.contains('hidden')) return;
    lastToast = msg;
    toast.textContent = msg;
    toast.classList.toggle('error', isErr);
    toast.classList.remove('hidden');
    clearTimeout(toastTimer);
    if (!/…$/.test(msg)) toastTimer = setTimeout(hideToast, isErr ? 4500 : 2600);
  }).observe(statusEl, { childList: true, characterData: true, subtree: true, attributes: true });
  function hideToast() { toast.classList.add('hidden'); lastToast = ''; }
  toast.addEventListener('click', hideToast);

  // ---- quick markup dock (unfolded) ----------------------------------------
  const markupDock = el('div', 'hidden', `
    <div class="m-dock-tools">
      <button class="m-dock-btn" data-click="tool-highlight" data-tool="highlight">${ICONS.highlight}<span>Highlight</span></button>
      <button class="m-dock-btn" data-click="tool-text" data-tool="text">${ICONS.text}<span>Text</span></button>
      <button class="m-dock-btn" data-click="tool-note" data-tool="note">${ICONS.note}<span>Note</span></button>
      <button class="m-dock-btn" data-click="tool-image" data-tool="image">${ICONS.image}<span>Image</span></button>
      <button class="m-dock-btn" data-click="tool-whiteout" data-tool="whiteout">${ICONS.whiteout}<span>Whiteout</span></button>
      <button class="m-dock-btn" data-click="tool-redact" data-tool="redact">${ICONS.redact}<span>Redact</span></button>
      <button class="m-dock-btn" data-click="tool-ocrarea" data-tool="ocrarea">${ICONS.ocrarea}<span>OCR Area</span></button>
    </div>
    <div class="m-dock-sep"></div>
    <div class="m-dock-actions">
      <button class="m-dock-btn" data-click="btn-undo">${ICONS.undo}<span>Undo</span></button>
      <button class="m-dock-btn" data-click="btn-save">${ICONS.save}<span>Save</span></button>
      <button class="m-dock-close m-icon" aria-label="Close markup dock">${MICONS.close}</button>
    </div>`);
  markupDock.id = 'm-markup-dock';
  document.body.appendChild(markupDock);

  const setMarkupOpen = (on) => {
    markupOpen = !!on && !!shell.getActive();
    markupDock.classList.toggle('hidden', !markupOpen);
    $('m-markup-btn').classList.toggle('active', markupOpen);
    if (markupOpen) setHudHidden(false);
    syncDockTools();
  };
  function syncDockTools() {
    const activeTool = document.querySelector('#tools-group .tool.active')?.dataset.tool || 'select';
    markupDock.querySelectorAll('.m-dock-btn[data-tool]').forEach((b) =>
      b.classList.toggle('active', b.dataset.tool === activeTool));
  }
  markupDock.addEventListener('click', (e) => {
    const closeBtn = e.target.closest('.m-dock-close');
    if (closeBtn) { setMarkupOpen(false); return; }
    const btn = e.target.closest('.m-dock-btn[data-click]');
    if (btn) $(btn.dataset.click)?.click();
  });

  // ---- book bottom bar + options popover -----------------------------------
  const bookBar = el('div', 'hidden', `
    <button id="m-book-prev" class="m-book-nav" aria-label="Previous spread">${ICONS.chevronLeft}</button>
    <div id="m-book-scrub-wrap">
      <div id="m-book-scrub-tip" class="hidden"></div>
      <input id="m-book-scrub" type="range" min="0" max="0" value="0" aria-label="Book pages" />
    </div>
    <button id="m-book-info" aria-label="Jump to page">1–2 / 1</button>
    <button id="m-book-note" class="m-icon" aria-label="Add note">${ICONS.note}</button>
    <button id="m-book-journal" class="m-icon" aria-label="Contents, Bookmarks and Notes">${ICONS.journal}</button>
    <button id="m-book-settings" class="m-icon" aria-label="Reading options">${ICONS.tone}</button>
    <button id="m-book-next" class="m-book-nav" aria-label="Next spread">${ICONS.chevronRight}</button>`);
  bookBar.id = 'm-book-bar';
  document.body.appendChild(bookBar);

  const bookOpts = el('div', 'hidden', `
    <div class="m-opt-section">
      <div class="m-opt-label">Page pairing</div>
      <div class="m-seg">
        <button class="m-seg-btn" data-cover="0">${ICONS.book}<span>1–2, 3–4</span></button>
        <button class="m-seg-btn" data-cover="1">${ICONS.cover}<span>Cover 1, 2–3</span></button>
      </div>
    </div>
    <div class="m-opt-section">
      <div class="m-opt-label">Paper tone</div>
      <div class="m-tone-row">
        <button class="m-tone-btn" data-tone="original"><span class="m-swatch m-sw-orig"></span>Original</button>
        <button class="m-tone-btn" data-tone="sepia"><span class="m-swatch m-sw-sepia"></span>Sepia</button>
        <button class="m-tone-btn" data-tone="night"><span class="m-swatch m-sw-night"></span>Night</button>
      </div>
    </div>
    <div id="m-opt-epub" class="m-opt-section hidden">
      <div class="m-opt-label">Book typography</div>
      <div class="m-epub-typo">
        <div class="m-seg m-epub-fam">
          <button class="m-seg-btn" data-fam="serif"><span>Serif</span></button>
          <button class="m-seg-btn" data-fam="sans"><span>Sans</span></button>
        </div>
        <div class="m-epub-size">
          <button id="m-epub-smaller" type="button">A-</button>
          <span id="m-epub-size-val">11.5</span>
          <button id="m-epub-larger" type="button">A+</button>
        </div>
      </div>
    </div>
    <label class="m-opt-switch">
      <span>Auto Book view when unfolded</span>
      <input type="checkbox" id="m-opt-autobook" />
    </label>
    <label class="m-opt-switch">
      <span><span>Show cover on front screen</span><small id="m-opt-cover-sub" class="m-opt-sub"></small></span>
      <input type="checkbox" id="m-opt-coverdisplay" />
    </label>`);
  bookOpts.id = 'm-book-opts';
  document.body.appendChild(bookOpts);

  const setBookOptsOpen = (on) => {
    bookOptsOpen = !!on;
    bookOpts.classList.toggle('hidden', !bookOptsOpen);
    $('m-book-settings').classList.toggle('active', bookOptsOpen);
    if (bookOptsOpen) {
      setHudHidden(false);
      syncBookOpts();
    }
  };
  function syncBookOpts() {
    const tab = shell.getActive();
    const cover = !!shell.getCoverPage();
    bookOpts.querySelectorAll('.m-seg-btn[data-cover]').forEach((b) =>
      b.classList.toggle('active', (b.dataset.cover === '1') === cover));
    applyReadTone(readTonePref);
    $('m-opt-autobook').checked = !!foldAutoBook;
    $('m-opt-coverdisplay').checked = !!coverDisplayPref;
    const fs = foldable.getState();
    $('m-opt-cover-sub').textContent = fs.coverDisplayActive
      ? 'Active on front display'
      : fs.coverDisplayAvailable ? 'Outer cover screen ready'
      : 'Unfold device to project onto front screen';

    const isEpubTab = !!tab?.isEpub;
    $('m-opt-epub').classList.toggle('hidden', !isEpubTab);
    if (isEpubTab) {
      const ep = shell.getEpubPrefs();
      bookOpts.querySelectorAll('.m-seg-btn[data-fam]').forEach((b) =>
        b.classList.toggle('active', b.dataset.fam === ep.fontFamily));
      $('m-epub-size-val').textContent = String(ep.fontSize);
    }
  }
  bookOpts.addEventListener('click', (e) => {
    const seg = e.target.closest('.m-seg-btn[data-cover]');
    if (seg) {
      coverPagePref = seg.dataset.cover === '1';
      writePref('egpdf.coverPage', coverPagePref);
      shell.setCoverPage(coverPagePref);
      syncBookOpts();
      updateBookBar();
      return;
    }
    const famBtn = e.target.closest('.m-seg-btn[data-fam]');
    if (famBtn && shell.getActive()?.isEpub) {
      shell.reformatEpub(shell.getActive(), { fontFamily: famBtn.dataset.fam }).then(syncBookOpts);
      return;
    }
    const toneBtn = e.target.closest('.m-tone-btn');
    if (toneBtn) {
      applyReadTone(toneBtn.dataset.tone);
    }
  });
  $('m-epub-smaller').addEventListener('click', () => {
    const t = shell.getActive();
    if (!t?.isEpub) return;
    const ep = shell.getEpubPrefs();
    shell.reformatEpub(t, { fontSize: Math.max(9.5, +(ep.fontSize - 1).toFixed(1)) }).then(syncBookOpts);
  });
  $('m-epub-larger').addEventListener('click', () => {
    const t = shell.getActive();
    if (!t?.isEpub) return;
    const ep = shell.getEpubPrefs();
    shell.reformatEpub(t, { fontSize: Math.min(18, +(ep.fontSize + 1).toFixed(1)) }).then(syncBookOpts);
  });
  $('m-opt-autobook').addEventListener('change', (e) => {
    foldAutoBook = !!e.target.checked;
    writePref('egpdf.foldAutoBook', foldAutoBook);
  });
  $('m-opt-coverdisplay').addEventListener('change', (e) => {
    coverDisplayPref = !!e.target.checked;
    writePref('egpdf.coverDisplay', coverDisplayPref);
    syncCoverDisplay().then(() => { if (bookOptsOpen) syncBookOpts(); });
  });
  document.addEventListener('pointerdown', (e) => {
    if (bookOptsOpen && !e.target.closest('#m-book-opts') && !e.target.closest('#m-book-settings')) {
      setBookOptsOpen(false);
    }
  });

  $('m-book-prev').addEventListener('click', () => shell.getActive()?.view.stepPage(-1));
  $('m-book-next').addEventListener('click', () => shell.getActive()?.view.stepPage(1));
  $('m-book-note').addEventListener('click', () => { setHudHidden(false); shell.openQuickNote(); });
  $('m-book-journal').addEventListener('click', () => { setHudHidden(false); shell.toggleDrawer(); });
  $('m-book-settings').addEventListener('click', () => setBookOptsOpen(!bookOptsOpen));
  $('m-book-info').addEventListener('click', () => $('m-page').click());

  const scrub = $('m-book-scrub');
  const scrubTip = $('m-book-scrub-tip');
  let scrubbing = false;
  const spreadText = (sp, totalPages) => {
    if (!sp) return '';
    const [l, r] = sp;
    if (l && r) return `Pages ${l}–${r} / ${totalPages}`;
    return `Page ${l || r} / ${totalPages}`;
  };
  scrub.addEventListener('input', () => {
    const tab = shell.getActive();
    if (!tab || !tab.view.isBookMode()) return;
    scrubbing = true;
    const idx = parseInt(scrub.value, 10) || 0;
    const sp = tab.view.spreads[idx];
    if (sp) {
      scrubTip.textContent = spreadText(sp, tab.pdf.numPages).replace(/ \/ \d+$/, '');
      scrubTip.classList.remove('hidden');
      const pct = scrub.max > 0 ? idx / scrub.max : 0;
      scrubTip.style.left = `calc(${pct * 100}% )`;
    }
    tab.view.goToSpread(idx, 0);
  });
  const endScrub = () => {
    if (!scrubbing) return;
    scrubbing = false;
    scrubTip.classList.add('hidden');
  };
  scrub.addEventListener('change', endScrub);
  scrub.addEventListener('pointerup', endScrub);
  scrub.addEventListener('pointercancel', endScrub);

  function updateBookBar() {
    const tab = shell.getActive();
    const inBookScreen = !!tab && tab.view.isBookMode() && !homeVisible();
    const isBook = inBookScreen
      && !document.documentElement.classList.contains('fold-tabletop') && !toolActive();
    document.body.classList.toggle('m-book-mode', inBookScreen);
    syncImmersive(inBookScreen);
    syncCoverDisplay();
    if (inBookScreen && !wasInBookScreen) {
      wasInBookScreen = true;
      setHudHidden(true);
    } else if (!inBookScreen && wasInBookScreen) {
      wasInBookScreen = false;
    }
    bookBar.classList.toggle('hidden', !isBook);
    if (!isBook) {
      if (bookOptsOpen) setBookOptsOpen(false);
      if (hudHidden) setHudHidden(false);
      return;
    }
    const sp = tab.view.getCurrentSpread();
    $('m-book-prev').disabled = !tab.view.canStep(-1);
    $('m-book-next').disabled = !tab.view.canStep(1);
    scrub.max = Math.max(0, sp.total - 1);
    if (!scrubbing) scrub.value = sp.index;
    $('m-book-info').textContent = `${sp.label} / ${tab.pdf.numPages}`;
    scrub.disabled = sp.total <= 1;
  }

  // ---- tabletop / flex mode control deck -----------------------------------
  const flexDeck = el('div', 'hidden', `
    <div class="m-flex-nav">
      <button id="m-flex-prev" class="m-flex-big">${ICONS.chevronLeft}<span>Prev</span></button>
      <div class="m-flex-center">
        <div id="m-flex-page">1 / 1</div>
        <div class="m-flex-zoom-row">
          <button id="m-flex-zout" aria-label="Zoom out">${ICONS.zoomout}</button>
          <button id="m-flex-fit">Fit</button>
          <button id="m-flex-zin" aria-label="Zoom in">${ICONS.zoomin}</button>
        </div>
      </div>
      <button id="m-flex-next" class="m-flex-big"><span>Next</span>${ICONS.chevronRight}</button>
    </div>
    <div class="m-flex-tools">
      <button class="m-flex-act" data-click="tool-highlight">${ICONS.highlight}<span>Highlight</span></button>
      <button class="m-flex-act" data-click="tool-note">${ICONS.note}<span>Comment</span></button>
      <button class="m-flex-act" data-click="m-search">${ICONS.search}<span>Search</span></button>
      <button class="m-flex-act" data-click="btn-sidebar">${ICONS.sidebar}<span>Pages</span></button>
      <button class="m-flex-act" data-click="btn-save">${ICONS.save}<span>Save</span></button>
    </div>`);
  flexDeck.id = 'm-flex-deck';
  document.body.appendChild(flexDeck);

  $('m-flex-prev').addEventListener('click', () => shell.getActive()?.view.stepPage(-1));
  $('m-flex-next').addEventListener('click', () => shell.getActive()?.view.stepPage(1));
  $('m-flex-zout').addEventListener('click', () => {
    const t = shell.getActive();
    if (t) t.view.setZoom(t.view.scale / 1.15);
  });
  $('m-flex-zin').addEventListener('click', () => {
    const t = shell.getActive();
    if (t) t.view.setZoom(t.view.scale * 1.15);
  });
  $('m-flex-fit').addEventListener('click', () => {
    const t = shell.getActive();
    if (t) t.view.setZoom(t.view.computeFitScale(), true);
  });
  flexDeck.addEventListener('click', (e) => {
    const b = e.target.closest('.m-flex-act[data-click]');
    if (b) $(b.dataset.click)?.click();
  });

  function updateFlexDeck() {
    const isTabletop = document.documentElement.classList.contains('fold-tabletop');
    const tab = shell.getActive();
    const show = isTabletop && !!tab && !homeVisible();
    flexDeck.classList.toggle('hidden', !show);
    if (!show) return;
    $('m-flex-prev').disabled = !tab.view.canStep(-1);
    $('m-flex-next').disabled = !tab.view.canStep(1);
    $('m-flex-page').textContent = `${tab.view.currentPageNum} / ${tab.pdf.numPages}`;
  }

  // ---- tools sheet / popover -----------------------------------------------
  const share = async () => {
    const tab = shell.getActive();
    if (!tab) return;
    shell.setStatus('Preparing to share…');
    try {
      const bytes = await shell.savedBytes(tab);
      const name = /\.pdf$/i.test(tab.title) ? tab.title : `${tab.title}.pdf`;
      await native.share(bytes, name);
      shell.setStatus('');
    } catch (e) {
      shell.setStatus(`Could not share: ${e.message || e}`, true);
    }
  };
  const toggleBookAction = () => {
    const tab = shell.getActive();
    if (!tab) return;
    const nextBook = !tab.view.isBookMode();
    tab._manualScroll = !nextBook;
    if (nextBook) tab.view.coverPage = coverPagePref;
    shell.setViewMode(nextBook ? 'book' : 'scroll');
  };
  const SECTIONS = [
    ['File', [
      ['btn-save', 'save', 'Save'],
      ['btn-saveas', 'saveas', 'Save as'],
      [share, MICONS.share, 'Share'],
      ['btn-print', 'print', 'Print'],
      ['btn-password', 'lock', 'Password'],
      ['btn-open', 'open', 'Open file', { always: true }],
    ]],
    ['Mark up', [
      ['tool-highlight', 'highlight', 'Highlight'],
      ['tool-text', 'text', 'Text'],
      ['tool-note', 'note', 'Comment'],
      ['tool-image', 'image', 'Image'],
      ['tool-whiteout', 'whiteout', 'Whiteout'],
      ['tool-redact', 'redact', 'Redact'],
      ['tool-ocrarea', 'ocrarea', 'Copy text from area'],
      ['btn-undo', 'undo', 'Undo'],
    ]],
    ['Pages', [
      ['btn-sidebar', 'sidebar', 'Pages'],
      [() => shell.toggleDrawer(true, 'toc'), ICONS.journal, 'Contents & Notes'],
      [() => shell.openQuickNote(), ICONS.note, 'Quick note'],
      [() => shell.toggleBookmark(), ICONS.bookmark, 'Bookmark page'],
      ['btn-rotate-doc', 'rotate', 'Rotate all'],
      ['btn-split-pdf', 'splitPdf', 'Extract pages'],
      ['btn-combine', 'combine', 'Combine'],
      ['btn-ocr', 'ocr', 'Make searchable (OCR)'],
    ]],
    ['View', [
      [toggleBookAction, ICONS.book, 'Book view', { bookToggle: true }],
      ['btn-fit', 'fit', 'Fit width'],
      ['btn-split', 'split', 'Two documents'],
      ['btn-compare', 'compare', 'Compare'],
      [() => shell.openAbout(), MICONS.info, 'About & updates', { always: true }],
    ]],
  ];
  const sheet = el('div', 'hidden');
  sheet.id = 'm-sheet';
  const panel = el('div', 'm-sheet-panel');
  panel.appendChild(el('div', 'm-sheet-grip'));
  const sheetItems = [];
  for (const [label, items] of SECTIONS) {
    panel.appendChild(el('div', 'm-sheet-label', label));
    const grid = el('div', 'm-sheet-grid');
    for (const [action, icon, text, opts = {}] of items) {
      const b = el('button', 'm-sheet-item', `${ICONS[icon] || icon}<span></span>`);
      b.querySelector('span').textContent = text;
      b.addEventListener('click', () => {
        closeSheet();
        if (typeof action === 'function') action();
        else $(action)?.click();
      });
      sheetItems.push({ b, opts, id: typeof action === 'string' ? action : null });
      grid.appendChild(b);
    }
    panel.appendChild(grid);
  }
  sheet.appendChild(panel);
  document.body.appendChild(sheet);
  sheet.addEventListener('click', (e) => { if (e.target === sheet) closeSheet(); });

  function openSheet() {
    const act = shell.getActive();
    const has = !!act;
    for (const { b, opts, id } of sheetItems) {
      b.disabled = !has && !opts.always;
      if (opts.bookToggle) b.classList.toggle('active', !!act?.view.isBookMode());
      else b.classList.toggle('active', !!id && $(id)?.classList.contains('active'));
    }
    setBookOptsOpen(false);
    setHudHidden(false);
    sheet.classList.remove('hidden');
  }
  function closeSheet() { sheet.classList.add('hidden'); }
  const sheetOpen = () => !sheet.classList.contains('hidden');

  // ---- active-tool pill ----------------------------------------------------
  const pill = el('div', 'hidden', `
    <span id="m-pill-icon"></span>
    <span id="m-pill-text"></span>
    <span id="m-pill-fields"></span>
    <button id="m-pill-undo" class="m-icon" aria-label="Undo">${ICONS.undo}</button>
    <button id="m-pill-done">Done</button>`);
  pill.id = 'm-pill';
  document.body.appendChild(pill);
  $('m-pill-fields').append($('text-font'), $('text-size'));
  $('m-pill-undo').addEventListener('click', () => shell.undo());
  $('m-pill-done').addEventListener('click', () => $('tool-select').click());

  const toolActive = () => {
    const t = document.querySelector('#tools-group .tool.active');
    return t && t.dataset.tool !== 'select' ? t : null;
  };
  function updatePill() {
    const t = toolActive();
    const textSel = $('text-size').classList.contains('visible');
    pill.classList.toggle('hidden', !t && !textSel);
    document.body.classList.toggle('m-tool-on', !!t);
    syncDockTools();
    updateBookBar();
    if (!t && !textSel) return;
    setHudHidden(false);
    $('m-pill-icon').innerHTML = t ? t.innerHTML : ICONS.text;
    $('m-pill-text').textContent = t ? statusEl.textContent.replace(/^Click/, 'Tap') : '';
  }
  for (const watched of [$('toolbar'), $('m-pill-fields')]) {
    new MutationObserver(updatePill).observe(watched, { attributes: true, subtree: true, attributeFilter: ['class'] });
  }

  // ---- reader chrome -------------------------------------------------------
  function renderTopTabs() {
    const tabsBox = $('m-tabs');
    const tabs = shell.getTabs();
    const act = shell.getActive();
    const showTabs = tabs.length > 1 && foldable.isUnfolded();
    tabsBox.classList.toggle('hidden', !showTabs);
    $('m-title').classList.toggle('hidden', showTabs);
    if (!showTabs) {
      tabsBox.replaceChildren();
      return;
    }
    tabsBox.replaceChildren();
    for (const tab of tabs) {
      const pillBtn = el('div', 'm-top-tab' + (tab === act ? ' active' : ''), `
        <span class="m-top-tab-dot"></span>
        <span class="m-top-tab-name"></span>
        <button class="m-top-tab-x" aria-label="Close tab">${MICONS.close}</button>`);
      pillBtn.querySelector('.m-top-tab-dot').style.display = shell.isDirty(tab) ? '' : 'none';
      pillBtn.querySelector('.m-top-tab-name').textContent = tab.title.replace(/\.pdf$/i, '');
      pillBtn.addEventListener('click', (e) => {
        if (e.target.closest('.m-top-tab-x')) {
          shell.closeTab(tab);
          return;
        }
        shell.activateTab(tab);
      });
      tabsBox.appendChild(pillBtn);
    }
  }

  function updateTop() {
    const tab = shell.getActive();
    const isBook = !!tab?.view.isBookMode();
    const title = tab ? tab.title.replace(/\.pdf$/i, '') : '';
    let page = '';
    if (tab) {
      page = isBook
        ? `${tab.view.getCurrentSpread().label} / ${tab.pdf.numPages}`
        : `${$('page-input').value} / ${tab.pdf.numPages}`;
    }
    if ($('m-title-text').textContent !== title) $('m-title-text').textContent = title;
    if ($('m-page').textContent !== page) $('m-page').textContent = page;
    $('m-dirty').style.visibility = tab && shell.isDirty(tab) ? 'visible' : 'hidden';
    for (const id of ['m-search', 'm-page', 'm-book-toggle', 'm-journal-btn', 'm-markup-btn', 'm-sidebar-btn']) {
      $(id).disabled = !tab;
    }
    $('m-journal-btn').classList.toggle('active', shell.isDrawerVisible());
    const bt = $('m-book-toggle');
    bt.classList.toggle('active', isBook);
    bt.innerHTML = `${isBook ? ICONS.scroll : ICONS.book}<span>${isBook ? 'Scroll' : 'Book'}</span>`;
    $('m-sidebar-btn').classList.toggle('active', shell.isSidebarVisible());
    renderTopTabs();
    updateBookBar();
    updateFlexDeck();
  }
  new MutationObserver(updateTop).observe($('page-input'), { attributes: true });
  $('page-input').addEventListener('input', updateTop);
  setInterval(() => { if (!homeVisible()) updateTop(); }, 400);

  $('m-home').addEventListener('click', () => showHome(true));
  $('m-more').addEventListener('click', () => (sheetOpen() ? closeSheet() : openSheet()));
  $('m-search').addEventListener('click', () => {
    const open = $('searchbar').classList.contains('hidden');
    shell.toggleSearch(open);
    if (open) setHudHidden(false);
  });
  $('m-book-toggle').addEventListener('click', toggleBookAction);
  $('m-journal-btn').addEventListener('click', () => {
    shell.toggleDrawer();
    setHudHidden(false);
    updateTop();
  });
  $('m-markup-btn').addEventListener('click', () => setMarkupOpen(!markupOpen));
  $('m-sidebar-btn').addEventListener('click', () => {
    shell.toggleSidebar();
    updateTop();
  });
  $('m-page').addEventListener('click', () => {
    const tab = shell.getActive();
    if (!tab) return;
    const v = prompt(`Go to page (1–${tab.pdf.numPages})`, String(tab.view.currentPageNum));
    const n = parseInt(v, 10);
    if (n >= 1) tab.view.scrollToPage(n);
  });

  // Pages panel: tapping a page jumps there and gets the panel out of the way.
  $('sidebar').addEventListener('click', (e) => {
    if (e.target.closest('.thumb') && !e.target.closest('button')) shell.toggleSidebar(false);
  });
  const selPopup = $('selection-popup');
  const copyBtn = el('button', 'sp-copy', 'Copy');
  selPopup.prepend(copyBtn);
  copyBtn.addEventListener('click', async () => {
    const text = window.getSelection()?.toString() || '';
    if (!text) return;
    try {
      await navigator.clipboard.writeText(text);
    } catch {
      document.execCommand('copy');
    }
    window.getSelection()?.removeAllRanges();
    selPopup.classList.add('hidden');
    shell.setStatus('Copied');
  });
  // Suppress selection popup immediately whenever fingers are down (including
  // while dragging selection handles with Android's magnifier loupe), then
  // reveal it cleanly clear of the entire selection once settled.
  let activeTouches = 0;
  let selSettleTimer = null;
  document.addEventListener('touchstart', (e) => {
    if (e.target.closest('#selection-popup')) return;
    activeTouches = e.touches.length;
    shell.setSelectionSuppressed(true);
    clearTimeout(selSettleTimer);
  }, { capture: true, passive: true });
  const onTouchRelease = (e) => {
    activeTouches = e.touches.length;
    if (activeTouches === 0) {
      clearTimeout(selSettleTimer);
      selSettleTimer = setTimeout(() => {
        shell.setSelectionSuppressed(false);
        shell.refreshSelectionPopup();
      }, 220);
    }
  };
  document.addEventListener('touchend', onTouchRelease, { capture: true, passive: true });
  document.addEventListener('touchcancel', onTouchRelease, { capture: true, passive: true });
  document.addEventListener('selectionchange', () => {
    shell.hideSelectionPopup();
    clearTimeout(selSettleTimer);
    if (activeTouches === 0) {
      selSettleTimer = setTimeout(() => {
        if (activeTouches === 0) {
          shell.setSelectionSuppressed(false);
          shell.refreshSelectionPopup();
        }
      }, 420);
    }
  });

  $('combine-hint').textContent = 'Long-press a page, then drag it into another document. The original keeps its copy.';

  // ---- home ----------------------------------------------------------------
  const home = el('section', '', `
    <div class="mh-head">
      <div class="mh-brand">egPDF</div>
      <label class="mh-search mh-search-inline">${ICONS.search}<input id="mh-q" type="search" placeholder="Search PDFs, EPUBs and UDFs" autocomplete="off" /></label>
      <button id="mh-browse" class="m-icon" aria-label="Browse files">${MICONS.folder}</button>
      <button id="mh-about" class="m-icon" aria-label="About">${MICONS.info}</button>
    </div>
    <div id="mh-scroll">
      <div id="mh-open" class="hidden"><div class="mh-label">Open now</div><div id="mh-open-list"></div></div>
      <div id="mh-perm" class="mh-card hidden">
        <div class="mh-card-title">See every PDF on your device</div>
        <p>Allow “All files access” and egPDF lists the PDFs from WhatsApp, mail and your downloads here, newest first. Files are only read on this device — nothing is uploaded.</p>
        <div class="mh-card-actions"><button id="mh-perm-allow">Allow access</button><button id="mh-perm-browse" class="mh-quiet">Pick a file instead</button></div>
      </div>
      <div id="mh-recent-bar" class="mh-recent-bar">
        <div id="mh-recent-label" class="mh-label">Recent on this device</div>
        <button id="mh-layout-toggle" class="m-icon" aria-label="Switch list or grid view"></button>
      </div>
      <div id="mh-list"></div>
      <div id="mh-empty" class="hidden"></div>
    </div>`);
  home.id = 'm-home-screen';
  document.body.appendChild(home);

  const syncLayoutBtn = () => {
    const btn = $('mh-layout-toggle');
    const isGrid = homeLayoutPref !== 'list';
    btn.innerHTML = isGrid ? ICONS.list : ICONS.grid;
    btn.title = isGrid ? 'List view' : 'Bookshelf grid';
  };
  syncLayoutBtn();
  $('mh-layout-toggle').addEventListener('click', () => {
    homeLayoutPref = homeLayoutPref === 'list' ? 'grid' : 'list';
    writePref('egpdf.homeLayout', homeLayoutPref);
    syncLayoutBtn();
    renderList();
  });

  const homeVisible = () => !home.classList.contains('hidden');
  function showHome(on) {
    home.classList.toggle('hidden', !on);
    document.body.classList.toggle('m-at-home', on);
    if (on) {
      closeSheet();
      setBookOptsOpen(false);
      setMarkupOpen(false);
      setHudHidden(false);
      syncImmersive(false);
      syncCoverDisplay();
      renderOpenDocs();
      refreshList();
    } else {
      updateTop();
      shell.refitAll();
    }
  }

  const browse = () => $('btn-open').click();
  $('mh-browse').addEventListener('click', browse);
  $('mh-perm-browse').addEventListener('click', browse);
  $('mh-about').addEventListener('click', () => shell.openAbout());
  $('mh-perm-allow').addEventListener('click', () => EgPdf.requestAllFilesAccess());

  let files = [];
  let listGen = 0;
  async function refreshList() {
    const gen = ++listGen;
    let res;
    try { res = await EgPdf.listPdfs({ limit: 600 }); } catch { res = { granted: false, files: [] }; }
    if (gen !== listGen) return;
    $('mh-perm').classList.toggle('hidden', !!res.granted);
    $('mh-recent-bar').classList.toggle('hidden', !res.granted);
    files = res.files || [];
    renderList();
  }

  function renderList() {
    const q = $('mh-q').value.trim().toLocaleLowerCase('tr');
    const list = $('mh-list');
    const useGrid = foldable.isUnfolded() && homeLayoutPref !== 'list';
    list.classList.toggle('mh-grid', useGrid);
    list.replaceChildren();
    thumbObserver.disconnect();
    const shown = q ? files.filter((f) => f.name.toLocaleLowerCase('tr').includes(q)) : files;
    const empty = $('mh-empty');
    empty.classList.toggle('hidden', shown.length > 0 || $('mh-recent-bar').classList.contains('hidden'));
    empty.textContent = q ? 'No PDF matches that name.' : 'No PDFs on this device yet.';
    const fresh = Date.now() - 60 * 60 * 1000;
    const progressMap = getAllProgress();
    for (const f of shown.slice(0, 300)) {
      const row = el('button', useGrid ? 'mh-card-item' : 'mh-row', `
        <div class="mh-thumb">${MICONS.pdf}</div>
        <div class="mh-meta"><div class="mh-name"></div><div class="mh-sub"></div></div>`);
      row.querySelector('.mh-name').textContent = f.name;
      const src = sourceOf(f.path);
      const prog = progressMap[docKey(f.path, f.name)];
      const progText = prog && prog.lastPage > 1 ? `${prog.pct}%` : '';
      row.querySelector('.mh-sub').textContent = [src, relTime(f.added), fmtSize(f.size), progText].filter(Boolean).join(' · ');
      if (prog && prog.pct > 0) {
        const bar = el('div', 'mh-progress', `<span style="width:${Math.min(100, prog.pct)}%"></span>`);
        row.querySelector('.mh-meta').appendChild(bar);
      }
      if (f.added > fresh) row.classList.add('fresh');
      row._file = f;
      row.addEventListener('click', () => openFile(f, row));
      list.appendChild(row);
      if (/\.udf$/i.test(f.name)) row.querySelector('.mh-thumb').replaceChildren(el('span', 'mh-udf', 'UDF'));
      else {
        if (/\.epub$/i.test(f.name)) row.querySelector('.mh-thumb').replaceChildren(el('span', 'mh-epub', 'EPUB'));
        thumbObserver.observe(row);
      }
    }
  }
  $('mh-q').addEventListener('input', renderList);

  const thumbCache = new Map();
  let thumbBusy = 0;
  const thumbQueue = [];
  const thumbObserver = new IntersectionObserver((entries) => {
    for (const en of entries) {
      if (!en.isIntersecting) continue;
      thumbObserver.unobserve(en.target);
      thumbQueue.push(en.target);
    }
    pumpThumbs();
  }, { root: null, rootMargin: '300px 0px' });
  function pumpThumbs() {
    const thumbW = foldable.isUnfolded() ? 260 : 120;
    while (thumbBusy < 2 && thumbQueue.length) {
      const row = thumbQueue.shift();
      if (!row.isConnected) continue;
      const f = row._file;
      const key = `${f.path}|${f.modified}|${thumbW}`;
      const put = (data) => {
        if (!data) return;
        const img = new Image();
        img.src = `data:image/jpeg;base64,${data}`;
        row.querySelector('.mh-thumb').replaceChildren(img);
      };
      if (thumbCache.has(key)) { put(thumbCache.get(key)); continue; }
      thumbBusy++;
      EgPdf.thumbnail({ path: f.path, width: thumbW })
        .then(({ data }) => { thumbCache.set(key, data || null); put(data); })
        .catch(() => thumbCache.set(key, null))
        .finally(() => { thumbBusy--; pumpThumbs(); });
    }
  }

  async function openFile(f, row) {
    const already = shell.getTabs().find((t) => t.filePath === f.path || t.sourcePath === f.path);
    if (already) { shell.activateTab(already); showHome(false); return; }
    row.classList.add('loading');
    const before = shell.getTabs().length;
    await shell.openPaths([f.path]);
    row.classList.remove('loading');
    if (shell.getTabs().length > before) showHome(false);
  }

  function renderOpenDocs() {
    const tabs = shell.getTabs();
    $('mh-open').classList.toggle('hidden', !tabs.length);
    const box = $('mh-open-list');
    box.replaceChildren();
    const unfolded = foldable.isUnfolded();
    for (const tab of tabs) {
      const dirty = shell.isDirty(tab);
      const chip = el('div', unfolded ? 'mh-open-card' : 'mh-chip', unfolded
        ? `<div class="mh-open-info"><div class="mh-open-title"></div><div class="mh-open-sub"></div></div><button class="mh-chip-x" aria-label="Close">${MICONS.close}</button>`
        : `<span class="mh-chip-name"></span><button class="mh-chip-x" aria-label="Close">${MICONS.close}</button>`);
      if (unfolded) {
        chip.querySelector('.mh-open-title').textContent = (dirty ? '• ' : '') + tab.title;
        chip.querySelector('.mh-open-sub').textContent = `Page ${tab.view.currentPageNum} of ${tab.pdf.numPages}`;
      } else {
        chip.querySelector('.mh-chip-name').textContent = (dirty ? '• ' : '') + tab.title;
      }
      chip.addEventListener('click', (e) => {
        if (e.target.closest('.mh-chip-x')) {
          shell.closeTab(tab);
          renderOpenDocs();
          return;
        }
        shell.activateTab(tab);
        showHome(false);
      });
      box.appendChild(chip);
    }
  }

  // ---- foldable posture controller -----------------------------------------
  const maybeAutoBook = (tab, state) => {
    if (!tab || !state.isUnfolded || state.posture === 'tabletop') return;
    if (!foldAutoBook || shell.isSplit() || tab.pdf.numPages < 2 || tab._manualScroll) return;
    if (!tab.view.isBookMode()) {
      tab.view.coverPage = coverPagePref;
      if (tab === shell.getActive()) shell.setViewMode('book');
      else tab.view.setViewMode('book');
    }
  };

  const foldable = initFoldable({
    nativePlugin: EgPdf,
    onChange: (state, prev) => {
      DocView.MAX_CACHED_PIXELS = state.isUnfolded ? 48e6 : 28e6;
      const act = shell.getActive();
      if (state.posture === 'tabletop') {
        if (act?.view.isBookMode()) shell.setViewMode('scroll');
      } else if (state.isUnfolded && (!prev?.isUnfolded || prev?.posture === 'tabletop')) {
        maybeAutoBook(act, state);
      } else if (!state.isUnfolded && prev?.isUnfolded) {
        for (const t of shell.getTabs()) {
          t._manualScroll = false;
          if (t.view.isBookMode()) {
            if (t === act) shell.setViewMode('scroll');
            else t.view.setViewMode('scroll');
          }
        }
        setMarkupOpen(false);
        setBookOptsOpen(false);
        setHudHidden(false);
      }
      if (homeVisible()) {
        renderOpenDocs();
        renderList();
      }
      updateTop();
      syncCoverDisplay();
      if (bookOptsOpen) syncBookOpts();
      shell.refitAll();
    },
  });
  EgPdf.addListener?.('coverDisplayChanged', () => {
    if (bookOptsOpen) syncBookOpts();
  });
  DocView.MAX_CACHED_PIXELS = foldable.isUnfolded() ? 48e6 : 28e6;

  // A newly opened document takes the screen; closing the last one goes home.
  let knownTabs = shell.getTabs().length;
  let lastActiveTab = shell.getActive();
  shell.onChange(() => {
    const tabs = shell.getTabs();
    const n = tabs.length;
    const act = shell.getActive();
    if (n > knownTabs && homeVisible()) showHome(false);
    if (act && act !== lastActiveTab) maybeAutoBook(act, foldable.getState());
    if (n === 0 && !homeVisible()) showHome(true);
    knownTabs = n;
    lastActiveTab = act;
    if (homeVisible()) renderOpenDocs();
    updateTop();
  });
  shell.onSpreadChange(() => {
    if (!homeVisible()) updateTop();
  });

  document.addEventListener('visibilitychange', () => {
    if (document.visibilityState === 'visible' && homeVisible()) refreshList();
  });

  // ---- pinch zoom (scroll mode & book mode) --------------------------------
  let pinch = null;
  const dist = (t) => Math.hypot(t[0].clientX - t[1].clientX, t[0].clientY - t[1].clientY);
  const mid = (t) => [(t[0].clientX + t[1].clientX) / 2, (t[0].clientY + t[1].clientY) / 2];
  const viewRoot = $('viewer-root');

  // ---- book mode single-finger swipe + tap + double-tap --------------------
  let swipe = null;
  let tapTimer = null;
  let lastTapTime = 0;
  let lastTapPos = [0, 0];
  let lastTouchTime = 0;

  const isInteractiveTarget = (target) =>
    !!target.closest('a, button, input, textarea, select, .book-dogear, .annotationLayer a, .annotationLayer button, .annotationLayer input, .annotationLayer textarea, .annotationLayer select, .annotationLayer .textAnnotation, .annotationLayer .popup, .edit-item, .note-card, #selection-popup');

  const handleBookZoneTap = (tab, scrollEl, clientX, canTurn) => {
    const r = scrollEl.getBoundingClientRect();
    const rx = (clientX - r.left) / Math.max(1, r.width);
    if (canTurn && rx < 0.32) {
      if (tab.view.canStep(-1)) tab.view.stepPage(-1);
      return true;
    }
    if (canTurn && rx > 0.68) {
      if (tab.view.canStep(1)) tab.view.stepPage(1);
      return true;
    }
    setHudHidden(!hudHidden);
    return false;
  };

  viewRoot.addEventListener('touchstart', (e) => {
    if (e.touches.length === 2 && !toolActive()) {
      swipe = null;
      const scrollEl = e.target.closest('.doc-scroll');
      const tab = scrollEl && shell.getTabs().find((t) => t.view.el === scrollEl);
      if (!tab) return;
      const [mx, my] = mid(e.touches);
      const rect = scrollEl.getBoundingClientRect();
      let anchor = null;
      for (const h of tab.view.holders) {
        const r = h.getBoundingClientRect();
        if (mx >= r.left - 24 && mx <= r.right + 24 && my >= r.top - 12 && my <= r.bottom + 18) {
          anchor = { n: +h.dataset.page, rx: (mx - r.left) / r.width, ry: (my - r.top) / r.height };
          break;
        }
      }
      pinch = { tab, el: scrollEl, d0: dist(e.touches), m0: [mx, my], rect, anchor, k: 1, dx: 0, dy: 0 };
      scrollEl.style.transformOrigin = `${mx - rect.left}px ${my - rect.top}px`;
      scrollEl.style.willChange = 'transform';
      return;
    }

    if (e.touches.length === 1 && !pinch && !toolActive()) {
      const scrollEl = e.target.closest('.doc-scroll');
      const tab = scrollEl && shell.getTabs().find((t) => t.view.el === scrollEl);
      if (!tab || !tab.view.isBookMode()) return;
      if (isInteractiveTarget(e.target)) return;
      const sel = window.getSelection();
      if (sel && !sel.isCollapsed) return;
      const t0 = e.touches[0];
      swipe = {
        tab,
        el: scrollEl,
        spreadEl: scrollEl.querySelector('.book-spread.active'),
        x0: t0.clientX,
        y0: t0.clientY,
        t0: performance.now(),
        dx: 0,
        dy: 0,
        mode: null, // 'swipe' | 'scroll' | null
        canSwipe: tab.view.fitMode || !scrollEl.classList.contains('book-zoomed'),
      };
    }
  }, { passive: true });

  viewRoot.addEventListener('touchmove', (e) => {
    if (pinch && e.touches.length === 2) {
      e.preventDefault();
      const s0 = pinch.tab.view.scale;
      pinch.k = Math.min(6 / s0, Math.max(0.2 / s0, dist(e.touches) / pinch.d0));
      const [mx, my] = mid(e.touches);
      pinch.dx = mx - pinch.m0[0];
      pinch.dy = my - pinch.m0[1];
      pinch.el.style.transform = `translate(${pinch.dx}px, ${pinch.dy}px) scale(${pinch.k})`;
      return;
    }
    if (swipe && e.touches.length === 1) {
      const t = e.touches[0];
      const dx = t.clientX - swipe.x0;
      const dy = t.clientY - swipe.y0;
      swipe.dx = dx;
      swipe.dy = dy;
      if (!swipe.mode && (Math.abs(dx) > 10 || Math.abs(dy) > 10)) {
        if (swipe.canSwipe && Math.abs(dx) > Math.abs(dy) * 1.15) swipe.mode = 'swipe';
        else swipe.mode = 'scroll';
      }
      if (swipe.mode === 'swipe' && swipe.spreadEl) {
        e.preventDefault();
        const view = swipe.tab.view;
        const atEdge = (dx > 0 && !view.canStep(-1)) || (dx < 0 && !view.canStep(1));
        const tx = atEdge ? dx * 0.25 : dx;
        swipe.spreadEl.style.transition = 'none';
        swipe.spreadEl.style.transform = `translateX(${tx}px)`;
      }
    }
  }, { passive: false });

  const endPinch = () => {
    if (!pinch) return;
    const { tab, el: scrollEl, k, anchor, m0, rect, dx, dy } = pinch;
    pinch = null;
    scrollEl.style.transform = '';
    scrollEl.style.willChange = '';
    if (Math.abs(k - 1) < 0.02) return;
    const targetScale = tab.view.scale * k;
    const fitScale = tab.view.computeFitScale();
    if (tab.view.isBookMode() && targetScale <= fitScale * 1.04) {
      tab.view.setZoom(fitScale, true);
      return;
    }
    tab.view.setZoom(targetScale, false);
    if (anchor) {
      const h = tab.view.holders[anchor.n - 1];
      const elRect = scrollEl.getBoundingClientRect();
      const hRect = h.getBoundingClientRect();
      const hLeftInScroll = hRect.left - elRect.left + scrollEl.scrollLeft;
      const hTopInScroll = hRect.top - elRect.top + scrollEl.scrollTop;
      scrollEl.scrollTop = hTopInScroll + anchor.ry * hRect.height - (m0[1] + dy - rect.top);
      scrollEl.scrollLeft = hLeftInScroll + anchor.rx * hRect.width - (m0[0] + dx - rect.left);
    }
  };

  const endSwipe = () => {
    if (!swipe) return;
    const s = swipe;
    swipe = null;
    if (s.spreadEl) {
      s.spreadEl.style.transition = '';
      s.spreadEl.style.transform = '';
    }
    if (s.mode === 'swipe') {
      const dt = Math.max(1, performance.now() - s.t0);
      const vx = Math.abs(s.dx) / dt;
      if (Math.abs(s.dx) > 60 || (Math.abs(s.dx) > 24 && vx > 0.35)) {
        s.tab.view.stepPage(s.dx < 0 ? 1 : -1);
      }
      return;
    }
    if (!s.mode && Math.abs(s.dx) < 10 && Math.abs(s.dy) < 10) {
      lastTouchTime = performance.now();
      const selNow = window.getSelection();
      if (selNow && !selNow.isCollapsed) return;
      const r = s.el.getBoundingClientRect();
      const rx = (s.x0 - r.left) / Math.max(1, r.width);

      // Left/right thirds turn pages immediately with zero double-tap delay.
      if (s.canSwipe && (rx < 0.32 || rx > 0.68)) {
        clearTimeout(tapTimer);
        tapTimer = null;
        lastTapTime = 0;
        handleBookZoneTap(s.tab, s.el, s.x0, true);
        return;
      }

      const now = performance.now();
      const nearPrev = Math.hypot(s.x0 - lastTapPos[0], s.y0 - lastTapPos[1]) < 42;
      if (now - lastTapTime < 280 && nearPrev) {
        clearTimeout(tapTimer);
        tapTimer = null;
        lastTapTime = 0;
        // Double-tap toggles Fit Spread <-> 1.85x zoom anchored at tap point
        const view = s.tab.view;
        const fitScale = view.computeFitScale();
        if (!view.fitMode && view.scale > fitScale * 1.1) {
          view.setZoom(fitScale, true);
        } else {
          let anchor = null;
          for (const h of view.holders) {
            const hr = h.getBoundingClientRect();
            if (s.x0 >= hr.left && s.x0 <= hr.right && s.y0 >= hr.top && s.y0 <= hr.bottom) {
              anchor = { n: +h.dataset.page, rx: (s.x0 - hr.left) / hr.width, ry: (s.y0 - hr.top) / hr.height };
              break;
            }
          }
          const elRect = s.el.getBoundingClientRect();
          view.setZoom(Math.min(6, fitScale * 1.85), false);
          if (anchor) {
            const h = view.holders[anchor.n - 1];
            const hRect = h.getBoundingClientRect();
            const hLeft = hRect.left - elRect.left + s.el.scrollLeft;
            const hTop = hRect.top - elRect.top + s.el.scrollTop;
            s.el.scrollLeft = hLeft + anchor.rx * hRect.width - (s.x0 - elRect.left);
            s.el.scrollTop = hTop + anchor.ry * hRect.height - (s.y0 - elRect.top);
          }
        }
        return;
      }
      lastTapTime = now;
      lastTapPos = [s.x0, s.y0];
      clearTimeout(tapTimer);
      tapTimer = setTimeout(() => {
        tapTimer = null;
        const sel = window.getSelection();
        if (sel && !sel.isCollapsed) return;
        setHudHidden(!hudHidden);
      }, 250);
    }
  };

  viewRoot.addEventListener('touchend', (e) => {
    if (e.touches.length < 2) endPinch();
    if (e.touches.length === 0) endSwipe();
  });
  viewRoot.addEventListener('touchcancel', () => {
    endPinch();
    endSwipe();
  });

  // Mouse / trackpad / S-Pen click-to-turn in Book Mode
  viewRoot.addEventListener('click', (e) => {
    if (performance.now() - lastTouchTime < 500) return;
    if (toolActive() || isInteractiveTarget(e.target)) return;
    const sel = window.getSelection();
    if (sel && !sel.isCollapsed) return;
    const scrollEl = e.target.closest('.doc-scroll');
    const tab = scrollEl && shell.getTabs().find((t) => t.view.el === scrollEl);
    if (!tab || !tab.view.isBookMode()) return;
    const canTurn = tab.view.fitMode || !scrollEl.classList.contains('book-zoomed');
    handleBookZoneTap(tab, scrollEl, e.clientX, canTurn);
  });

  // ---- Android back button --------------------------------------------------
  EgPdf.addListener('backButton', () => {
    if (bookOptsOpen) return setBookOptsOpen(false);
    if (sheetOpen()) return closeSheet();
    if (markupOpen) return setMarkupOpen(false);
    if (shell.isSidebarVisible()) return shell.toggleSidebar(false);
    if (shell.closeOverlays()) return;
    if (hudHidden) return setHudHidden(false);
    if (!homeVisible() && shell.getTabs().length) return showHome(true);
    if ($('mh-q').value) { $('mh-q').value = ''; renderList(); return; }
    EgPdf.exitApp();
  });

  // ---- startup -----------------------------------------------------------------
  showHome(shell.getTabs().length === 0);
  updatePill();
  updateTop();

  // Update check ~2.5 s after launch, unless turned off in About.
  setTimeout(async () => {
    try {
      if (!(await native.update.getAutoCheck())) return;
      const info = await native.update.check();
      if (info?.available) native._emitUpdateAvailable(info);
    } catch { /* offline — try again next launch */ }
  }, 2500);
}
