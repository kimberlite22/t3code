import {
  agentReviewActionOf,
  agentReviewStartedMessage,
} from "@t3tools/client-runtime/agent-review";
import { thrownErrorMessage } from "@t3tools/client-runtime/errors";
import {
  isAtomCommandInterrupted,
  squashAtomCommandFailure,
} from "@t3tools/client-runtime/state/runtime";
import type { ScopedThreadRef } from "@t3tools/contracts";
import { msg, useMessages } from "gt-react";

import type { ThreadActionMenuId } from "../components/threadActionMenu.logic";
import { openReviewRulesDialog } from "../components/ReviewRulesDialog";
import { stackedThreadToast, toastManager } from "../components/ui/toast";
import { orchestrationEnvironment } from "../state/orchestration";
import { threadEnvironment } from "../state/threads";
import { useOrchestrationCommand } from "../state/use-orchestration-command";

/** Runs a thread menu's review items. False for any other item. */
export function useThreadReviewAction() {
  const m = useMessages();
  const startReview = useOrchestrationCommand(orchestrationEnvironment.startAgentReview, {
    reportFailure: false,
  });
  const setReview = useOrchestrationCommand(threadEnvironment.setAgentReview, {
    reportFailure: false,
  });
  return async (
    { environmentId, threadId }: ScopedThreadRef,
    itemId: ThreadActionMenuId,
  ): Promise<boolean> => {
    const action = agentReviewActionOf(itemId);
    if (action === null) return false;
    if (action === "rules") {
      openReviewRulesDialog({ environmentId, threadId });
      return true;
    }
    const failed = (title: string, error: unknown) =>
      toastManager.add(
        stackedThreadToast({
          type: "error",
          title,
          description: thrownErrorMessage(error, m) ?? m(msg("An error occurred.")),
        }),
      );
    if (action === "now") {
      const result = await startReview({ environmentId, input: { threadId } });
      if (result._tag === "Success") {
        toastManager.add({ type: "success", title: agentReviewStartedMessage(result.value, m) });
      } else if (!isAtomCommandInterrupted(result)) {
        failed(m(msg("Review not started")), squashAtomCommandFailure(result));
      }
      return true;
    }
    const result = await setReview({
      environmentId,
      input: { threadId, mode: action === "settings" ? null : action },
    });
    if (result._tag === "Failure" && !isAtomCommandInterrupted(result)) {
      failed(m(msg("Failed to change reviews")), squashAtomCommandFailure(result));
    }
    return true;
  };
}
