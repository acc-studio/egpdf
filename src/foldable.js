// Unified foldable posture & hinge geometry controller.
// On Android it consumes real-time Jetpack WindowManager state from EgPdfPlugin
// (`getFoldState` / `foldState`); on web/desktop it falls back cleanly to
// `window.viewport.segments` and viewport dimensions.

function viewportFallback(width, height) {
  const segs = window.viewport?.segments;
  let hasFoldFeature = false;
  let foldOrientation = 'none';
  let hingeRect = null;
  let isSeparating = false;

  if (Array.isArray(segs) && segs.length === 2) {
    const [a, b] = segs;
    hasFoldFeature = true;
    isSeparating = true;
    if (Math.abs(a.left - b.left) > Math.abs(a.top - b.top)) {
      foldOrientation = 'vertical';
      const first = a.left < b.left ? a : b;
      const second = first === a ? b : a;
      const left = first.left + first.width;
      const w = Math.max(0, second.left - left);
      hingeRect = {
        left,
        top: 0,
        width: w,
        height,
        leftRatio: width > 0 ? left / width : 0.5,
        topRatio: 0,
        widthRatio: width > 0 ? w / width : 0,
        heightRatio: 1,
      };
    } else {
      foldOrientation = 'horizontal';
      const first = a.top < b.top ? a : b;
      const second = first === a ? b : a;
      const top = first.top + first.height;
      const h = Math.max(0, second.top - top);
      hingeRect = {
        left: 0,
        top,
        width,
        height: h,
        leftRatio: 0,
        topRatio: height > 0 ? top / height : 0.5,
        widthRatio: 1,
        heightRatio: height > 0 ? h / height : 0,
      };
    }
  }

  const isUnfolded = width >= 580 || (hasFoldFeature && (foldOrientation === 'vertical' || width >= 520));
  const posture = isUnfolded ? 'unfolded' : 'folded';
  return {
    posture,
    isUnfolded,
    hasFoldFeature,
    foldOrientation,
    foldState: hasFoldFeature ? 'flat' : 'none',
    isSeparating,
    hingeRect,
    width,
    height,
    coverDisplaySupported: false,
    coverDisplayAvailable: false,
    coverDisplayActive: false,
  };
}

export function initFoldable({ nativePlugin = null, onChange = null } = {}) {
  const listeners = new Set();
  if (typeof onChange === 'function') listeners.add(onChange);

  let nativeData = null;
  let state = viewportFallback(window.innerWidth, window.innerHeight);

  function computeState() {
    const width = window.innerWidth;
    const height = window.innerHeight;
    const base = viewportFallback(width, height);
    if (!nativeData) return base;

    const hasFoldFeature = !!nativeData.hasFoldFeature || base.hasFoldFeature;
    const foldOrientation = nativeData.hasFoldFeature ? (nativeData.foldOrientation || 'none') : base.foldOrientation;
    const foldState = nativeData.hasFoldFeature ? (nativeData.foldState || 'none') : base.foldState;
    const isSeparating = nativeData.hasFoldFeature ? !!nativeData.isSeparating : base.isSeparating;
    const hingeRect = nativeData.hingeRect || base.hingeRect || null;
    const isUnfolded = width >= 580 || !!nativeData.isUnfolded || (hasFoldFeature && (foldOrientation === 'vertical' || width >= 520));

    let posture = 'folded';
    if (foldState === 'half_opened' && foldOrientation === 'vertical') posture = 'book';
    else if (foldState === 'half_opened' && foldOrientation === 'horizontal') posture = 'tabletop';
    else if (isUnfolded) posture = 'unfolded';

    return {
      posture,
      isUnfolded,
      hasFoldFeature,
      foldOrientation,
      foldState,
      isSeparating,
      hingeRect,
      width,
      height,
      coverDisplaySupported: !!nativeData.coverDisplaySupported,
      coverDisplayAvailable: !!nativeData.coverDisplayAvailable,
      coverDisplayActive: !!nativeData.coverDisplayActive,
    };
  }

  function applyDom(s) {
    const root = document.documentElement;
    root.classList.toggle('is-unfolded', s.isUnfolded);
    root.classList.toggle('is-folded', !s.isUnfolded);
    root.classList.toggle('fold-book', s.posture === 'book');
    root.classList.toggle('fold-tabletop', s.posture === 'tabletop');
    root.classList.toggle('fold-has-hinge', s.hasFoldFeature);

    const style = root.style;
    const hr = s.hingeRect;
    const mobile = root.classList.contains('mobile');
    if (s.foldOrientation === 'vertical' && hr && typeof hr.leftRatio === 'number') {
      const leftPx = Math.round(hr.leftRatio * s.width);
      const rawW = Math.round((hr.widthRatio || 0) * s.width);
      const minW = s.posture === 'book' ? 6 : (s.isSeparating ? 12 : 2);
      const hingeW = Math.max(rawW, minW);
      style.setProperty('--fold-hinge-x', `${leftPx}px`);
      style.setProperty('--fold-hinge-w', `${hingeW}px`);
      style.setProperty('--fold-left-w', `${Math.max(120, leftPx)}px`);
      style.setProperty('--fold-right-w', `${Math.max(120, s.width - leftPx - hingeW)}px`);
    } else {
      style.setProperty('--fold-hinge-x', '50%');
      style.setProperty('--fold-hinge-w', s.posture === 'book' ? '6px' : (mobile ? '2px' : '4px'));
      style.removeProperty('--fold-left-w');
      style.removeProperty('--fold-right-w');
    }

    if (s.posture === 'tabletop' && hr && typeof hr.topRatio === 'number') {
      const topPx = Math.round(hr.topRatio * s.height);
      const rawH = Math.round((hr.heightRatio || 0) * s.height);
      const hingeH = Math.max(rawH, 16);
      style.setProperty('--fold-hinge-y', `${topPx}px`);
      style.setProperty('--fold-hinge-h', `${hingeH}px`);
    } else {
      style.removeProperty('--fold-hinge-y');
      style.removeProperty('--fold-hinge-h');
    }
  }

  function sameHinge(a, b) {
    if (!a && !b) return true;
    if (!a || !b) return false;
    return Math.abs((a.leftRatio || 0) - (b.leftRatio || 0)) < 0.005
      && Math.abs((a.topRatio || 0) - (b.topRatio || 0)) < 0.005
      && Math.abs((a.widthRatio || 0) - (b.widthRatio || 0)) < 0.005
      && Math.abs((a.heightRatio || 0) - (b.heightRatio || 0)) < 0.005;
  }

  function update(force = false) {
    const prev = state;
    const next = computeState();
    const changed = force
      || prev.posture !== next.posture
      || prev.isUnfolded !== next.isUnfolded
      || prev.foldOrientation !== next.foldOrientation
      || prev.foldState !== next.foldState
      || prev.isSeparating !== next.isSeparating
      || prev.width !== next.width
      || prev.height !== next.height
      || prev.coverDisplayAvailable !== next.coverDisplayAvailable
      || prev.coverDisplayActive !== next.coverDisplayActive
      || !sameHinge(prev.hingeRect, next.hingeRect);

    state = next;
    applyDom(state);
    if (changed) {
      for (const cb of listeners) cb(state, prev);
    }
  }

  applyDom(state);

  let rafId = 0;
  window.addEventListener('resize', () => {
    if (rafId) cancelAnimationFrame(rafId);
    rafId = requestAnimationFrame(() => {
      rafId = 0;
      update(false);
    });
  });

  if (nativePlugin) {
    try {
      nativePlugin.addListener?.('foldState', (data) => {
        nativeData = data || null;
        update(false);
      });
      nativePlugin.getFoldState?.().then((data) => {
        if (data) {
          nativeData = data;
          update(false);
        }
      }).catch(() => {});
    } catch { /* fallback stays active */ }
  }

  return {
    getState: () => state,
    isUnfolded: () => state.isUnfolded,
    subscribe(cb) {
      listeners.add(cb);
      return () => listeners.delete(cb);
    },
  };
}
