import * as DateTime from "effect/DateTime";
import { describe, expect, it } from "vite-plus/test";

import { queuedRunsInDeliveryOrder } from "./QueuedRunOrder.ts";

const at = (time: string) => DateTime.makeUnsafe(`2026-01-01T${time}Z`);
const delegatedCompletion = {
  generation: 1,
  parentRunId: "run:parent",
  taskIds: ["task:child"],
};
const notification = {
  source: { kind: "background_task" },
  outcome: "updated",
  summary: "Background activity updated",
};

describe("queued run delivery order", () => {
  it.each([
    ["completions", { delegatedCompletion }],
    ["wake notifications", { notification }],
  ])("delivers %s and queued messages in request order, keeping manual queue order", (_, kind) => {
    const projection = {
      messages: [
        { id: "message:old" },
        { id: "message:moved" },
        { id: "message:earlier-automatic", ...kind },
        { id: "message:later-automatic", ...kind },
      ],
      runs: [
        {
          id: "run:old",
          ordinal: 3,
          queuePosition: 2,
          requestedAt: at("10:00:00"),
          status: "queued",
          userMessageId: "message:old",
        },
        {
          id: "run:moved",
          ordinal: 4,
          queuePosition: 1,
          requestedAt: at("10:02:00"),
          status: "queued",
          userMessageId: "message:moved",
        },
        {
          id: "run:earlier-automatic",
          ordinal: 2,
          queuePosition: 3,
          requestedAt: at("09:59:00"),
          status: "queued",
          userMessageId: "message:earlier-automatic",
        },
        {
          id: "run:later-automatic",
          ordinal: 5,
          queuePosition: 4,
          requestedAt: at("10:03:00"),
          status: "queued",
          userMessageId: "message:later-automatic",
        },
      ],
    } as never;

    expect(queuedRunsInDeliveryOrder(projection).map((run) => run.id)).toEqual([
      "run:earlier-automatic",
      "run:moved",
      "run:old",
      "run:later-automatic",
    ]);
  });

  it("keeps manual queue order for queued messages when history holds automatic ones", () => {
    const projection = {
      messages: [
        { id: "message:delivered-wake", notification },
        { id: "message:first" },
        { id: "message:moved" },
      ],
      runs: [
        {
          id: "run:delivered-wake",
          ordinal: 1,
          requestedAt: at("09:00:00"),
          status: "completed",
          userMessageId: "message:delivered-wake",
        },
        {
          id: "run:first",
          ordinal: 2,
          queuePosition: 2,
          requestedAt: at("10:00:00"),
          status: "queued",
          userMessageId: "message:first",
        },
        {
          id: "run:moved",
          ordinal: 3,
          queuePosition: 1,
          requestedAt: at("10:01:00"),
          status: "queued",
          userMessageId: "message:moved",
        },
      ],
    } as never;

    expect(queuedRunsInDeliveryOrder(projection).map((run) => run.id)).toEqual([
      "run:moved",
      "run:first",
    ]);
  });

  it("keeps request order for a wake saved behind a later completion", () => {
    // Positions an older server saved after moving the message to the end of the queue: it put
    // completions first and counted the wake as a message.
    const projection = {
      messages: [
        { id: "message:wake", notification },
        { id: "message:user" },
        { id: "message:completion", delegatedCompletion },
      ],
      runs: [
        {
          id: "run:wake",
          ordinal: 1,
          queuePosition: 2,
          requestedAt: at("10:00:00"),
          status: "queued",
          userMessageId: "message:wake",
        },
        {
          id: "run:user",
          ordinal: 2,
          queuePosition: 3,
          requestedAt: at("10:01:00"),
          status: "queued",
          userMessageId: "message:user",
        },
        {
          id: "run:completion",
          ordinal: 3,
          queuePosition: 1,
          requestedAt: at("10:02:00"),
          status: "queued",
          userMessageId: "message:completion",
        },
      ],
    } as never;

    expect(queuedRunsInDeliveryOrder(projection).map((run) => run.id)).toEqual([
      "run:wake",
      "run:user",
      "run:completion",
    ]);
  });

  it("keeps a requeued wake ahead of the later wakes it was placed before", () => {
    const projection = {
      messages: [
        { id: "message:requeued", notification },
        { id: "message:waiting", notification },
      ],
      runs: [
        {
          id: "run:waiting",
          ordinal: 1,
          queuePosition: 2,
          requestedAt: at("10:00:00"),
          status: "queued",
          userMessageId: "message:waiting",
        },
        {
          id: "run:requeued",
          ordinal: 2,
          queuePosition: 1,
          requestedAt: at("10:05:00"),
          status: "queued",
          userMessageId: "message:requeued",
        },
      ],
    } as never;

    expect(queuedRunsInDeliveryOrder(projection).map((run) => run.id)).toEqual([
      "run:requeued",
      "run:waiting",
    ]);
  });

  it("runs the latest task's background wake before a different queued task, once", () => {
    const firstTurn = {
      id: "run:task-1",
      ordinal: 1,
      requestedAt: at("10:00:00"),
      startedAt: at("10:00:01"),
      completedAt: at("10:02:00"),
      status: "completed",
      delegatedTaskId: "task:1",
      userMessageId: "message:task-1",
    };
    const nextTask = {
      id: "run:task-2",
      ordinal: 2,
      queuePosition: 1,
      requestedAt: at("10:01:00"),
      startedAt: null,
      status: "queued",
      delegatedTaskId: "task:2",
      userMessageId: "message:task-2",
    };
    const wake1 = {
      id: "run:wake-1",
      ordinal: 3,
      queuePosition: 2,
      requestedAt: at("10:02:05"),
      startedAt: null,
      status: "queued",
      delegatedTaskId: "task:1",
      userMessageId: "message:wake-1",
    };
    const messages = [
      { id: "message:task-1" },
      { id: "message:task-2" },
      { id: "message:wake-1", notification },
      { id: "message:wake-2", notification },
    ];
    expect(
      queuedRunsInDeliveryOrder({
        messages,
        runs: [firstTurn, nextTask, wake1],
      } as never).map((run) => run.id),
    ).toEqual(["run:wake-1", "run:task-2"]);

    const completedWake1 = {
      ...wake1,
      status: "completed" as const,
      startedAt: at("10:02:06"),
      completedAt: at("10:02:10"),
    };
    const wake2 = {
      id: "run:wake-2",
      ordinal: 4,
      queuePosition: 3,
      requestedAt: at("10:02:20"),
      startedAt: null,
      status: "queued",
      delegatedTaskId: "task:1",
      userMessageId: "message:wake-2",
    };
    expect(
      queuedRunsInDeliveryOrder({
        messages,
        runs: [firstTurn, completedWake1, nextTask, wake2],
      } as never).map((run) => run.id),
    ).toEqual(["run:task-2", "run:wake-2"]);

    expect(
      queuedRunsInDeliveryOrder({
        messages,
        runs: [{ ...firstTurn, status: "interrupted" }, nextTask, wake1],
      } as never).map((run) => run.id),
    ).toEqual(["run:task-2", "run:wake-1"]);
  });
});
