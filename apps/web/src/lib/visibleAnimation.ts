interface ObservedAnimation {
  element: HTMLElement | SVGElement;
  intersecting: boolean;
  readonly stepped: boolean;
}

const animations = new Map<Element, ObservedAnimation>();
let observer: IntersectionObserver | null = null;
let reducedMotion: MediaQueryList | null = null;

// Chromium still ticks a running steps() animation at display refresh. Sample the
// paused keyframes on a shared clock, including the long holds between opacity ramps.
const samples = new Map<
  Element,
  Array<{
    animation: Animation;
    duration: number;
    boundaries: number[];
    next: number;
  }>
>();
let timer: ReturnType<typeof setTimeout> | undefined;

function advanceSteps() {
  clearTimeout(timer);
  const now = performance.now();
  let next = Infinity;
  for (const group of samples.values()) {
    for (const sample of group) {
      if (sample.next <= now) {
        const phase = now % sample.duration;
        sample.animation.currentTime = phase;
        const end = sample.boundaries.find((time) => time > phase) ?? sample.duration;
        sample.next = now + (end - phase);
      }
      next = Math.min(next, sample.next);
    }
  }
  timer = Number.isFinite(next) ? setTimeout(advanceSteps, Math.ceil(next - now)) : undefined;
}

function trackSteps(element: Element, running: boolean) {
  samples.delete(element);
  if (running) {
    const group = element.getAnimations({ subtree: true }).flatMap((animation) => {
      if (
        !("animationName" in animation) ||
        ![
          "live-tool-shine",
          "live-activity-focus",
          "live-activity-focus-counter",
          "skeleton",
        ].includes(String(animation.animationName))
      )
        return [];
      const effect = animation.effect as KeyframeEffect;
      const duration = Number(effect.getTiming().duration);
      if (!(duration > 0)) return [];
      const frames = effect.getKeyframes();
      const boundaries: number[] = [];
      for (const [index, frame] of frames.entries()) {
        const following = frames[index + 1];
        if (!following) break;
        const steps = Number(/^steps\((\d+)/.exec(frame.easing)?.[1] ?? 1);
        for (let step = 1; step <= steps; step++) {
          const offset =
            frame.computedOffset +
            ((following.computedOffset - frame.computedOffset) * step) / steps;
          boundaries.push(offset * duration);
        }
      }
      return [{ animation, duration, boundaries, next: 0 }];
    });
    if (group.length > 0) samples.set(element, group);
  }
  advanceSteps();
}

function updateAnimation(animation: ObservedAnimation) {
  const running =
    animation.intersecting && document.visibilityState === "visible" && !reducedMotion?.matches;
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
    document.addEventListener("visibilitychange", updateAnimations);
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

  const animation = { element, intersecting: false, stepped };
  animations.set(element, animation);
  observer.observe(element);

  return () => {
    if (animations.get(element) !== animation) return;
    animations.delete(element);
    if (stepped) trackSteps(element, false);
    observer?.unobserve(element);
    element.style.setProperty("--visible-animation-state", "paused");
    element.style.setProperty("--visible-animation-will-change", "auto");
    if (animations.size === 0) {
      observer?.disconnect();
      observer = null;
      reducedMotion?.removeEventListener("change", updateAnimations);
      reducedMotion = null;
      document.removeEventListener("visibilitychange", updateAnimations);
    }
  };
}
