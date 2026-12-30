// Safari's own back swipe starts at the screen edge.
const EDGE_INSET = 24;
const TRIGGER_DISTANCE = 56;
const MAX_DURATION_MS = 600;
const VERTICAL_TOLERANCE = 12;

const OWN_GESTURE_SELECTOR =
  'input, textarea, select, canvas, iframe, video, [contenteditable="true"], [role="slider"], [role="separator"], [data-preview-panel-mode], [data-preview-viewport], [data-server-browser-surface]';

/**
 * Whether any element an event passed through scrolls sideways. Takes the composed path, since
 * `event.target` stops at a shadow host.
 */
export function hasHorizontalScroller(path: readonly EventTarget[]): boolean {
  for (const element of path) {
    if (!(element instanceof Element) || element.scrollWidth <= element.clientWidth) continue;
    const { overflowX } = getComputedStyle(element);
    if (overflowX === "auto" || overflowX === "scroll") return true;
  }
  return false;
}

/** Maps, resize handles and other surfaces that turn a finger's movement into their own drag. */
function pansItself(element: EventTarget): boolean {
  return element instanceof Element && getComputedStyle(element).touchAction === "none";
}

/** A swipe right on the page shows the left sidebar; a swipe left on the sidebar hides it. */
export function installSidebarSwipe(
  doc: Document,
  sidebar: { readonly open: boolean; readonly toggle: () => void },
): () => void {
  let start: { readonly x: number; readonly y: number; readonly time: number } | null = null;

  const onTouchStart = (event: TouchEvent) => {
    start = null;
    const touch = event.touches[0];
    const target = event.target;
    if (event.touches.length !== 1 || !touch || !(target instanceof Element)) return;
    if (touch.clientX < EDGE_INSET || target.closest(OWN_GESTURE_SELECTOR)) return;
    const surface = sidebar.open
      ? '[data-slot="sidebar"], [data-slot="sheet-backdrop"], [data-slot="sheet-viewport"]:has([data-slot="sidebar"])'
      : '[data-slot="sidebar-inset"]';
    if (!target.closest(surface)) return;
    if (doc.getSelection()?.isCollapsed === false) return;
    const path = event.composedPath();
    if (hasHorizontalScroller(path) || path.some(pansItself)) return;
    start = { x: touch.clientX, y: touch.clientY, time: event.timeStamp };
  };
  const onTouchMove = (event: TouchEvent) => {
    const touch = event.touches[0];
    if (!start || !touch) return;
    const travel = (touch.clientX - start.x) * (sidebar.open ? -1 : 1);
    const drift = Math.abs(touch.clientY - start.y);
    if (
      event.touches.length !== 1 ||
      event.timeStamp - start.time > MAX_DURATION_MS ||
      (drift > VERTICAL_TOLERANCE && drift * 2 > travel)
    ) {
      start = null;
      return;
    }
    if (travel < TRIGGER_DISTANCE) return;
    start = null;
    sidebar.toggle();
  };

  doc.addEventListener("touchstart", onTouchStart, { capture: true, passive: true });
  doc.addEventListener("touchmove", onTouchMove, { capture: true, passive: true });
  return () => {
    doc.removeEventListener("touchstart", onTouchStart, { capture: true });
    doc.removeEventListener("touchmove", onTouchMove, { capture: true });
  };
}
