interface ObservedAnimation {
  element: HTMLElement | SVGElement;
  document: Document;
  intersecting: boolean;
  readonly stepped: boolean;
}

const animations = new Map<Element, ObservedAnimation>();
const visibilityCounts = new Map<Document, number>();
let observer: IntersectionObserver | null = null;
let reducedMotion: MediaQueryList | null = null;

// Chromium still ticks a running steps() animation at display refresh. Sample the
// paused keyframes on a shared clock, including the long holds between opacity ramps.
const STEPPED_ANIMATION_NAMES = new Set(["live-tool-shine", "skeleton"]);
const samples = new Map<Element, ReturnType<typeof buildSamples>>();
const dirty = new Set<Element>();
let moveObserver: MutationObserver | null = null;
let timer: ReturnType<typeof setTimeout> | undefined;

function collectStepAnimations(element: Element) {
  return element
    .getAnimations({ subtree: true })
    .filter(
      (animation) =>
        "animationName" in animation &&
        STEPPED_ANIMATION_NAMES.has(String(animation.animationName)),
    );
}

function buildSamples(found: Animation[]) {
  return found.flatMap((animation) => {
    const effect = animation.effect as KeyframeEffect;
    const duration = Number(effect.getTiming().duration);
    if (!(duration > 0)) return [];
    const frames = effect.getKeyframes();
    const holds: Array<{ start: number; end: number }> = [];
    const skeleton = "animationName" in animation && animation.animationName === "skeleton";
    const boundaries: number[] = [];
    for (const [index, frame] of frames.entries()) {
      const following = frames[index + 1];
      if (!following) break;
      if (skeleton && frame["opacity"] !== undefined && frame["opacity"] === following["opacity"]) {
        holds.push({
          start: frame.computedOffset * duration,
          end: following.computedOffset * duration,
        });
      }
      const steps = Number(/^steps\((\d+)/.exec(frame.easing)?.[1] ?? 1);
      for (let step = 1; step <= steps; step++) {
        const offset =
          frame.computedOffset + ((following.computedOffset - frame.computedOffset) * step) / steps;
        boundaries.push(offset * duration);
      }
    }
    return [{ animation, duration, boundaries, next: 0, holds, heldUntil: 0 }];
  });
}

function syncMoveObserver() {
  if (samples.size === 0) {
    moveObserver?.disconnect();
    moveObserver = null;
    dirty.clear();
    return;
  }
  if (moveObserver !== null || typeof MutationObserver === "undefined") return;
  // Moving a row can make Chromium replace its Animation objects while keeping
  // IntersectionObserver intersecting. Track reparented rows without calling
  // getAnimations() on steady-state ticks.
  moveObserver = new MutationObserver((records) => {
    let added = false;
    for (const record of records) {
      for (const node of record.addedNodes) {
        if (!(node instanceof Element)) continue;
        for (const element of samples.keys()) {
          if (node === element || node.contains(element)) {
            dirty.add(element);
            added = true;
          }
        }
      }
    }
    if (added) advanceSteps();
  });
  moveObserver.observe(document.body, { childList: true, subtree: true });
}

function advanceSteps() {
  clearTimeout(timer);
  const now = performance.now();
  let next = Infinity;
  for (const [element, group] of samples) {
    let active = group;
    if (dirty.delete(element)) {
      const current = collectStepAnimations(element);
      if (
        current.length !== group.length ||
        current.some((animation, index) => animation !== group[index]?.animation)
      ) {
        active = buildSamples(current);
        if (active.length === 0) {
          samples.delete(element);
          continue;
        }
        samples.set(element, active);
      }
    }
    for (const sample of active) {
      if (sample.next <= now) {
        const phase = now % sample.duration;
        // Seeking during a hold can trigger a style recalculation. Keep every wake for late timers.
        if (now >= sample.heldUntil) {
          sample.animation.currentTime = phase;
          const hold = sample.holds.find((h) => phase >= h.start && phase < h.end);
          if (hold) sample.heldUntil = now + (hold.end - phase);
        }
        const end = sample.boundaries.find((time) => time > phase) ?? sample.duration;
        sample.next = now + (end - phase);
      }
      next = Math.min(next, sample.next);
    }
  }
  syncMoveObserver();
  timer = Number.isFinite(next) ? setTimeout(advanceSteps, Math.ceil(next - now)) : undefined;
}

function trackSteps(element: Element, running: boolean) {
  samples.delete(element);
  dirty.delete(element);
  if (running) {
    const group = buildSamples(collectStepAnimations(element));
    if (group.length > 0) samples.set(element, group);
  }
  advanceSteps();
}

function updateAnimation(animation: ObservedAnimation) {
  const running =
    animation.intersecting &&
    animation.document.visibilityState === "visible" &&
    !reducedMotion?.matches;
  if (animation.stepped) return trackSteps(animation.element, running);
  animation.element.style.setProperty("--visible-animation-state", running ? "running" : "paused");
  animation.element.style.setProperty(
    "--visible-animation-will-change",
    running ? "transform" : "auto",
  );
}

function updateAnimations() {
  for (const animation of animations.values()) updateAnimation(animation);
}

function releaseVisibility(ownerDocument: Document) {
  const remaining = (visibilityCounts.get(ownerDocument) ?? 1) - 1;
  if (remaining > 0) {
    visibilityCounts.set(ownerDocument, remaining);
    return;
  }
  visibilityCounts.delete(ownerDocument);
  ownerDocument.removeEventListener("visibilitychange", updateAnimations);
}

export function observeVisibleAnimation(element: HTMLElement | SVGElement | null) {
  return observe(element, false);
}

export function observeSteppedAnimation(element: HTMLElement | null) {
  return observe(element, true);
}

function observe(element: HTMLElement | SVGElement | null, stepped: boolean) {
  if (element === null) return;
  element.style.setProperty("--visible-animation-state", "paused");
  element.style.setProperty("--visible-animation-will-change", "auto");
  if (typeof IntersectionObserver === "undefined") return;

  if (observer === null) {
    reducedMotion = window.matchMedia("(prefers-reduced-motion: reduce)");
    reducedMotion.addEventListener("change", updateAnimations);
    observer = new IntersectionObserver((entries, source) => {
      if (source !== observer) return;
      for (const entry of entries) {
        const animation = animations.get(entry.target);
        if (!animation) continue;
        animation.intersecting = entry.isIntersecting;
        updateAnimation(animation);
      }
    });
  }

  const ownerDocument = element.ownerDocument;
  const previous = animations.get(element);
  if (previous?.document !== ownerDocument) {
    if (previous) releaseVisibility(previous.document);
    const count = visibilityCounts.get(ownerDocument) ?? 0;
    if (count === 0) ownerDocument.addEventListener("visibilitychange", updateAnimations);
    visibilityCounts.set(ownerDocument, count + 1);
  }
  const animation = { element, document: ownerDocument, intersecting: false, stepped };
  animations.set(element, animation);
  observer.observe(element);

  return () => {
    if (animations.get(element) !== animation) return;
    animations.delete(element);
    if (stepped) trackSteps(element, false);
    releaseVisibility(animation.document);
    observer?.unobserve(element);
    element.style.setProperty("--visible-animation-state", "paused");
    element.style.setProperty("--visible-animation-will-change", "auto");
    if (animations.size === 0) {
      observer?.disconnect();
      observer = null;
      reducedMotion?.removeEventListener("change", updateAnimations);
      reducedMotion = null;
    }
  };
}
