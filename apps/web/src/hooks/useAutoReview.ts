import { autoReviewMessage } from "@t3tools/client-runtime/agent-review";
import { thrownErrorMessage } from "@t3tools/client-runtime/errors";
import {
  isAtomCommandInterrupted,
  squashAtomCommandFailure,
} from "@t3tools/client-runtime/state/runtime";
import type { ScopedThreadRef } from "@t3tools/contracts";
import type { AutoReviewCommand } from "@t3tools/shared/composerTrigger";
import { msg, useMessages } from "gt-react";

import { stackedThreadToast, toastManager } from "../components/ui/toast";
import { orchestrationEnvironment } from "../state/orchestration";
import { threadEnvironment } from "../state/threads";
import { useOrchestrationCommand } from "../state/use-orchestration-command";

/** Runs `/autoreview`. Resolves false when nothing changed, after saying why. */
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
    command: AutoReviewCommand,
  ): Promise<boolean> => {
    const result =
      command.mode === "off"
        ? await setReview({ environmentId, input: { threadId, mode: "off" } })
        : await startReview({
            environmentId,
            input: {
              threadId,
              keepOn: true,
              ...(command.rules === undefined ? {} : { rules: command.rules }),
            },
          });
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
