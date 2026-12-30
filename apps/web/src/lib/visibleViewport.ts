const OBSCURED_ATTRIBUTE = "data-viewport-obscured";
const HEIGHT_VARIABLE = "--visible-viewport-height";
const INSET_VARIABLE = "--viewport-obscured-height";

// Zooming and collapsing browser chrome differ by a few pixels; a keyboard or its shortcut bar is taller.
const MIN_OBSCURED_HEIGHT = 24;

function resolveObscuredHeight(input: {
  readonly layoutHeight: number;
  readonly visibleHeight: number;
  readonly scale: number;
}): number {
  const obscured = Math.round(input.layoutHeight - input.visibleHeight * input.scale);
  return obscured >= MIN_OBSCURED_HEIGHT ? obscured : 0;
}

/**
 * Publishes how much of the page the on-screen keyboard covers, so index.css can end full-height
 * surfaces above it. Safari before 27.3 ignores `interactive-widget=resizes-content`: it leaves the
 * page full height under the keyboard and pans it up instead, taking the header off screen.
 */
export function syncVisibleViewport(win: Window): () => void {
  const viewport = win.visualViewport;
  if (!viewport) return () => {};

  const root = win.document.documentElement;
  let applied = 0;
  const update = () => {
    const layoutHeight = root.clientHeight;
    const obscured = resolveObscuredHeight({
      layoutHeight,
      visibleHeight: viewport.height,
      scale: viewport.scale,
    });
    if (obscured !== applied) {
      applied = obscured;
      if (obscured > 0) {
        root.style.setProperty(HEIGHT_VARIABLE, `${layoutHeight - obscured}px`);
        root.style.setProperty(INSET_VARIABLE, `${obscured}px`);
      } else {
        root.style.removeProperty(HEIGHT_VARIABLE);
        root.style.removeProperty(INSET_VARIABLE);
      }
      root.toggleAttribute(OBSCURED_ATTRIBUTE, obscured > 0);
    }
    // The page now fits above the keyboard, so Safari's pan would only leave a gap below it.
    const zoomed = viewport.scale > 1.01;
    if (obscured > 0 && !zoomed && (viewport.offsetTop > 0 || win.scrollY > 0)) {
      win.scrollTo(0, 0);
    }
  };

  update();
  viewport.addEventListener("resize", update);
  viewport.addEventListener("scroll", update);
  return () => {
    viewport.removeEventListener("resize", update);
    viewport.removeEventListener("scroll", update);
  };
}
