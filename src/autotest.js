// End-to-end self-test, active only with --autotest=<outputDir>.
// Exercises: edit tools model, redaction rasterization, form filling,
// the full save pipeline, and reopening the saved file.
import { PDFDocument } from 'pdf-lib';
import { buildSavedPdf, insertPagesFrom } from './save.js';
import { loadPdf, viewerDebug } from './viewer.js';
import { addSelectionRects, editTextFromSelection, commitActiveTextEdits } from './edits.js';
import { openPrintPreview, closePrintPreview, getPrintState } from './print.js';
import { assembleOcrText, cleanOcrWord, cleanOcrFlow, isConfusionVariant, ensureDictLoaded } from './ocrbox.js';

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

async function waitFor(cond, label = '', timeout = 30000) {
  const t0 = Date.now();
  while (!cond()) {
    if (Date.now() - t0 > timeout) throw new Error('waitFor timeout: ' + label);
    await sleep(100);
  }
}

function makeTestImageB64() {
  const c = document.createElement('canvas');
  c.width = 120; c.height = 80;
  const ctx = c.getContext('2d');
  const g = ctx.createLinearGradient(0, 0, 120, 80);
  g.addColorStop(0, '#3b6ff5'); g.addColorStop(1, '#9b3bf5');
  ctx.fillStyle = g; ctx.fillRect(0, 0, 120, 80);
  ctx.fillStyle = '#fff'; ctx.font = 'bold 16px sans-serif';
  ctx.fillText('IMG', 42, 46);
  return c.toDataURL('image/png').split(',')[1];
}

export async function maybeRunAutotest(ctx) {
  const dir = await window.native.getTestConfig();
  if (!dir) return;
  window.testMode = true;
  // Join with the host's separator (the dir is passed in OS-native form).
  const sep = dir.includes('\\') ? '\\' : '/';
  const base = dir.endsWith(sep) ? dir : dir + sep;
  const out = (name) => base + name;
  const results = {};
  const logs = [];
  for (const m of ['warn', 'error']) {
    const orig = console[m].bind(console);
    console[m] = (...a) => {
      logs.push(m + ': ' + a.map((x) => String(x?.stack ?? x?.message ?? x)).join(' | '));
      orig(...a);
    };
  }
  window.addEventListener('error', (e) => logs.push('window.onerror: ' + (e.error?.stack || e.message)));
  window.addEventListener('unhandledrejection', (e) => logs.push('unhandledrejection: ' + (e.reason?.stack || e.reason)));
  try {
    // A zoom preference left over from a dev session must not skew the run —
    // clear it and put the first tab (created before this code ran) into the
    // default fit mode.
    localStorage.removeItem('egpdf.zoom');
    await waitFor(() => ctx.getActive(), 'first tab');
    const tab = ctx.getActive();
    if (!tab.view.fitMode) tab.view.setZoom(tab.view.computeFitScale(), true);
    await waitFor(() => tab.view.holders[0]?._rendered, 'tab1 p1');

    // 1) programmatic edits (same model the tools produce)
    tab.edits.push(
      { id: 9001, kind: 'redact', page: 1, x: 55, y: 692, w: 330, h: 24 },
      { id: 9002, kind: 'whiteout', page: 1, x: 55, y: 652, w: 420, h: 22 },
      { id: 9003, kind: 'text', page: 1, x: 60, yTop: 672, size: 12, font: 'Georgia', text: 'Değişiklik: Şğİçöü — amended clause text.' },
      { id: 9004, kind: 'image', page: 3, x: 60, yTop: 700, w: 120, h: 80, data: makeTestImageB64(), mime: 'image/png' },
    );
    tab.view.refreshEditLayer(1);
    await sleep(300);
    await window.native.testCapture(out('t1-edit-overlay.png'));

    // 2) fill the form on page 2 through the real annotation layer inputs
    tab.view.scrollToPage(2);
    await waitFor(() => tab.view.holders[1]?._rendered, 'tab1 p2');
    await sleep(400);
    const holder2 = tab.view.holders[1];
    const inputs = holder2.querySelectorAll('.annotationLayer input[type="text"]');
    const textarea = holder2.querySelector('.annotationLayer textarea');
    const checkbox = holder2.querySelector('.annotationLayer input[type="checkbox"]');
    results.formWidgets = { texts: inputs.length, textarea: !!textarea, checkbox: !!checkbox };
    const fire = (el, val) => {
      el.focus(); el.value = val;
      el.dispatchEvent(new Event('input', { bubbles: true }));
      el.dispatchEvent(new Event('change', { bubbles: true }));
      el.blur();
    };
    if (inputs[0]) fire(inputs[0], 'Jane Doe');
    if (inputs[1]) fire(inputs[1], '2026/0713-K');
    if (textarea) fire(textarea, 'Multiline note line 1\nline 2 with Türkçe: ğüşiöç');
    if (checkbox) { checkbox.click(); }
    await sleep(300);
    results.formsDirty = tab.formsDirty;
    await window.native.testCapture(out('t2-forms-filled.png'));

    // 2b) search: "aardvark" appears twice on page 3
    await ctx.search.run('aardvark');
    results.search = {
      matches: ctx.search.matches.length,
      firstPage: ctx.search.matches[0]?.page ?? null,
    };
    await sleep(500);
    await window.native.testCapture(out('t2b-search.png'));
    ctx.search.close();

    // 2c) text-selection actions on page 3 (where search left us)
    tab.view.scrollToPage(3);
    await waitFor(() => tab.view.holders[2]?._rendered, 'tab1 p3');
    await sleep(300);
    const textLayer3 = tab.view.holders[2].querySelector('.textLayer');
    const spans = [...textLayer3.querySelectorAll('span')].filter((s) => s.textContent.trim().length > 5);
    results.selection = { spans: spans.length };
    if (spans.length) {
      results.selection.userSelect = getComputedStyle(spans[0]).userSelect;
      // select a span → highlight it
      const mkSel = (el) => {
        const range = document.createRange();
        range.selectNodeContents(el);
        const sel = window.getSelection();
        sel.removeAllRanges();
        sel.addRange(range);
      };
      mkSel(spans[0]);
      const before = tab.edits.length;
      results.selection.highlights = addSelectionRects(tab, 'highlight');
      results.selection.highlightEditAdded =
        tab.edits.length === before + results.selection.highlights &&
        tab.edits[tab.edits.length - 1].kind === 'highlight';
      // select another span → edit its text (whiteout + pre-filled text box)
      mkSel(spans[1] || spans[0]);
      const selText = window.getSelection().toString().trim();
      const started = editTextFromSelection(tab);
      await sleep(300);
      // commit the pre-filled text box
      commitActiveTextEdits();
      await sleep(200);
      const textEdit = tab.edits.find((e) => e.kind === 'text' && e.page === 3);
      const whiteEdit = tab.edits.find((e) => e.kind === 'whiteout' && e.page === 3);
      results.selection.editText = {
        started,
        whiteoutAdded: !!whiteEdit,
        textPrefilled: !!textEdit && textEdit.text === selText,
        size: textEdit?.size ?? null,
      };
      await window.native.testCapture(out('t2c-selection-actions.png'));
    }

    // diagnostics: what's in annotationStorage, and what does pdf.js's own
    // saveDocument output contain before pdf-lib touches it?
    try {
      const all = tab.pdf.annotationStorage.getAll();
      results.storageEntries = all
        ? Object.fromEntries(Object.entries(all).map(([k, v]) => [k, v?.value ?? v]))
        : null;
      const rawBytes = await tab.pdf.saveDocument();
      const { PDFDocument } = await import('pdf-lib');
      const rawLib = await PDFDocument.load(new Uint8Array(rawBytes));
      const rawForm = rawLib.getForm();
      results.pdfjsSavedValues = {
        name: rawForm.getTextField('client.name').getText() ?? null,
        notes: rawForm.getTextField('notes').getText() ?? null,
        retainer: rawForm.getCheckBox('retainer.signed').isChecked(),
      };
    } catch (e) { results.diagError = String(e); }

    // 3) save pipeline
    const bytes = await buildSavedPdf(tab);
    results.savedBytes = bytes.length;
    await window.native.writeFile(out('saved.pdf'), bytes);

    // 4) verify saved doc: redacted text gone, form values persisted
    const saved = await loadPdf(new Uint8Array(bytes));
    const p1 = await saved.getPage(1);
    const p1text = (await p1.getTextContent()).items.map((i) => i.str).join(' ');
    results.ssnRemoved = !p1text.includes('123-45-6789');
    results.page1TextLength = p1text.length;
    try {
      const { PDFDocument } = await import('pdf-lib');
      const savedLib = await PDFDocument.load(new Uint8Array(bytes));
      const savedForm = savedLib.getForm();
      results.savedFieldValues = {
        name: savedForm.getTextField('client.name').getText() ?? null,
        caseNo: savedForm.getTextField('case.number').getText() ?? null,
        retainer: savedForm.getCheckBox('retainer.signed').isChecked(),
        notes: savedForm.getTextField('notes').getText() ?? null,
      };
    } catch (e) { results.savedFieldError = String(e); }
    saved.destroy();

    // 5) open the saved file in a new tab and screenshot pages 1 and 3
    await ctx.openPaths([out('saved.pdf')]);
    const tab2 = ctx.getActive();
    await waitFor(() => tab2.view.holders[0]?._rendered, 'saved p1');
    await sleep(400);
    await window.native.testCapture(out('t3-saved-page1.png'));
    tab2.view.scrollToPage(2);
    await waitFor(() => tab2.view.holders[1]?._rendered, 'saved p2');
    await sleep(400);
    await window.native.testCapture(out('t4-saved-page2-forms.png'));
    {
      const h2 = tab2.view.holders[1];
      const ta = h2.querySelector('.annotationLayer textarea');
      results.notesTA = ta
        ? { inline: ta.style.fontSize, computed: getComputedStyle(ta).fontSize,
            sectionAttr: ta.closest('[data-annotation-id]')?.getAttribute('data-annotation-id') ?? 'none' }
        : 'no textarea found';
      const p2s = await tab2.pdf.getPage(2);
      const annots2 = await p2s.getAnnotations({ intent: 'display' });
      const notesA = annots2.find((a) => a.fieldName === 'notes');
      results.notesAnnot = notesA
        ? { id: notesA.id, fs: notesA.defaultAppearanceData?.fontSize,
            multiLine: notesA.multiLine, fieldType: notesA.fieldType }
        : 'not found';
    }
    tab2.view.scrollToPage(3);
    await waitFor(() => tab2.view.holders[2]?._rendered, 'saved p3');
    await sleep(400);
    await window.native.testCapture(out('t5-saved-page3.png'));

    // 6) split view + compare (saved.pdf in left pane vs sample.pdf right)
    ctx.toggleSplit();
    await sleep(700);
    const cmp = await ctx.runCompare();
    results.compare = cmp
      ? { hunks: cmp.hunks.length, identical: cmp.identical, tooDifferent: cmp.tooDifferent }
      : 'failed';
    await sleep(400);
    await window.native.testCapture(out('t6-split-compare.png'));
    document.getElementById('compare-close').click();
    ctx.toggleSplit();
    await sleep(300);

    // 7) structural ops on the saved doc: rotate p3, move p3 to front, delete the form page
    ctx.toggleSidebar();
    await ctx.ops.rotate(3);
    await ctx.ops.reorder(2, 0);
    await ctx.ops.del(3);
    const t2 = ctx.getActive();
    await waitFor(() => t2.view.holders[0]?._rendered, 'struct p1');
    await sleep(500);
    results.structural = {
      numPages: t2.pdf.numPages,
      page1Rotate: (await t2.pdf.getPage(1)).rotate,
      page1HasAardvark: (await t2.pdf.getPage(1).then((p) => p.getTextContent()))
        .items.map((i) => i.str).join(' ').includes('aardvark'),
      historyDepth: t2.history.length,
      organizerThumbsCount: ctx.organizer.getThumbsCount(),
      organizerPages: ctx.organizer.getThumbPages(),
    };
    await window.native.testCapture(out('t7-organizer.png'));

    // 8) highlight + comment on page 2, save, verify a real /Text annotation exists
    t2.edits.push(
      { id: 9101, kind: 'highlight', page: 2, x: 55, y: 620, w: 330, h: 60 },
      { id: 9102, kind: 'note', page: 2, x: 500, yTop: 780, text: 'Gözden geçir: bu bölüm önemli.',
        author: 'Av. Ayşe Yılmaz', date: '2026-03-04T10:20:30.000Z' },
    );
    t2.view.refreshEditLayer(2);
    const noteEl = document.querySelector('.edit-item.noteedit[data-edit-id="9102"]');
    results.noteCard = noteEl
      ? { author: noteEl.querySelector('.note-author')?.value ?? null,
          avatar: noteEl.querySelector('.note-avatar')?.textContent ?? null,
          text: noteEl.querySelector('.note-text')?.textContent ?? null }
      : 'no note card rendered';
    if (noteEl) {
      t2.view.scrollToPage(2);
      await sleep(400);
      const live = () => document.querySelector('.edit-item.noteedit[data-edit-id="9102"]');
      live()?.classList.add('selected');
      await sleep(150);
      await window.native.testCapture(out('t8-note-card.png'));
      live()?.dispatchEvent(new MouseEvent('dblclick', { bubbles: true }));
      await sleep(150);
      results.noteCard.editing = !!live()?.classList.contains('editing');
      await window.native.testCapture(out('t8-note-editing.png'));
      live()?.querySelector('.note-cancel')?.click();
      results.noteCard.cancelKeepsText = live()?.querySelector('.note-text')?.textContent === 'Gözden geçir: bu bölüm önemli.';
      live()?.classList.remove('selected');
    }
    const bytes2 = await buildSavedPdf(t2);
    await window.native.writeFile(out('saved2.pdf'), bytes2);
    const saved2 = await loadPdf(new Uint8Array(bytes2));
    const s2p2 = await saved2.getPage(2);
    const s2annots = await s2p2.getAnnotations({ intent: 'display' });
    const noteAnnot = s2annots.find((a) => a.subtype === 'Text');
    results.noteSaved = noteAnnot
      ? { contents: noteAnnot.contentsObj?.str ?? null, name: noteAnnot.name ?? null,
          title: noteAnnot.titleObj?.str ?? null, modDate: noteAnnot.modificationDate ?? null }
      : 'no Text annotation found';
    saved2.destroy();
    await ctx.openPaths([out('saved2.pdf')]);
    const tab3 = ctx.getActive();
    await waitFor(() => tab3.view.holders[0]?._rendered, 'saved2 p1');
    tab3.view.scrollToPage(2);
    await waitFor(() => tab3.view.holders[1]?._rendered, 'saved2 p2');
    await sleep(500);
    await window.native.testCapture(out('t8-highlight-note.png'));
    // the saved comment, reopened, renders through pdf.js's popup — restyled
    const textAnnot = tab3.view.holders[1].querySelector('.annotationLayer .textAnnotation');
    textAnnot?.click();
    await sleep(300);
    const popup = tab3.view.holders[1].querySelector('.annotationLayer .popup');
    results.existingPopup = popup
      ? { author: popup.querySelector('.egp-author')?.textContent ?? null,
          avatar: popup.querySelector('.egp-avatar')?.textContent ?? null,
          hasDate: !!popup.querySelector('.egp-date')?.textContent }
      : 'no popup';
    await window.native.testCapture(out('t8-existing-comment.png'));
    textAnnot?.click();

    // 9) fonts + print preview (actual dispatch to a printer isn't driven —
    // everything up to the Print click is)
    results.fonts = { count: ctx.getFonts().length, names: ctx.getFonts().map((f) => f.name).slice(0, 5) };
    const pv = await openPrintPreview(tab3, () => {});
    const overlay = document.getElementById('print-overlay');
    const container = document.getElementById('print-container');
    results.print = {
      pages: pv.pages,
      printers: pv.printers,
      overlayVisible: !overlay.classList.contains('hidden'),
      images: container.querySelectorAll('.print-page img').length,
      firstImageBytes: document.getElementById('pp-page-img').src.length,
      pageInfo: document.getElementById('pp-pageinfo').textContent,
    };
    // saved2.pdf is a mixed-orientation doc: page 1 landscape (rotated
    // earlier), page 2 portrait. Auto orientation should pick a portrait
    // sheet and rotate page 1's image to fill it.
    results.print.mixed = await getPrintState();
    await sleep(400);
    await window.native.testCapture(out('t9-print-preview.png'));
    document.getElementById('pp-next').click();
    await sleep(300);
    results.print.pageInfo2 = document.getElementById('pp-pageinfo').textContent;
    closePrintPreview();
    results.print.closed = overlay.classList.contains('hidden') && container.children.length === 0;

    // 10) OCR: build an image-only "scan" (canvas text → PNG → PDF with no
    // text layer), open it, OCR it, and verify the text became extractable
    // and searchable.
    const scanCanvas = document.createElement('canvas');
    scanCanvas.width = 1200;
    scanCanvas.height = 500;
    const sctx = scanCanvas.getContext('2d');
    sctx.fillStyle = '#fff';
    sctx.fillRect(0, 0, 1200, 500);
    sctx.fillStyle = '#111';
    sctx.font = 'bold 64px Arial, sans-serif';
    sctx.fillText('TARAMA TEST 2026', 80, 170);
    sctx.font = '52px Arial, sans-serif';
    sctx.fillText('scanned document text', 80, 330);
    const scanBlob = await new Promise((r) => scanCanvas.toBlob(r, 'image/png'));
    const scanPng = new Uint8Array(await scanBlob.arrayBuffer());
    const scanDoc = await PDFDocument.create();
    const scanImg = await scanDoc.embedPng(scanPng);
    const sp = scanDoc.addPage([600, 250]);
    sp.drawImage(scanImg, { x: 0, y: 0, width: 600, height: 250 });
    await window.native.writeFile(out('scan.pdf'), await scanDoc.save());
    await ctx.openPaths([out('scan.pdf')]);
    const tabS = ctx.getActive();
    await waitFor(() => tabS.view.holders[0]?._rendered, 'scan p1');
    const preItems = (await tabS.pdf.getPage(1).then((p) => p.getTextContent()))
      .items.filter((i) => i.str.trim()).length;
    await ctx.ops.ocr();
    await waitFor(() => tabS.view.holders[0]?._rendered, 'scan ocr p1');
    await sleep(400);
    const ocrText = (await tabS.pdf.getPage(1).then((p) => p.getTextContent()))
      .items.map((i) => i.str).join(' ');
    await ctx.search.run('tarama');
    await sleep(500);
    results.ocr = {
      preTextItems: preItems,
      turkishFound: /TARAMA/i.test(ocrText),
      yearFound: ocrText.includes('2026'),
      englishFound: /scanned/i.test(ocrText),
      words: ocrText.split(/\s+/).filter(Boolean).length,
      searchMatches: ctx.search.matches.length,
    };
    // Selection geometry: with Tz width-matching, no word's text-metric width
    // may spill into the next word on its line by more than a sliver.
    {
      const tc = await tabS.pdf.getPage(1).then((p) => p.getTextContent());
      const byLine = {};
      for (const it of tc.items) {
        if (!it.str.trim()) continue;
        const key = Math.round(it.transform[5] / 5);
        (byLine[key] ||= []).push(it);
      }
      let maxOverlap = 0;
      for (const arr of Object.values(byLine)) {
        arr.sort((a, b) => a.transform[4] - b.transform[4]);
        for (let i = 1; i < arr.length; i++) {
          const prev = arr[i - 1];
          const spill = prev.transform[4] + prev.width - arr[i].transform[4];
          if (prev.width > 0) maxOverlap = Math.max(maxOverlap, spill / prev.width);
        }
      }
      results.ocr.maxOverlap = maxOverlap;
      // line-based text layer: whole lines must come out as single items,
      // otherwise copied text gets a break between every word
      results.ocr.lineItems = tc.items.filter((i) => i.str.trim().split(/\s+/).length >= 2).length;
    }
    await window.native.testCapture(out('t10-ocr.png'));

    // 10b) area OCR: extract the text of a drawn box (whole scan page here)
    // without touching the document, and verify the popup opens/closes.
    ctx.search.close();
    const boxText = await ctx.ops.ocrBox(1, { x: 0, y: 0, w: 600, h: 250 });
    const ocrPopup = document.getElementById('ocr-popup');
    results.ocrBox = {
      text: boxText,
      turkish: /TARAMA TEST/.test(boxText || ''),
      english: /scanned document text/.test(boxText || ''),
      popupVisible: !ocrPopup.classList.contains('hidden'),
      editsUntouched: tabS.edits.length === 0,
    };
    await sleep(400);
    await window.native.testCapture(out('t11-ocr-box.png'));
    document.getElementById('ocr-popup-close').click();
    results.ocrBox.popupClosed = ocrPopup.classList.contains('hidden');

    // 10c) cleanup heuristics (pure functions; the word-level ones consult
    // the bundled dictionaries, so load them first)
    await ensureDictLoaded();
    results.ocrClean = {
      merged: cleanOcrWord('kelimeBaşka'),
      punct: cleanOcrWord('Ancak,davacı'),
      abbrev: cleanOcrWord('T.C.'),
      caseNo: cleanOcrWord('2026/713-K'),
      ligature: cleanOcrWord('ﬁnans'),
      hyphen: cleanOcrFlow('kelime-\nler devamı'),
      // wrapped prose flows again: same-paragraph lines join with a space
      // (hyphenated words merge), paragraphs stay separate
      unwrap: assembleOcrText([
        { text: 'Bu', confidence: 90, para: 1, line: 1 },
        { text: 'kelime-', confidence: 90, para: 1, line: 1 },
        { text: 'ler', confidence: 90, para: 1, line: 2 },
        { text: 'uzun', confidence: 90, para: 1, line: 2 },
        { text: 'Yeni', confidence: 90, para: 2, line: 3 },
        { text: 'paragraf', confidence: 90, para: 2, line: 3 },
      ]),
    };

    // 10d) dictionary-backed glyph-confusion repair. The bundled tr+en lists
    // make this deterministic on every platform; `available` still reports
    // whether the OS-spellchecker fallback exists (informational only).
    results.ocrSpell = {
      available: Array.isArray(window.native.spellSuggest('reguested')),
      fixed: cleanOcrWord('reguested'),
      validKept: cleanOcrWord('document'),
      turkish: cleanOcrWord('davaci'),        // dotless ı lost by the engine → restored
      turkishSolid: cleanOcrWord('mahkeme'),  // valid Turkish stays untouched
      german: cleanOcrWord('Gerlcht'),        // l↔i against the German dictionary
      arabic: cleanOcrWord('مستسفى'),         // س↔ش dot confusion
      confusion: isConfusionVariant('reguested', 'requested'),
      notConfusion: isConfusionVariant('reguested', 'regulated'),
    };

    // 11) zoom: typed percentage applies, and the preference carries into
    // views opened afterwards (what a relaunch would read back).
    const zi = document.getElementById('zoom-input');
    zi.focus();
    zi.value = '150';
    zi.dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter', bubbles: true }));
    await sleep(400);
    results.zoom = {
      typedScale: ctx.getActive().view.scale,
      label: zi.value,
      pref: JSON.parse(localStorage.getItem('egpdf.zoom') || 'null'),
    };
    await ctx.openPaths([out('saved.pdf')]);
    const zTab = ctx.getActive();
    results.zoom.newTabScale = zTab.view.scale;
    results.zoom.newTabFit = zTab.view.fitMode;
    zTab.view.setZoom(zTab.view.computeFitScale(), true); // restore the default

    // 12) combine: the Combine overlay's underlying op copies pages across
    // documents (source untouched), and the overlay renders one column per
    // open document.
    {
      const src = await PDFDocument.create();
      src.addPage([200, 200]); src.addPage([200, 200]);
      const srcBytes = await src.save();
      const tgt = await PDFDocument.create();
      tgt.addPage([300, 300]);
      const tgtBytes = await tgt.save();
      const combined = await insertPagesFrom(tgtBytes, srcBytes, [0, 1], 1);
      const cdoc = await PDFDocument.load(combined.bytes);
      ctx.combine.open();
      await sleep(250);
      // preview: clicking a document's header renders its pages on the right
      ctx.combine.preview(0);
      await sleep(500);
      results.combine = {
        pages: cdoc.getPageCount(),      // 1 target + 2 copied = 3
        mapBefore: combined.map(1),      // a page before the insertion point keeps its number
        columns: ctx.combine.columns(),  // one column per open document (several are open here)
        previewCanvases: ctx.combine.previewRendered(), // ≥1 preview page drawn
      };
      await window.native.testCapture(out('t12-combine.png'));
      ctx.combine.close();
      results.combine.closed = ctx.combine.columns() === 0;

      // real drop path: copy 1 page from another open document into the active
      // one, through the same code a drag-drop runs (buildSavedPdf → structural
      // op → reload). The target grows by one; the source is untouched; Ctrl+Z
      // reverts it.
      const ins = await ctx.combine.testInsert([1], 0);
      await sleep(400);
      ctx.toggleSidebar(true);
      await sleep(350);
      const thumbBoxes = [...document.querySelectorAll('#sidebar .thumb-canvas-box')];
      const hasUndefinedText = thumbBoxes.some((b) => b.textContent?.includes('undefined'));
      const allRendered = thumbBoxes.length === ctx.getActive().pdf.numPages && thumbBoxes.every((b) => b.querySelector('canvas'));
      results.combine.insertSidebar = {
        hasUndefinedText,
        allRendered,
        count: thumbBoxes.length,
      };
      results.combine.insert = ins && {
        grew: ins.after === ins.before + 1,
        sourceUntouched: ins.sourceAfter === ins.sourcePages,
      };
      const afterInsert = ctx.getActive().pdf.numPages;
      // dispatch on document.body (has .closest, unlike window) so the global
      // Ctrl+Z handler runs exactly as it would from a real keypress
      document.body.dispatchEvent(new KeyboardEvent('keydown', { key: 'z', ctrlKey: true, bubbles: true }));
      await sleep(500);
      results.combine.undoRestored = ctx.getActive().pdf.numPages === afterInsert - 1;
    }

    // 13) Split PDF / extract pages
    const preSplitActive = ctx.getActive();
    ctx.split.open();
    await sleep(250);
    const splitOpened = ctx.split.isOpen();
    ctx.split.selectAll();
    const allSelected = ctx.split.getSelectedCount() === preSplitActive.pdf.numPages;
    ctx.split.selectRange('1, 2');
    const rangeSelected = ctx.split.getSelectedCount() === 2;
    await window.native.testCapture(out('t13-split.png'));
    await ctx.split.extractToTab();
    await sleep(600);
    const extractedTab = ctx.getActive();
    await waitFor(() => extractedTab?.view?.holders[0]?._rendered, 'split extracted p1');
    results.split = {
      opened: splitOpened,
      allSelected,
      rangeSelected,
      extractedPages: extractedTab?.pdf?.numPages,
      extractedTitle: extractedTab?.title,
    };

    // 14) UYAP .udf: laid out into a PDF with real (searchable) Turkish text;
    // the tab has no file path, so Save can never overwrite the .udf
    await ctx.openPaths([out('sample.udf')]);
    await sleep(400);
    const udfTab = ctx.getActive();
    await waitFor(() => udfTab?.view?.holders[0]?._rendered, 'udf p1');
    const udfText = (await (await udfTab.pdf.getPage(1)).getTextContent()).items.map((i) => i.str).join(' ');
    results.udf = {
      title: udfTab.title,
      filePath: udfTab.filePath,
      pages: udfTab.pdf.numPages,
      turkish: udfText.includes('Şişli') && udfText.includes('ığüşöç') && udfText.includes('İĞÜŞÖÇ'),
      numbered: /1\.\s*Birinci/.test(udfText) && /2\.\s*İkinci/.test(udfText),
      table: udfText.includes('Hücre') && udfText.includes('Değer'),
    };
    await window.native.testCapture(out('t14-udf.png'));

    // 14b) Password-protected PDF: dialog rejects a wrong password, opens with
    // the right one, the tab works on decrypted bytes, and the bytes written
    // to disk are encrypted again (or plain once the password is removed).
    {
      const $ = (id) => document.getElementById(id);
      const modalOpen = () => !$('pw-modal').classList.contains('hidden');
      const opening = ctx.openPaths([out('sample-locked.pdf')]);
      await waitFor(modalOpen, 'password dialog');
      $('pw-input').value = 'wrong';
      $('pw-card').requestSubmit();
      await waitFor(() => $('pw-error').textContent.length > 0, 'wrong password error');
      const wrongRejected = modalOpen();
      await window.native.testCapture(out('t14b-password.png'));
      $('pw-input').value = 'gizli-2026';
      $('pw-card').requestSubmit();
      await opening;
      const lockedTab = ctx.getActive();
      await waitFor(() => lockedTab?.view?.holders[0]?._rendered, 'locked p1');
      const p1 = (await (await lockedTab.pdf.getPage(1)).getTextContent()).items.map((i) => i.str).join(' ');
      const fields = Object.keys(await lockedTab.pdf.getFieldObjects() || {});
      const meta = await lockedTab.pdf.getMetadata();
      const enc = await ctx.diskBytes(lockedTab);
      await window.native.writeFile(out('locked-saved.pdf'), enc);
      const { looksEncrypted, decryptPdf } = await import('./crypt.js');
      let wrongOnSaved = false;
      try { await decryptPdf(enc, 'nope'); } catch (e) { wrongOnSaved = e.name === 'WrongPasswordError'; }
      const reopened = await decryptPdf(enc, 'gizli-2026');
      // Remove the password through the dialog
      const cmd = ctx.passwordCommand();
      await waitFor(modalOpen, 'password command dialog');
      const removeOffered = !$('pw-remove').classList.contains('hidden');
      $('pw-remove').click();
      await cmd;
      const plain = await ctx.diskBytes(lockedTab);
      await window.native.writeFile(out('unlocked-saved.pdf'), plain);
      results.locked = {
        dialogShown: true,
        wrongRejected,
        modalClosed: !modalOpen(),
        pages: lockedTab.pdf.numPages,
        text: p1.includes('CONFIDENTIAL SETTLEMENT AGREEMENT'),
        fields: fields.length,
        title: meta?.info?.Title || '',
        hadPassword: true,
        savedEncrypted: looksEncrypted(enc),
        savedWrongRejected: wrongOnSaved,
        savedReopens: !!reopened && !looksEncrypted(reopened),
        removeOffered,
        removedDirty: lockedTab.password === null && ctx.isDirty(lockedTab),
        unlockedPlain: !looksEncrypted(plain),
      };
    }

    // 15) Book Read View: two pages side-by-side, spread stepping, cover page, clean restore
    await ctx.openPaths([out('sample.pdf')]);
    await sleep(300);
    const bookTab = ctx.getActive();
    await waitFor(() => bookTab?.view?.holders[0]?._rendered, 'book pre p1');
    ctx.setViewMode('book');
    await waitFor(() => bookTab.view.holders[0]?._rendered && bookTab.view.holders[1]?._rendered, 'book spread 0');
    await sleep(250);
    const r1 = bookTab.view.holders[0].getBoundingClientRect();
    const r2 = bookTab.view.holders[1].getBoundingClientRect();
    const sideBySide = r1.width > 0 && r2.width > 0 && r1.right <= r2.left + 1;
    await window.native.testCapture(out('t15-book-view.png'));

    bookTab.view.stepPage(1);
    await waitFor(() => bookTab.view.holders[2]?._rendered, 'book spread 1 p3');
    const stepPageNum = bookTab.view.currentPageNum;
    const stepSpreadIdx = bookTab.view.currentSpreadIndex;

    // Click-to-turn: left side returns to [1, 2], right side advances back to [3, null]
    const scrollEl = bookTab.view.el;
    const sr = scrollEl.getBoundingClientRect();
    const clickZone = (x, y) => {
      const target = document.elementFromPoint(x, y) || scrollEl;
      target.dispatchEvent(new PointerEvent('pointerdown', { bubbles: true, button: 0, clientX: x, clientY: y }));
      target.dispatchEvent(new MouseEvent('click', { bubbles: true, button: 0, clientX: x, clientY: y }));
    };
    clickZone(sr.left + 8, sr.top + 40);
    await waitFor(() => bookTab.view.currentSpreadIndex === 0, 'book click left to spread 0');
    const clickBackPage = bookTab.view.currentPageNum;
    clickZone(sr.right - 8, sr.top + 40);
    await waitFor(() => bookTab.view.currentSpreadIndex === 1, 'book click right to spread 1');
    const clickNextPage = bookTab.view.currentPageNum;

    ctx.setCoverPage(true);
    const coverSpread0 = bookTab.view.spreads[0];
    bookTab.view.scrollToPage(2);
    await waitFor(() => bookTab.view.holders[1]?._rendered && bookTab.view.holders[2]?._rendered, 'book cover spread 1');
    const rCover2 = bookTab.view.holders[1].getBoundingClientRect();
    const rCover3 = bookTab.view.holders[2].getBoundingClientRect();
    const coverSideBySide = rCover2.width > 0 && rCover3.width > 0 && rCover2.right <= rCover3.left + 1;

    ctx.setViewMode('scroll');
    await waitFor(() => bookTab.view.holders[1]?._rendered, 'book back to scroll p2');
    results.book = {
      sideBySide,
      stepPageNum,
      stepSpreadIdx,
      clickBackPage,
      clickNextPage,
      coverFirstNull: coverSpread0?.[0] === null && coverSpread0?.[1] === 1,
      coverSideBySide,
      restoredMode: bookTab.view.viewMode,
      restoredPage: bookTab.view.currentPageNum,
    };

    // 16) EPUB reader + dog-ear bookmark + colored highlight/note + selection popup non-overlap + journal drawer
    localStorage.removeItem('egpdf.journal.v1');
    await ctx.openPaths([out('sample.epub')]);
    await sleep(350);
    const epubTab = ctx.getActive();
    await waitFor(() => epubTab?.view?.holders[0]?._rendered, 'epub p1');
    ctx.setViewMode('book');
    await waitFor(() => epubTab.view.holders[0]?._rendered && epubTab.view.holders[1]?._rendered, 'epub spread 0');
    await sleep(250);

    const epubText2 = (await (await epubTab.pdf.getPage(2)).getTextContent()).items.map((i) => i.str).join(' ');
    const dogEarBtn = epubTab.view.el.querySelector('.book-dogear');
    dogEarBtn?.click();
    await sleep(120);
    const dogEarBookmarked = !!dogEarBtn?.classList.contains('bookmarked');

    // Select a span on page 2 -> verify selection popup never overlaps the selected text
    const epubTl2 = epubTab.view.holders[1].querySelector('.textLayer');
    const epubSpans = [...(epubTl2?.querySelectorAll('span') || [])].filter((s) => s.textContent.trim().length > 6);
    let popupNonOverlapping = false;
    let hlAdded = false;
    if (epubSpans.length) {
      const targetSpan = epubSpans[0];
      const range = document.createRange();
      range.selectNodeContents(targetSpan);
      const sel = window.getSelection();
      sel.removeAllRanges();
      sel.addRange(range);
      ctx.updateSelectionPopup();
      await sleep(80);
      const popRect = document.getElementById('selection-popup').getBoundingClientRect();
      const spanRect = targetSpan.getBoundingClientRect();
      popupNonOverlapping = popRect.width > 0 && (popRect.bottom <= spanRect.top + 1 || popRect.top >= spanRect.bottom - 1);
      const hlRes = ctx.highlightSelectionWithColor(epubTab, 'green', 'Key Turkish phrase');
      hlAdded = !!hlRes?.count;
    }

    await sleep(200);
    await window.native.testCapture(out('t16-epub-book.png'));

    ctx.toggleDrawer(true, 'notes');
    await sleep(150);
    const drawerVisibleAfterOpen = !document.getElementById('reader-drawer').classList.contains('hidden');
    const drawerCards = document.querySelectorAll('#reader-drawer .drawer-item').length;
    const md = ctx.exportMarkdown();
    ctx.toggleDrawer(false);

    const rec = ctx.getJournalRecord(epubTab);
    results.epub = {
      isEpub: !!epubTab.isEpub,
      filePathNull: epubTab.filePath === null,
      pages: epubTab.pdf.numPages,
      chapters: epubTab.chapters?.length || 0,
      hasCoverImage: !!epubTab.coverImage?.base64,
      turkishText: epubText2.includes('Şişli') && epubText2.includes('ığüşöç'),
      dogEarBookmarked,
      bookmarkCount: rec?.bookmarks?.length || 0,
      popupNonOverlapping,
      hlAdded,
      drawerVisibleAfterOpen,
      drawerCards,
      mdHasNote: md.includes('Key Turkish phrase') && md.includes('Bookmarks'),
    };

    // 17) Hyperlink support: internal GoTo, Named, GoToR (with target page),
    // percent-encoded & raw UTF-8 Turkish relative URIs, /Launch (.udf),
    // /Win-only /Launch (tab reuse), missing, blocked, external https, and
    // external non-PDF resolution.
    await ctx.openPaths([out('links.pdf')]);
    await sleep(300);
    const linksTab = ctx.getActive();
    await waitFor(() => linksTab?.view?.holders[0]?._rendered, 'links p1');
    await sleep(250);
    const linkAnchors = [...linksTab.view.holders[0].querySelectorAll('.annotationLayer .linkAnnotation > a')];
    const statusText = () => document.getElementById('status-left')?.textContent || '';
    const findAnchor = (pred) => linkAnchors.find(pred);

    // Annot order matches creation order in test/make-sample.mjs (0..9)
    // 1) Internal GoTo -> page 2
    const goToAnchor = linkAnchors[0];
    goToAnchor?.click();
    await waitFor(() => linksTab.view.currentPageNum === 2, 'link internal GoTo p2');
    const internalGoToPage = linksTab.view.currentPageNum;
    linksTab.view.scrollToPage(1);
    await waitFor(() => linksTab.view.currentPageNum === 1, 'link back to p1');

    // 2) Named NextPage -> page 2
    const namedAnchor = linkAnchors[1];
    namedAnchor?.click();
    await waitFor(() => linksTab.view.currentPageNum === 2, 'link named NextPage p2');
    const namedNextPage = linksTab.view.currentPageNum;
    linksTab.view.scrollToPage(1);
    await waitFor(() => linksTab.view.currentPageNum === 1, 'link back to p1 after named');

    // 3) GoToR -> docs/linked.pdf page 2
    const goToRAnchor = findAnchor((a) => (a.dataset.egpdfHref || '').includes('docs/linked.pdf'));
    goToRAnchor?.click();
    await waitFor(() => ctx.getActive()?.title === 'linked.pdf', 'link GoToR linked.pdf');
    const linkedTab = ctx.getActive();
    await waitFor(() => linkedTab.view.holders[1]?._rendered || linkedTab.view.currentPageNum === 2, 'linked p2');
    const goToRPage = linkedTab.view.currentPageNum;
    const goToRCount = ctx.getTabs().filter((t) => t.title === 'linked.pdf').length;

    // 7) /Win-only /Launch -> docs\linked.pdf (should reuse existing tab)
    ctx.activateTab(linksTab);
    await sleep(150);
    const winAnchor = findAnchor((a) => (a.dataset.egpdfHref || '').includes('docs\\linked.pdf'));
    winAnchor?.click();
    await waitFor(() => ctx.getActive() === linkedTab, 'link Win-only reuse linked.pdf');
    const winLaunchReused = ctx.getActive() === linkedTab
      && ctx.getTabs().filter((t) => t.title === 'linked.pdf').length === goToRCount;

    // 4) Percent-encoded Turkish URI -> docs/ek%20belge%20%C5%9F.pdf
    ctx.activateTab(linksTab);
    await sleep(150);
    const encTrAnchor = findAnchor((a) => (a.dataset.egpdfHref || '').includes('ek%20belge'));
    encTrAnchor?.click();
    await waitFor(() => ctx.getActive()?.title === 'ek belge ş.pdf', 'link encoded Turkish PDF');
    const trTab = ctx.getActive();
    await waitFor(() => trTab.view.holders[0]?._rendered, 'tr pdf p1');
    const trText = (await (await trTab.pdf.getPage(1)).getTextContent()).items.map((i) => i.str).join(' ');
    const encodedTurkishOk = trText.includes('Turkish Linked Document OK');

    // 5) Raw UTF-8 Turkish URI -> reuses ek belge ş.pdf tab
    ctx.activateTab(linksTab);
    await sleep(150);
    const rawTrAnchor = findAnchor((a) => (a.dataset.egpdfHref || '').includes('ek belge') && !(a.dataset.egpdfHref || '').includes('%20'));
    rawTrAnchor?.click();
    await waitFor(() => ctx.getActive() === trTab, 'link raw UTF-8 Turkish reuse');
    const rawTurkishReused = ctx.getActive() === trTab
      && ctx.getTabs().filter((t) => t.title === 'ek belge ş.pdf').length === 1;

    // 6) /Launch -> sample.udf (reuses the already-open sample.udf tab from step 13)
    ctx.activateTab(linksTab);
    await sleep(150);
    const udfAnchor = findAnchor((a) => (a.dataset.egpdfHref || '').includes('sample.udf'));
    const beforeUdfCount = ctx.getTabs().filter((t) => t.sourcePath?.endsWith('sample.udf')).length;
    udfAnchor?.click();
    await waitFor(() => ctx.getActive()?.sourcePath?.endsWith('sample.udf'), 'link Launch sample.udf');
    const udfLinkedTab = ctx.getActive();
    const afterUdfCount = ctx.getTabs().filter((t) => t.sourcePath?.endsWith('sample.udf')).length;
    const udfLinkedOk = !!udfLinkedTab?.sourcePath?.endsWith('sample.udf')
      && udfLinkedTab?.title === 'sample.pdf'
      && (beforeUdfCount === 0 ? afterUdfCount === 1 : afterUdfCount === beforeUdfCount);

    // 8) Missing target shows clear error without crashing
    ctx.activateTab(linksTab);
    await sleep(150);
    const missingAnchor = findAnchor((a) => (a.dataset.egpdfHref || '').includes('does-not-exist.pdf'));
    missingAnchor?.click();
    await waitFor(() => statusText().toLowerCase().includes('not found'), 'link missing error');
    const missingStatus = statusText();

    // 9) Blocked executable target shows blocked error without executing
    const blockedAnchor = findAnchor((a) => (a.dataset.egpdfHref || '').includes('blocked.bat'));
    blockedAnchor?.click();
    await waitFor(() => statusText().toLowerCase().includes('blocked'), 'link blocked error');
    const blockedStatus = statusText();

    // 10) External https anchor keeps real href + target=_blank (do not click on CI)
    const extAnchor = findAnchor((a) => (a.dataset.egpdfHref || '').startsWith('https://example.com'));
    const externalOk = !!extAnchor
      && extAnchor.href.startsWith('https://example.com')
      && extAnchor.target === '_blank'
      && extAnchor.rel.includes('noopener');

    // External non-PDF local file resolution (do not spawn Notepad on CI)
    const readmeRes = await window.native.resolveLink(linksTab.filePath, 'docs/readme.txt');

    results.links = {
      renderedCount: linkAnchors.length,
      internalGoToPage,
      namedNextPage,
      goToRPage,
      winLaunchReused,
      encodedTurkishOk,
      rawTurkishReused,
      udfLinkedOk,
      missingOk: missingStatus.toLowerCase().includes('not found'),
      blockedOk: blockedStatus.toLowerCase().includes('blocked'),
      externalOk,
      readmeResolvedKind: readmeRes?.ok ? readmeRes.kind : null,
    };

    results.ok = true;
  } catch (e) {
    results.ok = false;
    results.error = String(e && e.stack || e);
    try {
      const t = ctx.getActive();
      const h0 = t?.view.holders[0];
      results.debug = t ? {
        holders: t.view.holders.length,
        h0: h0 ? {
          rendered: !!h0._rendered, rendering: !!h0._rendering,
          w: h0.style.width, children: h0.childNodes.length,
          inDoc: document.contains(h0),
        } : null,
        elW: t.view.el.clientWidth, elH: t.view.el.clientHeight,
        elClass: t.view.el.className, scale: t.view.scale,
      } : 'no active tab';
    } catch (e2) { results.debug = String(e2); }
  }
  results.logs = logs.slice(0, 30);
  if (!results.ok) results.trace = viewerDebug.slice(0, 120);
  const enc = new TextEncoder().encode(JSON.stringify(results, null, 2));
  await window.native.writeFile(out('test-results.json'), enc);
  await window.native.testQuit();
}
