import {
  resolveSideThreadOpenTarget,
  type SideThreadOpenIntent,
} from "@t3tools/client-runtime/side-thread";
import type { ScopedThreadRef } from "@t3tools/contracts/environment";
import type { SwarmPeer } from "@t3tools/contracts/swarm";
import { useNavigate } from "@tanstack/react-router";
import { useGT } from "gt-react";
import type { ComponentProps } from "react";
import { flushSync } from "react-dom";

import { getClientSettings } from "~/hooks/useSettings";
import { useRightPanelSheetLayout } from "~/hooks/useRightPanelSheetLayout";
import { useSideThreadTrigger } from "~/hooks/useSideThreadTrigger";
import { useOwnerWindow } from "~/lib/ownerWindow";
import { openSideThread } from "~/lib/sideChatPane";
import { cn } from "~/lib/utils";
import { requestWorkspaceContentFocus } from "~/lib/workspaceFocus";
import { useRightPanelStore } from "~/rightPanelStore";
import { useLinkedThreadOpener } from "~/state/linkedThreadView";
import { useSwarmMainView, useSwarmViewStore } from "~/state/swarmViewStore";
import { buildThreadRouteParams } from "~/threadRoutes";

/**
 * Whatever stands for an agent, as the button that opens its chat: a tab beside the swarm in
 * `panelRef`'s panel, unless the click or the setting asks for the main view. The coordinator's chat
 * is the one the panel belongs to: it opens beside its swarm, or takes the swarm's place. Where it
 * already is the main view, it comes out from under the panel and takes the focus.
 */
export function SwarmAgentTrigger({
  panelRef,
  peer,
  inline = false,
  className,
  onContextMenu,
  ...props
}: ComponentProps<"button"> & {
  panelRef: ScopedThreadRef;
  /** Replaces the menu that only names the two places the chat can open. */
  onContextMenu?: ComponentProps<"button">["onContextMenu"];
  /** Reads as a link in a line of text. */
  inline?: boolean;
  peer: Pick<SwarmPeer, "name" | "environmentId" | "threadId">;
}) {
  const gt = useGT();
  const navigate = useNavigate();
  const trigger = useSideThreadTrigger();
  const view = useOwnerWindow();
  const sheet = useRightPanelSheetLayout();
  const { name, environmentId, threadId } = peer;
  const isOwnChat = environmentId === panelRef.environmentId && threadId === panelRef.threadId;
  const swarmIsMainView = useSwarmMainView(panelRef) === "swarm";
  const linked = useLinkedThreadOpener(
    panelRef,
    environmentId === panelRef.environmentId ? undefined : { environmentId, threadId, label: name },
    name,
  );
  const open = (intent: SideThreadOpenIntent) => {
    if (linked !== null) {
      linked.open(intent);
      return;
    }
    if (isOwnChat && swarmIsMainView) {
      const target = resolveSideThreadOpenTarget({
        preference: getClientSettings().sideThreadOpenTarget,
        intent,
        panelAvailable: true,
      });
      if (target === "panel") {
        useRightPanelStore.getState().openCoordinatorChat(panelRef);
        return;
      }
      // Focus goes to the chat's composer, so it has to be there first.
      flushSync(() => useSwarmViewStore.getState().setMainView(panelRef, "chat"));
      requestWorkspaceContentFocus(view.document);
      return;
    }
    if (isOwnChat) {
      const panel = useRightPanelStore.getState();
      panel.setMaximized(panelRef, false);
      if (sheet) panel.close(panelRef);
      requestWorkspaceContentFocus(view.document);
    }
    openSideThread({
      threadRef: { environmentId, threadId },
      panelRef,
      intent,
      navigate: (threadRef) =>
        void navigate({
          to: "/$environmentId/$threadId",
          params: buildThreadRouteParams(threadRef),
        }),
    });
  };
  return (
    <button
      type="button"
      aria-label={gt`Open ${{ name }}'s chat`}
      {...props}
      {...trigger(open, { panel: !isOwnChat || swarmIsMainView })}
      {...(onContextMenu ? { onContextMenu } : {})}
      className={cn(
        "cursor-pointer outline-none focus-visible:ring-2 focus-visible:ring-ring focus-visible:ring-inset",
        inline && "rounded-sm text-start select-text hover:underline",
        className,
      )}
    />
  );
}
