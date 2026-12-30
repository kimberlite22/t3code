// Just under iOS's own long press, so a claimed press opens the menu before Safari reacts to it.
const HOLD_MS = 450;
const MOVE_TOLERANCE = 10;

const CONTROL_SELECTOR =
  'button, summary, a, [role="button"], [role="tab"], [role="option"], [role="treeitem"], [role^="menuitem"]';
const NATIVE_PRESS_SELECTOR =
  'input, textarea, select, iframe, video, img, [contenteditable="true"], a[href^="http"]';

function isSelectableText(target: Element): boolean {
  if (target.closest(CONTROL_SELECTOR)) return false;
  const style = getComputedStyle(target);
  return (style.userSelect || style.getPropertyValue("-webkit-user-select")) !== "none";
}

/**
 * iOS and iPadOS never turn a long press into a `contextmenu` event (WebKit bug 213953). This sends
 * one, so every element that handles a right click also opens its menu by touch. Web links, media,
 * fields and selectable text keep Safari's own long press.
 */
export function installTouchContextMenu(doc: Document): () => void {
  let timer: number | null = null;
  let start: { readonly x: number; readonly y: number } | null = null;
  let claimed = false;

  const view = doc.defaultView;
  if (!view) return () => {};

  const cancel = () => {
    if (timer !== null) view.clearTimeout(timer);
    timer = null;
    start = null;
  };

  const onTouchStart = (event: TouchEvent) => {
    cancel();
    claimed = false;
    const touch = event.touches[0];
    const target = event.target;
    if (event.touches.length !== 1 || !touch || !(target instanceof Element)) return;
    if (target.closest(NATIVE_PRESS_SELECTOR) || isSelectableText(target)) return;
    start = { x: touch.clientX, y: touch.clientY };
    timer = view.setTimeout(() => {
      timer = null;
      if (!start || !target.isConnected) return;
      const menu = new MouseEvent("contextmenu", {
        bubbles: true,
        cancelable: true,
        composed: true,
        view,
        button: 2,
        clientX: start.x,
        clientY: start.y,
      });
      claimed = !target.dispatchEvent(menu);
    }, HOLD_MS);
  };
  const onTouchMove = (event: TouchEvent) => {
    const touch = event.touches[0];
    if (!start || !touch) return;
    if (Math.hypot(touch.clientX - start.x, touch.clientY - start.y) > MOVE_TOLERANCE) cancel();
  };
  const onTouchEnd = (event: TouchEvent) => {
    cancel();
    if (!claimed) return;
    claimed = false;
    // Lifting the finger would otherwise click the row underneath, or the menu item that opened under it.
    if (event.cancelable) event.preventDefault();
  };
  const onTouchCancel = () => {
    cancel();
    claimed = false;
  };

  doc.addEventListener("touchstart", onTouchStart, { capture: true, passive: true });
  doc.addEventListener("touchmove", onTouchMove, { capture: true, passive: true });
  doc.addEventListener("touchend", onTouchEnd, { capture: true, passive: false });
  doc.addEventListener("touchcancel", onTouchCancel, { capture: true });
  doc.addEventListener("scroll", cancel, { capture: true, passive: true });
  return () => {
    cancel();
    doc.removeEventListener("touchstart", onTouchStart, { capture: true });
    doc.removeEventListener("touchmove", onTouchMove, { capture: true });
    doc.removeEventListener("touchend", onTouchEnd, { capture: true });
    doc.removeEventListener("touchcancel", onTouchCancel, { capture: true });
    doc.removeEventListener("scroll", cancel, { capture: true });
  };
}
