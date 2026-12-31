import { describe, expect, it } from "vite-plus/test";

import { observeSteppedAnimation, observeVisibleAnimation } from "./visibleAnimation";

function mountFixture() {
  const style = document.createElement("style");
  style.textContent = `
    @keyframes live-tool-shine {
      from { background-position: -4.5rem 0; }
      to { background-position: calc(100% + 4.5rem) 0; }
    }
    @keyframes skeleton {
      0%, 42% { opacity: 1; animation-timing-function: steps(4); }
      50%, 92% { opacity: 0.55; animation-timing-function: steps(4); }
      100% { opacity: 1; }
    }
    @keyframes live-activity-focus {
      from { transform: translateX(0); }
      to { transform: translateX(100%); }
    }
    @keyframes live-activity-focus-counter {
      from { transform: translateX(0); }
      to { transform: translateX(-100%); }
    }
    .test-live-tool-shine {
      display: inline-block;
      animation: live-tool-shine 2.2s steps(30) infinite paused;
    }
    .test-skeleton {
      width: 120px;
      height: 12px;
      animation: skeleton 2.4s infinite paused;
    }
    .test-shimmer-wrap {
      position: relative;
      display: inline-block;
      overflow: hidden;
    }
    .test-live-activity-focus {
      position: absolute;
      inset: 0;
      animation: live-activity-focus 2.2s steps(30) infinite;
      animation-play-state: var(--visible-animation-state, paused);
    }
    .test-live-activity-focus-counter {
      display: block;
      animation: live-activity-focus-counter 2.2s steps(30) infinite;
      animation-play-state: var(--visible-animation-state, paused);
    }
  `;
  const listA = document.createElement("div");
  const listB = document.createElement("div");
  const listC = document.createElement("div");
  document.head.append(style);
  document.body.append(listA, listB, listC);
  const cleanups: Array<() => void> = [];
  return {
    listA,
    listB,
    listC,
    track(cleanup: (() => void) | undefined) {
      if (cleanup) cleanups.push(cleanup);
    },
    [Symbol.dispose]() {
      for (const cleanup of cleanups) cleanup();
      listA.remove();
      listB.remove();
      listC.remove();
      style.remove();
    },
  };
}

function animationTimes(element: Element) {
  return element
    .getAnimations({ subtree: true })
    .map((animation) => Number(animation.currentTime ?? 0));
}

describe("visibleAnimation", () => {
  it.each([
    {
      name: "live-tool-shine",
      className: "test-live-tool-shine",
      timeout: 3000,
    },
    {
      name: "skeleton",
      className: "test-skeleton",
      timeout: 4000,
    },
  ])(
    "keeps stepped $name advancing after its row moves twice",
    { timeout: 15_000 },
    async ({ className, timeout }) => {
      using fixture = mountFixture();
      const row = document.createElement("div");
      row.className = className;
      row.textContent = "Working";
      fixture.listA.append(row);
      fixture.track(observeSteppedAnimation(row));

      await expect.poll(() => animationTimes(row)[0] ?? 0, { timeout }).toBeGreaterThan(0);

      fixture.listB.append(row);
      const afterFirstMove = animationTimes(row)[0] ?? 0;
      await expect.poll(() => animationTimes(row)[0] ?? 0, { timeout }).not.toBe(afterFirstMove);

      fixture.listC.append(row);
      const afterSecondMove = animationTimes(row)[0] ?? 0;
      await expect.poll(() => animationTimes(row)[0] ?? 0, { timeout }).not.toBe(afterSecondMove);
    },
  );

  it("keeps live-activity-focus running after its row moves twice", async () => {
    using fixture = mountFixture();
    const wrap = document.createElement("span");
    wrap.className = "test-shimmer-wrap";
    wrap.textContent = "Regenerating title";
    const overlay = document.createElement("span");
    overlay.className = "test-live-activity-focus";
    const counter = document.createElement("span");
    counter.className = "test-live-activity-focus-counter";
    counter.textContent = "Regenerating title";
    overlay.append(counter);
    wrap.append(overlay);
    fixture.listA.append(wrap);
    fixture.track(observeVisibleAnimation(wrap));

    await expect
      .poll(() => wrap.getAnimations({ subtree: true }).map((animation) => animation.playState), {
        timeout: 3000,
      })
      .toEqual(["running", "running"]);

    fixture.listB.append(wrap);
    const afterFirstMove = animationTimes(wrap);
    await expect.poll(() => animationTimes(wrap), { timeout: 3000 }).not.toEqual(afterFirstMove);

    fixture.listC.append(wrap);
    const afterSecondMove = animationTimes(wrap);
    await expect.poll(() => animationTimes(wrap), { timeout: 3000 }).not.toEqual(afterSecondMove);
  });
});
