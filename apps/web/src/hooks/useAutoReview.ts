import { autoReviewMessage, keepReviewsOn } from "@t3tools/client-runtime/agent-review";
import { thrownErrorMessage } from "@t3tools/client-runtime/errors";
import {
  isAtomCommandInterrupted,
  squashAtomCommandFailure,
} from "@t3tools/client-runtime/state/runtime";
import type { AgentReviewThread, ScopedThreadRef } from "@t3tools/contracts";
import { msg, useMessages } from "gt-react";

import { stackedThreadToast, toastManager } from "../components/ui/toast";
import { orchestrationEnvironment } from "../state/orchestration";
import { threadEnvironment } from "../state/threads";
import { useOrchestrationCommand } from "../state/use-orchestration-command";

/** Gives a thread its review setup. Resolves false when nothing changed, after saying why. */
export function useAutoReview() {
  const m = useMessages();
  const startReview = useOrchestrationCommand(orchestrationEnvironment.startAgentReview, {
    reportFailure: false,
  });
  const setReview = useOrchestrationCommand(threadEnvironment.setAgentReview, {
    reportFailure: false,
  });
  return async (
    { environmentId, threadId }: ScopedThreadRef,
    review: AgentReviewThread,
  ): Promise<boolean> => {
    const result =
      review.mode === "off"
        ? await setReview({ environmentId, input: { threadId, review } })
        : await startReview({ environmentId, input: { threadId, ...keepReviewsOn(review) } });
    if (result._tag === "Success") {
      const outcome = "startsWhenIdle" in result.value ? result.value : "off";
      toastManager.add({ type: "success", title: autoReviewMessage(outcome, m) });
      return true;
    }
    if (!isAtomCommandInterrupted(result)) {
      toastManager.add(
        stackedThreadToast({
          type: "error",
          title: m(msg("Failed to change reviews")),
          description:
            thrownErrorMessage(squashAtomCommandFailure(result), m) ?? m(msg("An error occurred.")),
        }),
      );
    }
    return false;
  };
}
