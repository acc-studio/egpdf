import * as pdfjsLib from 'pdfjs-dist';
import { mountEditLayer, commitActiveTextEdits, noteInitials, noteHue, formatNoteDate } from './edits.js';
import {
  decodePdfString,
  isDangerousScheme,
  classifyLink,
  parseRemoteFragment,
  formatLinkTooltip,
  recoverWinLaunchTargets,
} from './links.js';

pdfjsLib.GlobalWorkerOptions.workerSrc = './dist/pdf.worker.min.mjs';

export { pdfjsLib };

// temporary trace buffer for self-test debugging
export const viewerDebug = [];
const dbg = (msg) => { if (viewerDebug.length < 400) viewerDebug.push(performance.now().toFixed(0) + ' ' + msg); };

export async function loadPdf(bytes) {
  // pdf.js transfers the buffer to its worker, so hand it a copy.
  const task = pdfjsLib.getDocument({ data: bytes.slice() });
  return await task.promise;
}

// Zoom preference, remembered across launches (localStorage works in both
// the Electron renderer and the web build). Either {fit: true} or {scale}.
const ZOOM_PREF_KEY = 'egpdf.zoom';

export function savedZoomPref() {
  try {
    const p = JSON.parse(localStorage.getItem(ZOOM_PREF_KEY));
    if (p && p.fit === true) return { fit: true };
    if (p && typeof p.scale === 'number' && p.scale >= 0.2 && p.scale <= 6) return { scale: p.scale };
  } catch { /* absent or malformed — fall through to default */ }
  return null;
}

function saveZoomPref(fitMode, scale) {
  if (!DocView.PERSIST_ZOOM) return;
  try {
    localStorage.setItem(ZOOM_PREF_KEY, JSON.stringify(fitMode ? { fit: true } : { scale }));
  } catch { /* storage unavailable — zoom just won't persist */ }
}

// Minimal link service: enough for the annotation layer to render links and
// interactive form widgets without pulling in the full pdf.js viewer.
class MiniLinkService {
  constructor(view) {
    this.view = view;
    this.externalLinkTarget = 2; // BLANK
    this.externalLinkRel = 'noopener noreferrer';
    this.externalLinkEnabled = true;
    this.isInPresentationMode = false;
  }
  getDestinationHash() { return '#'; }
  getAnchorUrl() { return '#'; }
  addLinkAttributes(link, url, newWindow = false) {
    const info = classifyLink(url);
    link.rel = 'noopener noreferrer';
    const tip = formatLinkTooltip(url);
    if (tip) link.title = tip;
    link.dataset.egpdfHref = url;
    if (info.kind === 'external') {
      link.href = info.url;
      link.target = '_blank';
    } else {
      link.href = '#';
    }
    link.onclick = (e) => {
      e.preventDefault();
      e.stopPropagation();
      this.view.onOpenLink(url, { newWindow: !!newWindow, tab: this.view.tab });
      return false;
    };
  }
  async goToDestination(dest) {
    try {
      const pdf = this.view.pdf;
      const explicit = typeof dest === 'string' ? await pdf.getDestination(dest) : dest;
      if (!Array.isArray(explicit)) return;
      const ref = explicit[0];
      const pageIndex = typeof ref === 'object' && ref !== null
        ? await pdf.getPageIndex(ref) : ref;
      if (!Number.isInteger(pageIndex) || pageIndex < 0 || pageIndex >= pdf.numPages) return;
      const pageNum = pageIndex + 1;
      let cssOffsetY = 0;
      const modeName = explicit[1]?.name;
      let topPdf = null;
      if (modeName === 'XYZ' && typeof explicit[3] === 'number' && Number.isFinite(explicit[3])) {
        topPdf = explicit[3];
      } else if ((modeName === 'FitH' || modeName === 'FitBH') && typeof explicit[2] === 'number' && Number.isFinite(explicit[2])) {
        topPdf = explicit[2];
      }
      if (topPdf !== null && !this.view.isBookMode()) {
        const size = this.view.baseSizes[pageIndex];
        if (size) {
          const page = await pdf.getPage(pageNum);
          const vp = page.getViewport({ scale: this.view.scale });
          const [, vy] = vp.convertToViewportPoint(0, topPdf);
          cssOffsetY = Math.max(0, Math.min(vp.height, vy));
        }
      }
      this.view.scrollToPage(pageNum, cssOffsetY);
    } catch { /* broken destination — ignore */ }
  }
  goToPage(n) { this.view.scrollToPage(n); }
  executeNamedAction(action) {
    switch (action) {
      case 'NextPage': this.view.stepPage(1); break;
      case 'PrevPage': this.view.stepPage(-1); break;
      case 'FirstPage': this.view.scrollToPage(1); break;
      case 'LastPage': this.view.scrollToPage(this.view.holders.length); break;
      default: break;
    }
  }
  executeSetOCGState() {}
}

export class DocView {
  /**
   * opts: { tab, root, onCurrentPage(n), onPageRendered(pageNum, holder) }
   */
  constructor(opts) {
    this.tab = opts.tab;
    this.pdf = opts.tab.pdf;
    this.onCurrentPage = opts.onCurrentPage || (() => {});
    this.onPageRendered = opts.onPageRendered || (() => {});
    this.onZoom = opts.onZoom || (() => {});
    this.onScroll = opts.onScroll || (() => {});
    this.onSpreadChange = opts.onSpreadChange || (() => {});
    this.onToggleBookmark = opts.onToggleBookmark || (() => {});
    this.onOpenLink = opts.onOpenLink || (() => {});
    this.viewMode = opts.viewMode === 'book' ? 'book' : 'scroll';
    this.coverPage = !!opts.coverPage;
    this.spreads = [];
    this.currentSpreadIndex = 0;
    this._bookStage = null;
    this._spreadEls = [];
    this._dogEarBtn = null;
    const pref = DocView.PERSIST_ZOOM ? savedZoomPref() : null;
    if (pref && !pref.fit) {
      this.scale = pref.scale;
      this.fitMode = false;
    } else {
      this.scale = 1;
      this.fitMode = true;
    }
    this.epoch = 0;
    this.holders = [];
    this.baseSizes = [];
    this.linkService = new MiniLinkService(this);
    this.fieldObjects = null;
    this.currentPageNum = 1;

    this.el = document.createElement('div');
    this.el.className = 'doc-scroll';
    opts.root.appendChild(this.el);

    this.el.addEventListener('scroll', () => {
      this.trackCurrentPage();
      this.onScroll();
      // IO may be paused while the window is occluded; keep scroll rendering.
      this.renderVisible();
    });
    this.el.addEventListener('wheel', (e) => {
      if (!e.ctrlKey) return;
      e.preventDefault();
      this.setZoom(this.scale * (e.deltaY < 0 ? 1.1 : 1 / 1.1));
    }, { passive: false });

    this.buildObserver();
  }

  buildObserver() {
    this.observer?.disconnect();
    dbg('buildObserver holders=' + this.holders.length);
    if (this.isBookMode()) return;
    this.observer = new IntersectionObserver((entries) => {
      for (const en of entries) {
        const n = +en.target.dataset.page;
        dbg(`io p${n} intersecting=${en.isIntersecting}`);
        en.target._away = !en.isIntersecting;
        // Pages that scroll out of range are kept rendered — scrolling back
        // must not flash white. evict() reclaims memory only over budget.
        if (en.isIntersecting) this.renderPage(n);
        else this.scheduleEvict();
      }
    }, { root: this.el, rootMargin: '900px 0px' });
    for (const h of this.holders) this.observer.observe(h);
  }

  isBookMode() {
    return this.viewMode === 'book';
  }

  getSpineGap() {
    if (this.baseSizes.length <= 1) return 0;
    const raw = parseFloat(getComputedStyle(document.documentElement).getPropertyValue('--fold-hinge-w'));
    if (Number.isFinite(raw) && raw >= 0) return raw;
    return document.documentElement.classList.contains('mobile') ? 2 : 4;
  }

  computeSpreads() {
    const N = this.holders.length;
    if (N === 0) return [];
    if (N === 1) return [[1, null]];
    const out = [];
    let p = 1;
    if (this.coverPage) {
      out.push([null, 1]);
      p = 2;
    }
    while (p <= N) {
      const right = p + 1 <= N ? p + 1 : null;
      out.push([p, right]);
      p += 2;
    }
    return out;
  }

  getSpreadForPage(n) {
    if (!this.spreads.length) return 0;
    const clamped = Math.min(this.holders.length, Math.max(1, n));
    for (let i = 0; i < this.spreads.length; i++) {
      const [l, r] = this.spreads[i];
      if (l === clamped || r === clamped) return i;
    }
    return 0;
  }

  getCurrentSpread() {
    const total = this.spreads.length;
    const index = Math.min(Math.max(0, this.currentSpreadIndex), Math.max(0, total - 1));
    const pages = this.spreads[index] || [null, null];
    const [l, r] = pages;
    const label = l && r ? `${l}–${r}` : String(l || r || 1);
    return { index, total, pages, label };
  }

  // Rendered pages are cached until their canvases exceed this pixel budget
  // (~24 typical pages, a few hundred MB of bitmap). Beyond it, the pages
  // farthest from the viewport are dropped first.
  static MAX_CACHED_PIXELS = 96e6;

  // Horizontal room left around a fit-width page, in CSS px.
  static FIT_MARGIN = 56;

  // Remember the zoom across documents/launches. The phone layout turns this
  // off: every document opens fit-to-width, pinch-zoom is per document.
  static PERSIST_ZOOM = true;

  scheduleEvict() {
    if (this._evictTimer) return;
    this._evictTimer = setTimeout(() => { this._evictTimer = null; this.evict(); }, 400);
  }

  evict() {
    const mid = this.el.scrollTop + this.el.clientHeight / 2;
    const away = [];
    let total = 0;
    for (const h of this.holders) {
      const canvas = h.querySelector('canvas');
      if (!canvas) continue;
      const px = canvas.width * canvas.height;
      total += px;
      if (h._away) {
        const dist = this.isBookMode()
          ? Math.abs(this.getSpreadForPage(+h.dataset.page) - this.currentSpreadIndex)
          : Math.abs(h.offsetTop + h.offsetHeight / 2 - mid);
        away.push({ h, px, dist });
      }
    }
    away.sort((a, b) => b.dist - a.dist);
    for (const { h, px } of away) {
      if (total <= DocView.MAX_CACHED_PIXELS) break;
      this.destroyPage(+h.dataset.page);
      total -= px;
    }
  }

  // Reparent the view. Detaching an IntersectionObserver's root kills it in
  // Chromium, so rebuild the observer after any DOM move.
  attachTo(rootEl) {
    if (this.el.parentElement === rootEl) return;
    rootEl.appendChild(this.el);
    if (!this.isBookMode()) this.buildObserver();
    setTimeout(() => this.renderVisible(), 0);
  }

  _makeBlankPage(refPageNum) {
    const blank = document.createElement('div');
    blank.className = 'book-blank-page';
    blank.dataset.refPage = refPageNum;
    return blank;
  }

  _ensureDogEarBtn() {
    if (this._dogEarBtn) return this._dogEarBtn;
    const btn = document.createElement('button');
    btn.type = 'button';
    btn.className = 'book-dogear';
    btn.title = 'Bookmark page (D)';
    btn.setAttribute('aria-label', 'Bookmark page');
    btn.innerHTML = '<span class="book-dogear-cut"></span><span class="book-dogear-flap"></span>';
    btn.addEventListener('pointerdown', (e) => e.stopPropagation());
    btn.addEventListener('touchstart', (e) => e.stopPropagation(), { passive: true });
    btn.addEventListener('touchend', (e) => e.stopPropagation(), { passive: true });
    btn.addEventListener('click', (e) => {
      e.preventDefault();
      e.stopPropagation();
      const target = this.getBookmarkTargetPage();
      if (target) this.onToggleBookmark(target);
    });
    this._dogEarBtn = btn;
    return btn;
  }

  getBookmarkTargetPage() {
    if (!this.holders.length) return 0;
    if (this.isBookMode()) {
      const sp = this.spreads[this.currentSpreadIndex];
      if (sp) return sp[1] || sp[0] || this.currentPageNum;
    }
    return this.currentPageNum;
  }

  mountDogEar() {
    if (!this.isBookMode()) {
      this._dogEarBtn?.remove();
      return;
    }
    const target = this.getBookmarkTargetPage();
    const holder = target ? this.holders[target - 1] : null;
    if (!holder) return;
    const btn = this._ensureDogEarBtn();
    if (btn.parentElement !== holder || holder.lastElementChild !== btn) {
      holder.appendChild(btn);
    }
  }

  setBookmarked(on) {
    this._ensureDogEarBtn().classList.toggle('bookmarked', !!on);
  }

  _buildBookDom() {
    this.observer?.disconnect();
    this.el.classList.add('book-mode');
    this.el.classList.remove('book-zoomed');
    const stage = document.createElement('div');
    stage.className = 'book-stage';
    this._bookStage = stage;
    this.spreads = this.computeSpreads();
    this._spreadEls = [];

    for (let idx = 0; idx < this.spreads.length; idx++) {
      const [l, r] = this.spreads[idx];
      const spreadEl = document.createElement('div');
      spreadEl.className = 'book-spread';
      spreadEl.dataset.spread = idx;
      if (this.holders.length === 1) {
        spreadEl.classList.add('single-page');
        const slot = document.createElement('div');
        slot.className = 'book-slot book-single';
        slot.appendChild(this.holders[0]);
        spreadEl.appendChild(slot);
      } else {
        const leftSlot = document.createElement('div');
        leftSlot.className = 'book-slot book-left';
        leftSlot.appendChild(l ? this.holders[l - 1] : this._makeBlankPage(r));

        const spine = document.createElement('div');
        spine.className = 'book-spine';

        const rightSlot = document.createElement('div');
        rightSlot.className = 'book-slot book-right';
        rightSlot.appendChild(r ? this.holders[r - 1] : this._makeBlankPage(l));

        spreadEl.append(leftSlot, spine, rightSlot);
      }
      stage.appendChild(spreadEl);
      this._spreadEls.push(spreadEl);
    }
    this.el.replaceChildren(stage);
    this.sizeBlankPages();
  }

  _buildScrollDom() {
    this._dogEarBtn?.remove();
    this.el.classList.remove('book-mode', 'book-zoomed');
    this._bookStage = null;
    this._spreadEls = [];
    this.spreads = [];
    for (const h of this.holders) h._away = false;
    this.el.replaceChildren(...this.holders);
    this.buildObserver();
  }

  sizeBlankPages() {
    if (!this._bookStage) return;
    for (const blank of this._bookStage.querySelectorAll('.book-blank-page')) {
      const ref = +blank.dataset.refPage;
      const s = this.baseSizes[ref - 1];
      if (!s) continue;
      blank.style.width = Math.floor(s.w * this.scale) + 'px';
      blank.style.height = Math.floor(s.h * this.scale) + 'px';
    }
  }

  setViewMode(mode, { preservePage = true, fit = true } = {}) {
    const nextMode = mode === 'book' ? 'book' : 'scroll';
    if (nextMode === this.viewMode && (nextMode === 'scroll' || this._bookStage)) {
      if (fit) this.refit();
      return;
    }
    const page = preservePage ? this.currentPageNum : 1;
    this.viewMode = nextMode;
    if (nextMode === 'book') {
      this._buildBookDom();
      const targetIdx = this.getSpreadForPage(page);
      this._activateSpread(targetIdx, 0);
      if (fit) {
        const nextScale = this.computeFitScale();
        this.setZoom(nextScale, true, true);
      } else {
        this.sizeBlankPages();
      }
      this.currentPageNum = page;
      this.el.scrollTop = 0;
      this.el.scrollLeft = 0;
      this.onCurrentPage(this.currentPageNum);
      this.onSpreadChange(this.getCurrentSpread());
      this.onScroll();
      setTimeout(() => this.renderVisible(), 0);
    } else {
      this._buildScrollDom();
      if (fit) this.setZoom(this.computeFitScale(), true, true);
      this.scrollToPage(page);
      this.onCurrentPage(this.currentPageNum);
      this.onSpreadChange(this.getCurrentSpread());
      this.onScroll();
      setTimeout(() => this.renderVisible(), 0);
    }
  }

  setCoverPage(on) {
    const next = !!on;
    if (next === this.coverPage) return;
    this.coverPage = next;
    if (!this.isBookMode() || !this.holders.length) return;
    const page = this.currentPageNum;
    this._buildBookDom();
    const targetIdx = this.getSpreadForPage(page);
    this._activateSpread(targetIdx, 0);
    if (this.fitMode) this.setZoom(this.computeFitScale(), true, true);
    else this.sizeBlankPages();
    this.currentPageNum = page;
    this.onCurrentPage(this.currentPageNum);
    this.onSpreadChange(this.getCurrentSpread());
    this.onScroll();
    setTimeout(() => this.renderVisible(), 0);
  }

  _activateSpread(index, animDir = 0) {
    if (!this._spreadEls.length) return;
    const clamped = Math.min(this._spreadEls.length - 1, Math.max(0, index));
    this.currentSpreadIndex = clamped;
    this._spreadEls.forEach((el, i) => {
      el.classList.remove('turn-next', 'turn-prev');
      el.classList.toggle('active', i === clamped);
    });
    this.mountDogEar();
    const activeEl = this._spreadEls[clamped];
    if (activeEl && animDir !== 0) {
      const cls = animDir > 0 ? 'turn-next' : 'turn-prev';
      void activeEl.offsetWidth;
      activeEl.classList.add(cls);
      const cleanup = () => activeEl.classList.remove(cls);
      activeEl.addEventListener('animationend', cleanup, { once: true });
      setTimeout(cleanup, 240);
    }
  }

  goToSpread(index, animDir = 0, explicitPage = null) {
    if (!this.isBookMode() || !this.spreads.length) return;
    const clamped = Math.min(this.spreads.length - 1, Math.max(0, index));
    this._activateSpread(clamped, animDir);
    this.el.scrollTop = 0;
    this.el.scrollLeft = 0;

    if (this.fitMode) {
      const targetFit = this.computeFitScale();
      if (Math.abs(targetFit - this.scale) > 0.005) {
        this.setZoom(targetFit, true);
      }
    }

    const [l, r] = this.spreads[clamped];
    const nextPage = explicitPage && (explicitPage === l || explicitPage === r)
      ? explicitPage
      : (l || r || 1);
    if (nextPage !== this.currentPageNum) {
      this.currentPageNum = nextPage;
      this.onCurrentPage(nextPage);
    }
    this.renderVisible();
    this.onSpreadChange(this.getCurrentSpread());
    this.onScroll();
  }

  async init() {
    const N = this.pdf.numPages;
    try { this.fieldObjects = await this.pdf.getFieldObjects(); } catch { this.fieldObjects = null; }
    for (let n = 1; n <= N; n++) {
      const page = await this.pdf.getPage(n);
      const vp = page.getViewport({ scale: 1 });
      this.baseSizes.push({ w: vp.width, h: vp.height });
    }
    for (let n = 1; n <= N; n++) {
      const holder = document.createElement('div');
      holder.className = 'page-holder';
      holder.dataset.page = n;
      this.holders.push(holder);
    }
    if (this.isBookMode()) {
      this._buildBookDom();
      this._activateSpread(0, 0);
      if (this.fitMode) this.scale = this.computeFitScale();
      for (let n = 1; n <= N; n++) this.sizeHolder(this.holders[n - 1], n);
      this.sizeBlankPages();
      this.el.classList.toggle('book-zoomed', !this.fitMode && this.scale > this.computeFitScale() * 1.03);
      this.el.scrollTop = 0;
      this.el.scrollLeft = 0;
      setTimeout(() => this.renderVisible(), 0);
      this.onSpreadChange(this.getCurrentSpread());
      this.onScroll();
      return;
    }
    if (this.fitMode) this.scale = this.computeFitScale();
    for (let n = 1; n <= N; n++) {
      const holder = this.holders[n - 1];
      this.sizeHolder(holder, n);
      this.el.appendChild(holder);
      this.observer.observe(holder);
    }
    this.el.scrollTop = 0;
    setTimeout(() => this.renderVisible(), 0);
    this.onScroll();
  }

  computeFitScale() {
    if (!this.isBookMode()) {
      const maxW = Math.max(...this.baseSizes.map(s => s.w), 1);
      return Math.max(0.2, (this.el.clientWidth - DocView.FIT_MARGIN) / maxW);
    }
    const cw = this.el.clientWidth;
    const ch = this.el.clientHeight;
    if (cw <= 0 || ch <= 0) return 1;
    const mobile = document.documentElement.classList.contains('mobile');
    const padX = mobile ? 2 : (cw >= 580 ? 20 : 10);
    const padY = mobile ? 2 : (cw >= 580 ? 18 : 12);
    if (this.baseSizes.length <= 1) {
      const s = this.baseSizes[0] || { w: 600, h: 800 };
      return Math.min(6, Math.max(0.2, Math.min((cw - padX * 2) / s.w, (ch - padY * 2) / s.h)));
    }
    const spread = this.spreads[this.currentSpreadIndex] || [1, this.baseSizes.length >= 2 ? 2 : null];
    const [l, r] = spread;
    const sL = l ? this.baseSizes[l - 1] : this.baseSizes[r - 1];
    const sR = r ? this.baseSizes[r - 1] : this.baseSizes[l - 1];
    const maxW = Math.max(sL.w, sR.w, 1);
    const maxH = Math.max(sL.h, sR.h, 1);

    const rootStyle = getComputedStyle(document.documentElement);
    const leftW = parseFloat(rootStyle.getPropertyValue('--fold-left-w'));
    const rightW = parseFloat(rootStyle.getPropertyValue('--fold-right-w'));
    const spine = this.getSpineGap();
    const halfW = (Number.isFinite(leftW) && Number.isFinite(rightW) && leftW > 0 && rightW > 0)
      ? Math.min(leftW, rightW) - padX
      : (cw - padX * 2 - spine) / 2;
    return Math.min(6, Math.max(0.2, Math.min(halfW / maxW, (ch - padY * 2) / maxH)));
  }

  sizeHolder(holder, n) {
    const s = this.baseSizes[n - 1];
    holder.style.width = Math.floor(s.w * this.scale) + 'px';
    holder.style.height = Math.floor(s.h * this.scale) + 'px';
  }

  setZoom(scale, fitMode = false, force = false) {
    scale = Math.min(6, Math.max(0.2, scale));
    dbg(`setZoom ${this.scale}->${scale} fit=${fitMode}`);
    if (!force && Math.abs(scale - this.scale) < 0.001 && fitMode === this.fitMode) return;
    this.fitMode = fitMode;
    saveZoomPref(fitMode, scale);
    const ratioY = this.el.scrollHeight > 0 ? this.el.scrollTop / this.el.scrollHeight : 0;
    const ratioX = this.el.scrollWidth > 0 ? this.el.scrollLeft / this.el.scrollWidth : 0;
    this.scale = scale;
    this.epoch++;
    for (let n = 1; n <= this.holders.length; n++) {
      this.markStale(n);
      this.sizeHolder(this.holders[n - 1], n);
    }
    this.sizeBlankPages();
    if (this.isBookMode()) {
      const zoomed = !fitMode && scale > this.computeFitScale() * 1.03;
      this.el.classList.toggle('book-zoomed', zoomed);
      if (fitMode || !zoomed) {
        this.el.scrollTop = 0;
        this.el.scrollLeft = 0;
      } else {
        this.el.scrollTop = ratioY * this.el.scrollHeight;
        this.el.scrollLeft = ratioX * this.el.scrollWidth;
      }
    } else {
      this.el.scrollTop = ratioY * this.el.scrollHeight;
    }
    // IntersectionObserver re-fires for visible holders after resize, but not
    // when the window is occluded — render the visible range directly.
    setTimeout(() => this.renderVisible(), 0);
    this.onZoom(scale);
  }

  refit() {
    if (this.fitMode) this.setZoom(this.computeFitScale(), true);
  }

  renderVisible() {
    if (this.isBookMode()) {
      const activeIdx = this.currentSpreadIndex;
      for (let i = 0; i < this.spreads.length; i++) {
        const away = Math.abs(i - activeIdx) > 1;
        for (const p of this.spreads[i]) {
          if (p) this.holders[p - 1]._away = away;
        }
      }
      const cur = this.spreads[activeIdx] || [];
      for (const p of cur) {
        if (p) this.renderPage(p);
      }
      const prefetch = [];
      if (activeIdx + 1 < this.spreads.length) prefetch.push(...this.spreads[activeIdx + 1]);
      if (activeIdx - 1 >= 0) prefetch.push(...this.spreads[activeIdx - 1]);
      if (prefetch.length) {
        queueMicrotask(() => {
          if (!this.isBookMode() || this.currentSpreadIndex !== activeIdx) return;
          for (const p of prefetch) {
            if (p) this.renderPage(p);
          }
        });
      }
      this.scheduleEvict();
      return;
    }
    const top = this.el.scrollTop;
    const bottom = top + this.el.clientHeight;
    // Queue truly visible pages before the ±900px prefetch margin, so during
    // a fast scroll the pixels the user is looking at render first.
    const deferred = [];
    for (let n = 1; n <= this.holders.length; n++) {
      const h = this.holders[n - 1];
      const hTop = h.offsetTop, hBottom = h.offsetTop + h.offsetHeight;
      if (hBottom < top - 900 || hTop > bottom + 900) continue;
      if (hBottom >= top && hTop <= bottom) this.renderPage(n);
      else deferred.push(n);
    }
    for (const n of deferred) this.renderPage(n);
  }

  trackCurrentPage() {
    if (this.isBookMode()) return;
    const mid = this.el.scrollTop + this.el.clientHeight * 0.4;
    let cur = 1;
    for (let n = 1; n <= this.holders.length; n++) {
      const h = this.holders[n - 1];
      if (h.offsetTop <= mid) cur = n; else break;
    }
    if (cur !== this.currentPageNum) {
      this.currentPageNum = cur;
      this.onCurrentPage(cur);
    }
  }

  async navigateToFragment(fragment) {
    const parsed = parseRemoteFragment(fragment);
    if (!parsed) return false;
    if (parsed.page) {
      this.scrollToPage(parsed.page);
      return true;
    }
    if (parsed.dest) {
      await this.linkService.goToDestination(parsed.dest);
      return true;
    }
    return false;
  }

  scrollToPage(n, cssOffsetY = 0) {
    n = Math.min(this.holders.length, Math.max(1, n));
    if (this.isBookMode()) {
      const idx = this.getSpreadForPage(n);
      this.goToSpread(idx, 0, n);
      return;
    }
    this.el.scrollTop = this.holders[n - 1].offsetTop - 16 + cssOffsetY;
    this.trackCurrentPage();
    this.renderVisible();
  }

  // Step one page down (+1) or up (-1). Stepping up from the middle of a page
  // first snaps back to that page's top, then moves on to the previous page.
  stepPage(dir) {
    if (this.isBookMode()) {
      if (!this.canStep(dir)) return;
      const d = dir > 0 ? 1 : -1;
      this.goToSpread(this.currentSpreadIndex + d, d);
      return;
    }
    const cur = this.currentPageNum;
    if (dir < 0) {
      const curTop = this.holders[cur - 1].offsetTop - 16;
      if (this.el.scrollTop - curTop > 8) { this.scrollToPage(cur); return; }
    }
    this.scrollToPage(cur + dir);
  }

  canStep(dir) {
    if (!this.holders.length) return false;
    if (this.isBookMode()) {
      return dir > 0 ? this.currentSpreadIndex < this.spreads.length - 1 : this.currentSpreadIndex > 0;
    }
    if (dir > 0) return this.currentPageNum < this.holders.length;
    return this.currentPageNum > 1 || this.el.scrollTop - (this.holders[0].offsetTop - 16) > 8;
  }

  async renderPage(n) {
    const holder = this.holders[n - 1];
    if (!holder || holder._rendered || holder._rendering) { dbg(`rp p${n} skip`); return; }
    dbg(`rp p${n} start epoch=${this.epoch}`);
    holder._rendering = true;
    const myEpoch = this.epoch;
    // A zoom bump (epoch change) or cancel aborts this render. The page may
    // still be visible with nothing to re-trigger it (the IntersectionObserver
    // only fires on transitions), so retry once the abort fully unwinds.
    let retry = false;
    try {
      const page = await this.pdf.getPage(n);
      if (myEpoch !== this.epoch) { retry = true; return; }
      const viewport = page.getViewport({ scale: this.scale });
      holder.style.setProperty('--scale-factor', viewport.scale);

      const canvas = document.createElement('canvas');
      const dpr = Math.min(window.devicePixelRatio || 1, 2);
      canvas.width = Math.floor(viewport.width * dpr);
      canvas.height = Math.floor(viewport.height * dpr);
      canvas.style.width = '100%';
      canvas.style.height = '100%';
      const ctx = canvas.getContext('2d', { alpha: false });

      const task = page.render({
        canvasContext: ctx,
        viewport,
        transform: dpr !== 1 ? [dpr, 0, 0, dpr, 0, 0] : null,
        annotationMode: pdfjsLib.AnnotationMode.ENABLE_FORMS,
      });
      holder._task = task;
      await task.promise;
      holder._task = null;
      if (myEpoch !== this.epoch) { retry = true; return; }
      holder.replaceChildren(canvas);

      // Text layer (selection + search highlighting)
      const textDiv = document.createElement('div');
      textDiv.className = 'textLayer';
      holder.appendChild(textDiv);
      try {
        const tl = new pdfjsLib.TextLayer({
          textContentSource: page.streamTextContent(),
          container: textDiv,
          viewport,
        });
        holder._textLayer = tl;
        await tl.render();
      } catch (e) { console.warn('text layer failed', e); }
      if (myEpoch !== this.epoch) { retry = true; return; }

      // Annotation layer (interactive forms, links)
      try {
        const annotations = await page.getAnnotations({ intent: 'display' });
        if (annotations.length) {
          // Promote relative/local file links (pdf.js leaves `url` undefined
          // and stores the raw target in `unsafeUrl`) so LinkAnnotationElement
          // actually renders an <a> element. Also lazily recover `/Win`-only
          // `/Launch` / `/GoToR` link actions that lack a top-level `/F`.
          const isLinkAnnot = (a) =>
            a.subtype === 'Link' || a.annotationType === 2;
          const normalized = annotations.map((a) => {
            if (!isLinkAnnot(a) || a.url || !a.unsafeUrl) return a;
            const decoded = decodePdfString(a.unsafeUrl).trim();
            if (!decoded || isDangerousScheme(decoded)) return a;
            return { ...a, url: decoded };
          });
          const orphanIds = [];
          for (const a of normalized) {
            if (isLinkAnnot(a) && !a.url && !a.unsafeUrl && !a.dest && !a.action
              && !a.attachment && !a.setOCGState && !a.resetForm && a.id) {
              orphanIds.push(a.id);
            }
          }
          if (orphanIds.length) {
            const recovered = await recoverWinLaunchTargets(this.tab, orphanIds);
            if (recovered.size) {
              for (let i = 0; i < normalized.length; i++) {
                const a = normalized[i];
                const target = a.id && recovered.get(a.id);
                if (target && !isDangerousScheme(target)) {
                  normalized[i] = { ...a, url: target };
                }
              }
            }
          }
          if (myEpoch !== this.epoch) { retry = true; return; }
          const annotDiv = document.createElement('div');
          annotDiv.className = 'annotationLayer';
          holder.appendChild(annotDiv);
          const layer = new pdfjsLib.AnnotationLayer({
            div: annotDiv,
            accessibilityManager: null,
            annotationCanvasMap: null,
            annotationEditorUIManager: null,
            page,
            viewport: viewport.clone({ dontFlip: true }),
            structTreeLayer: null,
          });
          await layer.render({
            annotations: normalized,
            imageResourcesPath: './dist/images/',
            renderForms: true,
            linkService: this.linkService,
            downloadManager: null,
            annotationStorage: this.pdf.annotationStorage,
            enableScripting: false,
            hasJSActions: false,
            fieldObjects: this.fieldObjects,
          });
          // Some generators write an auto-computed "fit the box" font size into
          // multiline fields' DA, which turns short values into billboard
          // text — cap anything absurd at a readable size.
          for (const ta of annotDiv.querySelectorAll('textarea')) {
            const m = /calc\(([\d.]+)px/.exec(ta.style.fontSize || '');
            if (!m || +m[1] > 24) ta.style.fontSize = 'calc(11px * var(--scale-factor))';
          }
          annotDiv.querySelectorAll('input, textarea').forEach((el) => { el.spellcheck = false; });
          decorateCommentPopups(annotDiv);
        }
      } catch (e) { console.warn('annotation layer failed', e); }
      if (myEpoch !== this.epoch) { retry = true; return; }

      // Edit overlay
      const editLayer = document.createElement('div');
      editLayer.className = 'edit-layer';
      holder.appendChild(editLayer);
      mountEditLayer(this.tab, n, editLayer, viewport, holder);

      holder._viewport = viewport;
      holder._rendered = true;
      if (this.isBookMode()) this.mountDogEar();
      dbg(`rp p${n} done`);
      this.scheduleEvict();
      this.onPageRendered(n, holder);
    } catch (e) {
      dbg(`rp p${n} error ${e?.name}: ${e?.message}`);
      if (e?.name === 'RenderingCancelledException') retry = true;
      else console.warn('render page failed', n, e);
    } finally {
      holder._rendering = false;
      if (retry) queueMicrotask(() => this.renderVisible());
    }
  }

  // Invalidate a page for re-render (zoom changed) but keep its canvas: the
  // CSS 100%-sized bitmap stretches to the new holder size, so the old pixels
  // stay on screen until the fresh render replaces them — no white flash.
  // The interactive layers (text/annotations/edits) would sit misaligned over
  // the stretched bitmap, so those are dropped immediately.
  markStale(n) {
    const holder = this.holders[n - 1];
    if (!holder) return;
    if (holder._task) { try { holder._task.cancel(); } catch {} holder._task = null; }
    const canvas = holder.querySelector('canvas');
    if (canvas) holder.replaceChildren(canvas);
    else holder.replaceChildren();
    if (this.isBookMode()) this.mountDogEar();
    holder._rendered = false;
    holder._viewport = null;
  }

  async renderCoverBase64(maxWidth = 720) {
    try {
      const page = await this.pdf.getPage(1);
      const vp1 = page.getViewport({ scale: 1 });
      const scale = Math.min(3, Math.max(0.4, maxWidth / Math.max(1, vp1.width)));
      const vp = page.getViewport({ scale });
      const canvas = document.createElement('canvas');
      canvas.width = Math.max(1, Math.floor(vp.width));
      canvas.height = Math.max(1, Math.floor(vp.height));
      const ctx = canvas.getContext('2d', { alpha: false });
      ctx.fillStyle = '#ffffff';
      ctx.fillRect(0, 0, canvas.width, canvas.height);
      await page.render({ canvasContext: ctx, viewport: vp }).promise;
      return canvas.toDataURL('image/jpeg', 0.88).split(',')[1] || null;
    } catch {
      return null;
    }
  }

  pulseJournalItem(journalId) {
    if (!journalId) return;
    setTimeout(() => {
      for (const el of this.el.querySelectorAll(`.edit-item[data-journal-id="${CSS.escape(journalId)}"]`)) {
        el.classList.remove('egp-pulse');
        void el.offsetWidth;
        el.classList.add('egp-pulse');
        setTimeout(() => el.classList.remove('egp-pulse'), 1400);
      }
    }, 120);
  }

  destroyPage(n) {
    const holder = this.holders[n - 1];
    if (!holder) return;
    dbg(`dp p${n}`);
    if (holder._task) { try { holder._task.cancel(); } catch {} holder._task = null; }
    if (holder._rendered || holder.childNodes.length) {
      holder.replaceChildren();
      holder._rendered = false;
      holder._viewport = null;
    }
  }

  refreshEditLayer(pageNum) {
    const holder = this.holders[pageNum - 1];
    if (!holder || !holder._rendered) return;
    const layer = holder.querySelector('.edit-layer');
    if (layer) {
      commitActiveTextEdits();
      layer.replaceChildren();
      mountEditLayer(this.tab, pageNum, layer, holder._viewport, holder, true);
    }
  }

  show() { this.el.classList.remove('hidden'); }
  hide() { this.el.classList.add('hidden'); }

  destroy() {
    if (this._evictTimer) { clearTimeout(this._evictTimer); this._evictTimer = null; }
    this.observer?.disconnect();
    for (let n = 1; n <= this.holders.length; n++) this.destroyPage(n);
    this.el.remove();
    try { this.pdf.destroy(); } catch {}
  }
}

// pdf.js builds comment popups lazily (on first hover/click) with a bare
// header and an untranslated date — restyle each one into the same card the
// edit layer uses: avatar, author, readable date.
function decorateCommentPopups(annotDiv) {
  const decorate = (popup) => {
    if (popup._egp) return;
    popup._egp = true;
    const header = popup.querySelector(':scope > .header');
    if (!header) return;
    if (popup.style.outlineColor) popup.style.setProperty('--egp-accent', popup.style.outlineColor);
    const name = header.querySelector('h1')?.textContent?.trim() || '';
    const avatar = document.createElement('div');
    avatar.className = 'egp-avatar';
    avatar.textContent = noteInitials(name);
    avatar.style.setProperty('--hue', noteHue(name));
    const meta = document.createElement('div');
    meta.className = 'egp-meta';
    const author = document.createElement('div');
    author.className = 'egp-author';
    author.textContent = name || 'Unknown author';
    meta.append(author);
    const dateEl = header.querySelector('.popupDate');
    try {
      const ts = JSON.parse(dateEl?.dataset.l10nArgs || '{}').dateObj;
      const when = ts ? formatNoteDate(new Date(ts)) : '';
      if (when) {
        const d = document.createElement('div');
        d.className = 'egp-date';
        d.textContent = when;
        meta.append(d);
      }
    } catch { /* no date */ }
    header.prepend(avatar, meta);
  };
  annotDiv.querySelectorAll('.popup').forEach(decorate);
  new MutationObserver((muts) => {
    for (const m of muts) {
      for (const n of m.addedNodes) {
        if (n.nodeType !== 1) continue;
        if (n.classList.contains('popup')) decorate(n);
        else n.querySelectorAll?.('.popup').forEach(decorate);
      }
    }
  }).observe(annotDiv, { childList: true, subtree: true });
}

export async function extractPdfOutline(pdf) {
  const out = [];
  try {
    const outline = await pdf.getOutline();
    if (!Array.isArray(outline) || !outline.length) return out;
    const resolvePage = async (dest) => {
      try {
        const exp = typeof dest === 'string' ? await pdf.getDestination(dest) : dest;
        if (!Array.isArray(exp) || exp[0] == null) return null;
        const ref = exp[0];
        const idx = typeof ref === 'object' ? await pdf.getPageIndex(ref) : ref;
        return Number.isInteger(idx) ? idx + 1 : null;
      } catch { return null; }
    };
    const walk = async (items, level) => {
      for (const it of items) {
        const page = it.dest ? await resolvePage(it.dest) : null;
        if (it.title && page) out.push({ title: String(it.title).trim(), page, level });
        if (Array.isArray(it.items) && it.items.length) await walk(it.items, Math.min(3, level + 1));
      }
    };
    await walk(outline, 0);
  } catch { /* outline missing or unreadable */ }
  return out;
}
