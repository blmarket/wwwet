export interface VisualViewportMetrics {
  height: number;
  width: number;
  offsetTop: number;
  offsetLeft: number;
  scale: number;
}

export interface ViewportLayout {
  heightPx: number | null;
  offsetTopPx: number;
  keyboardOpen: boolean;
  isZoomed: boolean;
}

const KEYBOARD_INSET_THRESHOLD_PX = 20;
const ZOOM_SCALE_EPSILON = 0.01;

export function computeViewportLayout(
  innerHeight: number,
  vv: VisualViewportMetrics | null | undefined
): ViewportLayout {
  if (!vv || !Number.isFinite(vv.height) || vv.height <= 0) {
    return {
      heightPx: null,
      offsetTopPx: 0,
      keyboardOpen: false,
      isZoomed: false,
    };
  }

  if (Number.isFinite(vv.scale) && vv.scale > 1 + ZOOM_SCALE_EPSILON) {
    return {
      heightPx: null,
      offsetTopPx: 0,
      keyboardOpen: false,
      isZoomed: true,
    };
  }

  const heightPx = Math.max(0, Math.round(vv.height));
  const offsetTopPx = Number.isFinite(vv.offsetTop) ? Math.max(0, Math.round(vv.offsetTop)) : 0;
  const keyboardInset = Number.isFinite(innerHeight) ? Math.max(0, innerHeight - vv.height) : 0;
  const keyboardOpen = keyboardInset > KEYBOARD_INSET_THRESHOLD_PX;

  return {
    heightPx,
    offsetTopPx,
    keyboardOpen,
    isZoomed: false,
  };
}

export function bindVisualViewport(onLayoutChange: () => void): () => void {
  const root = document.documentElement;
  let rafId: number | null = null;

  const applyLayout = (): void => {
    const layout = computeViewportLayout(window.innerHeight, window.visualViewport);
    if (!layout.isZoomed) {
      if (window.scrollY !== 0 || window.scrollX !== 0) {
        window.scrollTo(0, 0);
      }
      root.style.setProperty(
        '--viewport-height',
        layout.heightPx !== null ? `${layout.heightPx}px` : '100%'
      );
      root.style.setProperty('--viewport-offset-top', `${layout.offsetTopPx}px`);
      root.classList.toggle('keyboard-open', layout.keyboardOpen);
    }
  };

  const scheduleSync = (): void => {
    applyLayout();
    if (rafId !== null) return;
    rafId = window.requestAnimationFrame(() => {
      rafId = null;
      applyLayout();
      onLayoutChange();
    });
  };

  applyLayout();

  window.addEventListener('resize', scheduleSync);
  window.addEventListener('orientationchange', scheduleSync);
  const vv = window.visualViewport;
  vv?.addEventListener('resize', scheduleSync);
  vv?.addEventListener('scroll', scheduleSync);

  return () => {
    if (rafId !== null) {
      window.cancelAnimationFrame(rafId);
      rafId = null;
    }
    window.removeEventListener('resize', scheduleSync);
    window.removeEventListener('orientationchange', scheduleSync);
    vv?.removeEventListener('resize', scheduleSync);
    vv?.removeEventListener('scroll', scheduleSync);
  };
}
