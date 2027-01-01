import { describe, expect, it, vi } from "vite-plus/test";
import {
  measuredEndOffset,
  resolveTimelineOpeningTarget,
  settleListScroll,
} from "./useTimelinePositionRestore";
import type { MessagesTimelineRow } from "./MessagesTimeline.logic";

describe("resolveTimelineOpeningTarget", () => {
  it("prefers an unseen attention message over remembered position and last user message", () => {
    const rows = [
      { id: "row-u1", kind: "message", message: { id: "u1", role: "user" } },
      { id: "row-a1", kind: "message", message: { id: "a1", role: "assistant" } },
      { id: "row-u2", kind: "message", message: { id: "u2", role: "user" } },
    ] as unknown as ReadonlyArray<MessagesTimelineRow>;

    expect(
      resolveTimelineOpeningTarget(
        rows,
        { atEnd: false, rowId: "row-u1", offsetWithinRow: 12, scrollOffset: 40 },
        true,
        "a1",
      ),
    ).toMatchObject({ index: 1, rowId: "row-a1" });
  });
});

describe("settleListScroll", () => {
  it("hands off when a streaming reply keeps moving the end", async () => {
    vi.useFakeTimers();
    // The node test environment has no animation frames; fake ones run on the fake clock.
    const defaultView = {
      requestAnimationFrame: (callback: FrameRequestCallback) => setTimeout(() => callback(0), 16),
    };
    // Every correction lands, then the reply grows before the next frame.
    const element = {
      scrollTop: 0,
      scrollHeight: 5_000,
      clientHeight: 800,
      ownerDocument: { defaultView },
    };
    const list = {
      getScrollableNode: () => element as unknown as HTMLElement,
      scrollToOffset: async ({ offset }: { offset: number }) => {
        element.scrollTop = offset;
        element.scrollHeight += 40;
      },
    };

    let settled = false;
    void settleListScroll(list, measuredEndOffset, () => false).then(() => {
      settled = true;
    });
    await vi.advanceTimersByTimeAsync(5_000);
    vi.useRealTimers();

    expect(settled).toBe(true);
  });
});
