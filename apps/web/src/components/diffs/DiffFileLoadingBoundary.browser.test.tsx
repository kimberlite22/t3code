import { describe, expect, it, vi } from "vite-plus/test";

import { render } from "../../../test/render";
import { DiffFileLoadingBoundary } from "./DiffFileLoadingBoundary";

function stubIntersectionObserver() {
  const observations = new WeakMap<Element, number>();
  // Like the real observer, every observe() reports the target's current state; this boundary
  // is always in range.
  class InRangeIntersectionObserver {
    constructor(readonly callback: IntersectionObserverCallback) {}
    observe(target: Element) {
      observations.set(target, (observations.get(target) ?? 0) + 1);
      this.callback(
        [{ target, isIntersecting: true } as IntersectionObserverEntry],
        this as unknown as IntersectionObserver,
      );
    }
    unobserve() {}
    disconnect() {}
  }
  vi.stubGlobal("IntersectionObserver", InRangeIntersectionObserver);
  return {
    count(target: Element) {
      return observations.get(target) ?? 0;
    },
    [Symbol.dispose]: () => vi.unstubAllGlobals(),
  };
}

describe("DiffFileLoadingBoundary", () => {
  it("observes once and loads once while its parent re-renders with a new load", async () => {
    using observer = stubIntersectionObserver();
    const load = vi.fn();
    // DiffPanel hands over a new loadNextFiles whenever any file patch changes.
    await using screen = await render(<DiffFileLoadingBoundary load={() => load()} count={8} />, {
      router: false, // the boundary does not touch routing
    });
    const boundary = screen.getByRole("status", { name: "Loading diff…" });
    await expect.element(boundary).toBeInTheDocument();
    const element = boundary.element();
    await screen.rerender(<DiffFileLoadingBoundary load={() => load()} count={8} />);
    await screen.rerender(<DiffFileLoadingBoundary load={() => load()} count={8} />);
    await screen.rerender(<DiffFileLoadingBoundary load={() => load()} count={8} />);

    expect(boundary.element()).toBe(element);
    expect(observer.count(element)).toBe(1);
    expect(load).toHaveBeenCalledTimes(1);

    // A settled batch leaves the boundary in range, so it asks for the next one.
    await screen.rerender(<DiffFileLoadingBoundary load={() => load()} count={4} />);
    expect(boundary.element()).toBe(element);
    expect(observer.count(element)).toBe(1);
    expect(load).toHaveBeenCalledTimes(2);
  });
});
