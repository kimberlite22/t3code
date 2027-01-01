import type { ScopedThreadRef } from "@t3tools/contracts/environment";
import { T, useGT } from "gt-react";
import { NetworkIcon } from "lucide-react";

import { useRightPanelSheetLayout } from "../../hooks/useRightPanelSheetLayout";
import { showSwarmMainView } from "../../rightPanelStore";
import { useThreadSwarm } from "../../state/swarmAgents";
import { ThreadDetailsControl } from "./ThreadDetailsControl";
import { ThreadDetailsSection } from "./ThreadDetailsSection";
import {
  THREAD_DETAILS_PANEL_ICON_CLASS,
  THREAD_DETAILS_PANEL_LABEL_CLASS,
} from "./threadDetailsPanelStyles";

/** Shows the swarm this thread coordinates. Hidden while it coordinates none. */
export function ThreadDetailsSwarm({ threadRef }: { threadRef: ScopedThreadRef }) {
  const gt = useGT();
  const swarm = useThreadSwarm(threadRef);
  const sheet = useRightPanelSheetLayout();
  if (!swarm.available) return null;
  const status =
    swarm.status === "approval"
      ? gt`Needs your approval`
      : swarm.status === "user_input"
        ? gt`Needs your answer`
        : swarm.status === "running"
          ? gt({ context: "agent status" })`Working`
          : swarm.activeSwarmId === null
            ? gt({ context: "swarm status" })`Settled`
            : gt({ context: "agent status" })`Idle`;
  return (
    <ThreadDetailsSection
      headingId="thread-details-swarm-heading"
      title={gt`Swarm`}
      showHeading={false}
    >
      <ThreadDetailsControl
        size="xs"
        variant="ghost"
        onClick={() => showSwarmMainView(threadRef, sheet)}
      >
        <NetworkIcon className={THREAD_DETAILS_PANEL_ICON_CLASS} aria-hidden />
        <span className={THREAD_DETAILS_PANEL_LABEL_CLASS}>
          <T>Swarm</T>
        </span>
        <span className="ms-auto text-xs font-normal text-muted-foreground">{status}</span>
      </ThreadDetailsControl>
    </ThreadDetailsSection>
  );
}
