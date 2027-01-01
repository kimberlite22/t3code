import { describe, expect, it } from "vite-plus/test";

import type { ContextMenuItem } from "@t3tools/contracts/ipc";

import {
  buildSidebarThreadMenuItems,
  buildThreadActionMenuItems,
  type ThreadActionMenuState,
} from "./threadActionMenu.logic";

const baseState: ThreadActionMenuState = {
  canOperate: true,
  branch: null,
  isPinned: false,
  isSettled: false,
  autoSettleEnabled: true,
  hiddenFromAgents: false,
  checkers: [],
  checked: {},
  isSnoozed: false,
  canSnoozeNow: true,
  isRegeneratingTitle: false,
  isRunning: false,
  hasCompletedRun: true,
  supports: {
    settlement: true,
    autoSettleOptOut: true,
    hideFromAgents: true,
    snooze: true,
    pinning: true,
    titleRegeneration: true,
  },
  snoozePresets: [
    { id: "hour", label: "In 1 hour", whenLabel: "3:00 PM", snoozedUntil: "2026-08-07T15:00:00Z" },
  ],
};

describe("buildThreadActionMenuItems", () => {
  it.each([false, true])(
    "disables both lifecycle directions without permission (reversed: %s)",
    (reversed) => {
      const items = buildThreadActionMenuItems({
        ...baseState,
        canOperate: false,
        isPinned: reversed,
        isSettled: reversed,
        isSnoozed: reversed,
        hiddenFromAgents: reversed,
      });
      const expected = reversed
        ? [
            "unpin",
            "unsettle",
            "unsnooze",
            "rename",
            "regenerate-title",
            "auto-settle",
            "show-to-agents",
            "archive",
            "delete",
          ]
        : [
            "pin",
            "settle",
            "snooze",
            "rename",
            "regenerate-title",
            "auto-settle",
            "hide-from-agents",
            "archive",
            "delete",
          ];
      expect(items.filter((item) => item.disabled).map((item) => item.id)).toEqual(expected);
      expect(
        items.find((item) => item.id === "snooze")?.children?.every((child) => child.disabled) ??
          true,
      ).toBe(true);
    },
  );

  it("disables archive, moving and turning into a project while the thread is running", () => {
    const items = buildThreadActionMenuItems({
      ...baseState,
      isRunning: true,
      canTurnIntoProject: true,
      canContinueElsewhere: true,
    });
    expect(items.find((item) => item.id === "archive")?.disabled).toBe(true);
    expect(items.find((item) => item.id === "turn-into-project")?.disabled).toBe(true);
    expect(items.find((item) => item.id === "continue-elsewhere")?.disabled).toBe(true);
  });
});

describe("buildSidebarThreadMenuItems", () => {
  it("keeps guest sharing, copying and triage open to read-only clients", () => {
    const items = buildSidebarThreadMenuItems({
      ...baseState,
      canOperate: false,
      canTriage: true,
      grouped: false,
      branch: "main",
      canShareWithGuest: true,
      canContinueElsewhere: true,
      canMoveWorkspace: true,
      confirmsDelete: true,
    });
    const disabled = (list: ReadonlyArray<ContextMenuItem>): string[] =>
      list.flatMap((item) => [
        ...(item.disabled ? [item.id] : []),
        ...disabled(item.children ?? []),
      ]);
    expect(disabled(items)).toEqual([
      "pin",
      "rename",
      "regenerate-title",
      "hide-from-agents",
      "organize",
      "group",
      "move-workspace",
      "continue-elsewhere",
      "archive",
      "delete",
    ]);
  });

  it("includes swarm view, settle, unsettle, and copy ID actions with proper operate gating", () => {
    const readOnlyItems = buildSidebarThreadMenuItems({
      ...baseState,
      canOperate: false,
      confirmsDelete: false,
      swarm: { swarmId: "sw-1", active: true, canEnd: true, mainView: "swarm" },
    });
    expect(
      readOnlyItems.slice(0, 3).map((item) => [item.id, item.label, Boolean(item.disabled)]),
    ).toEqual([
      ["open-swarm", "Open swarm", false],
      ["open-coordinator-chat", "Open coordinator chat", false],
      ["end-swarm", "Settle swarm", true],
    ]);
    const copyChildren = readOnlyItems.find((item) => item.id === "copy")?.children ?? [];
    expect(copyChildren.find((item) => item.id === "copy-swarm-id")?.disabled).toBeFalsy();

    const readOnlySettledItems = buildSidebarThreadMenuItems({
      ...baseState,
      canOperate: false,
      confirmsDelete: false,
      swarm: {
        swarmId: "sw-1",
        active: false,
        canEnd: false,
        canUnsettle: true,
        mainView: "swarm",
      },
    });
    expect(
      readOnlySettledItems.slice(0, 3).map((item) => [item.id, item.label, Boolean(item.disabled)]),
    ).toEqual([
      ["open-swarm", "Open swarm", false],
      ["open-coordinator-chat", "Open coordinator chat", false],
      ["unsettle-swarm", "Unsettle swarm", true],
    ]);

    const headerSwarmView = buildThreadActionMenuItems({
      ...baseState,
      swarm: { swarmId: "sw-1", active: true, canEnd: false, mainView: "swarm" },
    });
    expect(headerSwarmView.some((item) => item.id === "open-swarm")).toBe(false);
    expect(headerSwarmView.some((item) => item.id === "open-coordinator-chat")).toBe(true);
    expect(headerSwarmView.some((item) => item.id === "end-swarm")).toBe(false);

    const headerActiveSettle = buildThreadActionMenuItems({
      ...baseState,
      swarm: { swarmId: "sw-1", active: true, canEnd: true, mainView: "swarm" },
    });
    const settleItem = headerActiveSettle.find((item) => item.id === "end-swarm");
    expect(settleItem?.label).toBe("Settle swarm");
    expect(settleItem?.destructive).toBeUndefined();

    const headerChatView = buildThreadActionMenuItems({
      ...baseState,
      swarm: {
        swarmId: "sw-1",
        active: false,
        canEnd: false,
        canUnsettle: true,
        mainView: "chat",
      },
    });
    expect(headerChatView.some((item) => item.id === "open-swarm")).toBe(true);
    expect(headerChatView.some((item) => item.id === "open-coordinator-chat")).toBe(false);
    expect(headerChatView.some((item) => item.id === "end-swarm")).toBe(false);
    expect(headerChatView.find((item) => item.id === "unsettle-swarm")?.label).toBe(
      "Unsettle swarm",
    );
  });
});

describe("agent visibility", () => {
  const visibilityItems = (state: Partial<ThreadActionMenuState>) =>
    [
      buildThreadActionMenuItems({ ...baseState, ...state }),
      buildSidebarThreadMenuItems({
        ...baseState,
        grouped: false,
        canMoveWorkspace: false,
        confirmsDelete: true,
        ...state,
      }),
    ].map((items) =>
      items.map((item) => item.id).filter((id) => /^(?:hide-from|show-to)-agents$/.test(id)),
    );

  it("offers the opposite of the current state in both menus, where the server can do it", () => {
    expect(visibilityItems({ hiddenFromAgents: false })).toEqual([
      ["hide-from-agents"],
      ["hide-from-agents"],
    ]);
    expect(visibilityItems({ hiddenFromAgents: true })).toEqual([
      ["show-to-agents"],
      ["show-to-agents"],
    ]);
    expect(visibilityItems({ supports: { ...baseState.supports, hideFromAgents: false } })).toEqual(
      [[], []],
    );
  });
});
