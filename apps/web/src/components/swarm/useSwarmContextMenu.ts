import { useAtomValue } from "@effect/atom-react";
import { resolveLinkedThreadOpen } from "@t3tools/client-runtime/linked-thread";
import { scopedThreadKey, scopeThreadRef } from "@t3tools/client-runtime/environment";
import { thrownErrorMessage } from "@t3tools/client-runtime/errors";
import { threadRuntimeCanArchive } from "@t3tools/client-runtime/state/models";
import {
  isAtomCommandInterrupted,
  settlePromise,
  squashAtomCommandFailure,
} from "@t3tools/client-runtime/state/runtime";
import {
  formatSwarmReplyPrefix,
  SWARM_COORDINATOR,
  SWARM_EVERYONE,
  SWARM_USER,
  swarmEvent,
  swarmFailure,
  swarmMember,
  swarmRecipients,
} from "@t3tools/client-runtime/swarm";
import { AuthOrchestrationOperateScope } from "@t3tools/contracts/auth";
import type { ContextMenuItem, ContextMenuSource } from "@t3tools/contracts/ipc";
import type { ScopedThreadRef } from "@t3tools/contracts/environment";
import type { SwarmDetails, SwarmMessage, SwarmPeer } from "@t3tools/contracts/swarm";
import { useNavigate } from "@tanstack/react-router";
import { msg, useGT, useMessages } from "gt-react";
import {
  createContext,
  createElement,
  use,
  useEffect,
  useRef,
  useState,
  type MouseEvent,
  type ReactNode,
} from "react";

import { contextMenuSourceOf } from "~/contextMenuSource";
import { writeTextToClipboard } from "~/hooks/useCopyToClipboard";
import { useRightPanelSheetLayout } from "~/hooks/useRightPanelSheetLayout";
import { useStableCallback } from "~/hooks/useStableCallback";
import { useThreadActionMenu } from "~/hooks/useThreadActionMenu";
import { useOwnerWindow } from "~/lib/ownerWindow";
import { openLinkedThreadRead, openSideThread } from "~/lib/sideChatPane";
import { requestWorkspaceContentFocus } from "~/lib/workspaceFocus";
import { readLocalApi } from "~/localApi";
import { rightPanelHostRef, useRightPanelStore } from "~/rightPanelStore";
import { appAtomRegistry } from "~/rpc/atomRegistry";
import { readProjects, readThreadShell } from "~/state/entities";
import { useLinkedThreadOpener } from "~/state/linkedThreadView";
import { environmentPresentations } from "~/state/presentation";
import { readEnvironmentScope } from "~/state/session";
import { swarmDraftKey, useSwarmViewStore } from "~/state/swarmViewStore";
import { threadEnvironment } from "~/state/threads";
import { useAtomCommand } from "~/state/use-atom-command";
import { isThreadPoppedOut } from "~/threadPopoutStore";
import { buildThreadRouteParams } from "~/threadRoutes";
import { canShareWithGuestAtom } from "../chat/guestShareAvailability";
import type { ThreadActionMenuId } from "../threadActionMenu.logic";
import { stackedThreadToast, toastManager } from "../ui/toast";

export type SwarmMenuMember = Pick<SwarmPeer, "name" | "environmentId" | "threadId">;

type SwarmMenuActionId =
  | "swarm:open-panel"
  | "swarm:open-main"
  | "swarm:mention"
  | "swarm:interrupt"
  | "swarm:kill"
  | "swarm:end"
  | "swarm:unsettle"
  | "swarm:copy-thread-id";

type MessageMenuActionId =
  | "reply"
  | "reply-all"
  | "quote"
  | "open-author"
  | "copy-message"
  | "copy-thread-id";

type CombinedMemberActionId = SwarmMenuActionId | ThreadActionMenuId;

interface PendingMemberMenu {
  readonly id: number;
  readonly member: SwarmMenuMember;
  readonly position: { readonly x: number; readonly y: number };
  readonly source: ContextMenuSource;
}

export interface SwarmContextMenuValue {
  readonly openMemberMenu: (member: SwarmMenuMember, event: MouseEvent) => void;
  readonly openMessageMenu: (message: SwarmMessage, event: MouseEvent) => void;
  readonly openEventMenu: (message: SwarmMessage, event: MouseEvent) => void;
}

const SwarmContextMenuContext = createContext<SwarmContextMenuValue | null>(null);

export function useSwarmContextMenu(): SwarmContextMenuValue | null {
  return use(SwarmContextMenuContext);
}

function isInteractiveTarget(target: EventTarget | null): boolean {
  return target instanceof Element && target.closest("a, button") !== null;
}

function hasTextSelection(event: MouseEvent): boolean {
  const selection = event.currentTarget.ownerDocument.defaultView?.getSelection();
  return selection != null && !selection.isCollapsed && selection.toString().trim().length > 0;
}

const SWARM_DUPLICATE_THREAD_ACTIONS: ReadonlySet<ThreadActionMenuId> = new Set([
  "open-swarm",
  "open-coordinator-chat",
  "end-swarm",
  "unsettle-swarm",
]);

function SwarmMemberMenuHost({
  request,
  threadRef,
  details,
  active,
  canPost,
  canKill,
  canEnd,
  busy,
  onKillPeer,
  onEndSwarm,
  onUnsettleSwarm,
  onDone,
}: {
  readonly request: PendingMemberMenu;
  readonly threadRef: ScopedThreadRef;
  readonly details: SwarmDetails;
  readonly active: boolean;
  readonly canPost: boolean;
  readonly canKill: boolean;
  readonly canEnd: boolean;
  readonly busy: boolean;
  readonly onKillPeer: (name: string) => void;
  readonly onEndSwarm: () => void;
  readonly onUnsettleSwarm: () => void;
  readonly onDone: (id: number) => void;
}) {
  const gt = useGT();
  const m = useMessages();
  const navigate = useNavigate();
  const view = useOwnerWindow();
  const sheet = useRightPanelSheetLayout();
  const interruptTurn = useAtomCommand(threadEnvironment.interruptTurn, { reportFailure: false });
  const { member } = request;
  const memberRef = scopeThreadRef(member.environmentId, member.threadId);
  const canShareWithGuest = useAtomValue(canShareWithGuestAtom(memberRef.environmentId));
  const isCoordinator =
    memberRef.environmentId === threadRef.environmentId &&
    memberRef.threadId === threadRef.threadId;
  const peer = isCoordinator
    ? undefined
    : details.peers.find((entry) => entry.name === member.name);
  const linked = useLinkedThreadOpener(
    threadRef,
    memberRef.environmentId === threadRef.environmentId
      ? undefined
      : {
          environmentId: memberRef.environmentId,
          threadId: memberRef.threadId,
          label: member.name,
        },
    member.name,
  );
  const shell = readThreadShell(memberRef);
  const projectCwd =
    shell === null
      ? null
      : (readProjects().find(
          (project) =>
            project.environmentId === memberRef.environmentId && project.id === shell.projectId,
        )?.workspaceRoot ?? null);
  const { readMenu } = useThreadActionMenu({
    threadRef: memberRef,
    projectCwd,
    canShareWithGuest,
  });
  const shownRef = useRef(false);

  const show = useStableCallback(async () => {
    const api = readLocalApi();
    if (!api) {
      onDone(request.id);
      return;
    }

    const panelAvailable =
      isCoordinator ||
      (!isThreadPoppedOut(rightPanelHostRef(threadRef)) &&
        (linked === null || linked.mode === "linked"));
    const isLivePeer = peer !== undefined && peer.state !== "killed";
    const canMention = canPost && (isCoordinator || isLivePeer);
    const currentShell = readThreadShell(memberRef);
    const isRunning = currentShell !== null && !threadRuntimeCanArchive(currentShell.runtime);
    const canInterrupt =
      isRunning && readEnvironmentScope(memberRef.environmentId, AuthOrchestrationOperateScope);

    const swarmItems: ContextMenuItem<CombinedMemberActionId>[] = [];
    if (panelAvailable) {
      swarmItems.push({
        id: "swarm:open-panel",
        label: gt`Open in side panel`,
        icon: "panel-right",
      });
    }
    swarmItems.push({
      id: "swarm:open-main",
      label: gt`Open in main view`,
      icon: "arrow-up-right",
    });
    if (canMention) {
      swarmItems.push({
        id: "swarm:mention",
        label: gt`Mention @${{ name: member.name }}`,
        icon: "at-sign",
      });
    }
    if (canInterrupt) {
      swarmItems.push({
        id: "swarm:interrupt",
        label: gt`Interrupt`,
        icon: "square",
      });
    }
    if (canKill && isLivePeer) {
      swarmItems.push({
        id: "swarm:kill",
        label: gt`Stop ${{ name: member.name }}`,
        icon: "square",
        disabled: busy,
        destructive: true,
      });
    }
    if (active && canEnd && isCoordinator) {
      swarmItems.push({
        id: "swarm:end",
        label: gt`Settle swarm`,
        icon: "circle-check",
        disabled: busy,
      });
    } else if (!active && canKill && isCoordinator) {
      swarmItems.push({
        id: "swarm:unsettle",
        label: gt`Unsettle swarm`,
        icon: "refresh-cw",
        disabled: busy,
      });
    }

    const threadMenu = readMenu();
    const filteredThreadItems = threadMenu
      ? threadMenu.items.filter((item) => !SWARM_DUPLICATE_THREAD_ACTIONS.has(item.id))
      : null;
    const threadItems: ContextMenuItem<CombinedMemberActionId>[] =
      filteredThreadItems && filteredThreadItems.length > 0
        ? filteredThreadItems.map((item, index) =>
            index === 0 && swarmItems.length > 0 ? { ...item, separatorBefore: true } : item,
          )
        : [
            {
              id: "swarm:copy-thread-id",
              label: gt`Copy thread ID`,
              icon: "copy",
              separatorBefore: swarmItems.length > 0,
            },
          ];

    const clicked = await settlePromise(() =>
      api.contextMenu.show([...swarmItems, ...threadItems], request.position, request.source),
    );
    if (clicked._tag === "Failure" || clicked.value === null) {
      onDone(request.id);
      return;
    }

    const action = clicked.value;
    switch (action) {
      case "swarm:open-panel":
        if (linked !== null) {
          linked.open("panel");
        } else if (isCoordinator) {
          useRightPanelStore.getState().openCoordinatorChat(threadRef);
        } else {
          openSideThread({
            threadRef: memberRef,
            panelRef: threadRef,
            intent: "panel",
            navigate: (target) =>
              void navigate({
                to: "/$environmentId/$threadId",
                params: buildThreadRouteParams(target),
              }),
          });
        }
        break;
      case "swarm:open-main":
        if (linked !== null) {
          linked.open("main");
        } else if (isCoordinator) {
          useSwarmViewStore.getState().setMainView(threadRef, "chat");
          const panel = useRightPanelStore.getState();
          panel.closeCoordinatorChat(threadRef);
          panel.setMaximized(threadRef, false);
          if (sheet) panel.close(threadRef);
          requestWorkspaceContentFocus(view.document);
        } else {
          void navigate({
            to: "/$environmentId/$threadId",
            params: buildThreadRouteParams(memberRef),
          });
        }
        break;
      case "swarm:mention":
        useSwarmViewStore
          .getState()
          .requestComposerInsert(swarmDraftKey(threadRef, details.swarm.swarmId), {
            text: `@${member.name} `,
          });
        break;
      case "swarm:interrupt": {
        const result = await interruptTurn({
          environmentId: memberRef.environmentId,
          input: { threadId: memberRef.threadId },
        });
        if (result._tag === "Failure" && !isAtomCommandInterrupted(result)) {
          toastManager.add(
            stackedThreadToast({
              type: "error",
              title: gt`Failed to interrupt thread`,
              description:
                thrownErrorMessage(squashAtomCommandFailure(result), m) ??
                m(msg("An error occurred.")),
            }),
          );
        }
        break;
      }
      case "swarm:kill":
        if (peer) onKillPeer(peer.name);
        break;
      case "swarm:end":
        onEndSwarm();
        break;
      case "swarm:unsettle":
        onUnsettleSwarm();
        break;
      case "swarm:copy-thread-id": {
        const copied = await settlePromise(() => writeTextToClipboard(memberRef.threadId));
        if (copied._tag === "Failure") {
          toastManager.add(
            stackedThreadToast({
              type: "error",
              title: gt`Failed to copy thread ID`,
              description:
                thrownErrorMessage(squashAtomCommandFailure(copied), m) ??
                m(msg("An error occurred.")),
            }),
          );
        }
        break;
      }
      default:
        if (threadMenu) {
          await threadMenu.run(action);
        }
        break;
    }

    onDone(request.id);
  });

  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- opens the native context menu once useThreadActionMenu binds to the clicked member's threadRef
  useEffect(() => {
    if (shownRef.current) return;
    shownRef.current = true;
    void show();
  }, [show]);

  return null;
}

export function SwarmContextMenuProvider({
  threadRef,
  details,
  active,
  canPost,
  canKill,
  canEnd,
  busy,
  onKillPeer,
  onEndSwarm,
  onUnsettleSwarm,
  children,
}: {
  readonly threadRef: ScopedThreadRef;
  readonly details: SwarmDetails;
  readonly active: boolean;
  readonly canPost: boolean;
  readonly canKill: boolean;
  readonly canEnd: boolean;
  readonly busy: boolean;
  readonly onKillPeer: (name: string) => void;
  readonly onEndSwarm: () => void;
  readonly onUnsettleSwarm: () => void;
  readonly children: ReactNode;
}) {
  const gt = useGT();
  const m = useMessages();
  const navigate = useNavigate();
  const view = useOwnerWindow();
  const sheet = useRightPanelSheetLayout();
  const [request, setRequest] = useState<PendingMemberMenu | null>(null);
  const nextIdRef = useRef(1);

  const openMemberRef = (member: SwarmMenuMember) => {
    const memberRef = scopeThreadRef(member.environmentId, member.threadId);
    const isCoordinator =
      memberRef.environmentId === threadRef.environmentId &&
      memberRef.threadId === threadRef.threadId;
    if (isCoordinator) {
      if (useSwarmViewStore.getState().getMainView(threadRef) === "swarm") {
        useRightPanelStore.getState().openCoordinatorChat(threadRef);
      } else {
        const panel = useRightPanelStore.getState();
        panel.setMaximized(threadRef, false);
        if (sheet) panel.close(threadRef);
        requestWorkspaceContentFocus(view.document);
      }
      return;
    }
    if (memberRef.environmentId !== threadRef.environmentId) {
      const presentations = appAtomRegistry.get(environmentPresentations.presentationsAtom);
      const own = presentations.get(memberRef.environmentId);
      const mode = resolveLinkedThreadOpen({
        environmentId: memberRef.environmentId,
        viaEnvironmentId: threadRef.environmentId,
        own: own === undefined ? undefined : { connected: own.connection.phase === "connected" },
        linked: true,
      });
      if (mode === "direct") {
        void navigate({
          to: "/$environmentId/$threadId",
          params: buildThreadRouteParams(memberRef),
        });
      } else {
        openLinkedThreadRead({
          panelRef: threadRef,
          target: {
            viaEnvironmentId: threadRef.environmentId,
            environmentId: memberRef.environmentId,
            threadId: memberRef.threadId,
            label: own?.entry.target.label ?? member.name,
            title: member.name,
          },
          intent: "panel",
          navigate,
        });
      }
      return;
    }
    openSideThread({
      threadRef: memberRef,
      panelRef: threadRef,
      intent: "panel",
      navigate: (target) =>
        void navigate({
          to: "/$environmentId/$threadId",
          params: buildThreadRouteParams(target),
        }),
    });
  };

  const copyText = async (value: string, failureTitle: string) => {
    const result = await settlePromise(() => writeTextToClipboard(value));
    if (result._tag === "Failure") {
      toastManager.add(
        stackedThreadToast({
          type: "error",
          title: failureTitle,
          description:
            thrownErrorMessage(squashAtomCommandFailure(result), m) ?? m(msg("An error occurred.")),
        }),
      );
    }
  };

  const openMemberMenu = useStableCallback((member: SwarmMenuMember, event: MouseEvent) => {
    if (!readLocalApi()) return;
    event.preventDefault();
    event.stopPropagation();
    const id = nextIdRef.current++;
    setRequest({
      id,
      member,
      position: { x: event.clientX, y: event.clientY },
      source: contextMenuSourceOf(event),
    });
  });

  const openMessageMenu = useStableCallback((message: SwarmMessage, event: MouseEvent) => {
    const api = readLocalApi();
    if (!api || isInteractiveTarget(event.target) || hasTextSelection(event)) return;
    event.preventDefault();
    event.stopPropagation();

    const failure = message.kind === "error" ? swarmFailure(message) : null;
    const author = failure?.name ?? message.author;
    const member = swarmMember(details, threadRef.environmentId, author);
    const liveMembers = [
      SWARM_COORDINATOR,
      ...details.peers.filter((peer) => peer.state !== "killed").map((peer) => peer.name),
    ];
    const recipients = swarmRecipients(message);
    const recipientPool = recipients.includes(SWARM_EVERYONE) ? liveMembers : recipients;
    const hasOtherLiveRecipients = recipientPool.some(
      (name) => name !== author && name !== SWARM_USER && liveMembers.includes(name),
    );
    const replyText = formatSwarmReplyPrefix({
      author,
      recipients,
      liveMembers,
      mode: "author",
    });
    const replyAllText = formatSwarmReplyPrefix({
      author,
      recipients,
      liveMembers,
      mode: "all",
    });
    const quoteSource = failure?.error ?? message.text;
    const quoteText = formatSwarmReplyPrefix({
      author,
      recipients,
      liveMembers,
      mode: "author",
      quote: quoteSource,
    });
    const draftKey = swarmDraftKey(threadRef, details.swarm.swarmId);

    const items: ContextMenuItem<MessageMenuActionId>[] = [];
    if (canPost && author !== SWARM_USER && replyText.trim().length > 0) {
      items.push({ id: "reply", label: gt`Reply`, icon: "reply" });
    }
    if (canPost && hasOtherLiveRecipients) {
      items.push({ id: "reply-all", label: gt`Reply to all`, icon: "reply-all" });
    }
    if (canPost && quoteSource.trim().length > 0) {
      items.push({ id: "quote", label: gt`Quote message`, icon: "quote" });
    }
    if (member !== null) {
      items.push({
        id: "open-author",
        label: gt`Open ${{ name: author }}'s chat`,
        icon: "message-square",
        separatorBefore: items.length > 0,
      });
    }
    const copySectionStart = items.length > 0;
    if (message.text.trim().length > 0) {
      items.push({
        id: "copy-message",
        label: gt`Copy message`,
        icon: "copy",
        separatorBefore: copySectionStart,
      });
    }
    if (member !== null) {
      items.push({
        id: "copy-thread-id",
        label: gt`Copy thread ID`,
        icon: "copy",
        separatorBefore: copySectionStart && message.text.trim().length === 0,
      });
    }
    if (items.length === 0) return;

    const position = { x: event.clientX, y: event.clientY };
    const source = contextMenuSourceOf(event);
    void settlePromise(() => api.contextMenu.show(items, position, source)).then((clicked) => {
      if (clicked._tag === "Failure" || clicked.value === null) return;
      switch (clicked.value) {
        case "reply":
          useSwarmViewStore.getState().requestComposerInsert(draftKey, { text: replyText });
          return;
        case "reply-all":
          useSwarmViewStore.getState().requestComposerInsert(draftKey, { text: replyAllText });
          return;
        case "quote":
          useSwarmViewStore
            .getState()
            .requestComposerInsert(draftKey, { text: quoteText, prepend: true });
          return;
        case "open-author":
          if (member !== null) openMemberRef(member);
          return;
        case "copy-message":
          void copyText(message.text, gt`Failed to copy message`);
          return;
        case "copy-thread-id":
          if (member !== null) void copyText(member.threadId, gt`Failed to copy thread ID`);
          return;
      }
    });
  });

  const openEventMenu = useStableCallback((message: SwarmMessage, event: MouseEvent) => {
    const api = readLocalApi();
    if (!api || isInteractiveTarget(event.target) || hasTextSelection(event)) return;
    event.preventDefault();
    event.stopPropagation();

    const parsed = swarmEvent(message);
    const named =
      parsed.type === "joined" || parsed.type === "stopped"
        ? parsed.name
        : parsed.type === "quiet"
          ? (parsed.name ?? SWARM_COORDINATOR)
          : null;
    const member = named === null ? null : swarmMember(details, threadRef.environmentId, named);

    const items: ContextMenuItem<MessageMenuActionId>[] = [];
    if (member !== null) {
      items.push({
        id: "open-author",
        label: gt`Open ${{ name: member.name }}'s chat`,
        icon: "message-square",
      });
    }
    if (message.text.trim().length > 0) {
      items.push({
        id: "copy-message",
        label: gt`Copy message`,
        icon: "copy",
        separatorBefore: items.length > 0,
      });
    }
    if (member !== null) {
      items.push({
        id: "copy-thread-id",
        label: gt`Copy thread ID`,
        icon: "copy",
      });
    }
    if (items.length === 0) return;

    const position = { x: event.clientX, y: event.clientY };
    const source = contextMenuSourceOf(event);
    void settlePromise(() => api.contextMenu.show(items, position, source)).then((clicked) => {
      if (clicked._tag === "Failure" || clicked.value === null) return;
      switch (clicked.value) {
        case "open-author":
          if (member !== null) openMemberRef(member);
          return;
        case "copy-message":
          void copyText(message.text, gt`Failed to copy message`);
          return;
        case "copy-thread-id":
          if (member !== null) void copyText(member.threadId, gt`Failed to copy thread ID`);
          return;
      }
    });
  });

  const handleDone = useStableCallback((id: number) => {
    setRequest((current) => (current?.id === id ? null : current));
  });

  const value: SwarmContextMenuValue = {
    openMemberMenu,
    openMessageMenu,
    openEventMenu,
  };

  return createElement(
    SwarmContextMenuContext,
    { value },
    children,
    request
      ? createElement(SwarmMemberMenuHost, {
          key: `${request.id}:${scopedThreadKey(threadRef)}`,
          request,
          threadRef,
          details,
          active,
          canPost,
          canKill,
          canEnd,
          busy,
          onKillPeer,
          onEndSwarm,
          onUnsettleSwarm,
          onDone: handleDone,
        })
      : null,
  );
}
