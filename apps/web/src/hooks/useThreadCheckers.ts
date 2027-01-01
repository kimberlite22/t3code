import { thrownErrorMessage } from "@t3tools/client-runtime/errors";
import {
  type CheckerCommands,
  type CheckerOutcome,
  runCheckerAction,
  setUpChecker,
  type ThreadCheckerRequest,
  threadCheckerActionOf,
} from "@t3tools/client-runtime/thread-checkers";
import type { ModelSelection } from "@t3tools/contracts/modelSelection";
import type { ScopedThreadRef } from "@t3tools/contracts/environment";
import { type M, msg, useMessages } from "gt-react";

import type { ThreadActionMenuId } from "../components/threadActionMenu.logic";
import { unsavedModelPick } from "../components/chat/useApplyThreadModelPick";
import { openThreadCheckerDialog } from "../components/ThreadCheckerDialog";
import { stackedThreadToast, toastManager } from "../components/ui/toast";
import { useComposerDraftStore } from "../composerDraftStore";
import { readThreadShell } from "../state/entities";
import { orchestrationEnvironment } from "../state/orchestration";
import { threadEnvironment } from "../state/threads";
import { useOrchestrationCommand } from "../state/use-orchestration-command";

const QUIET = { reportFailure: false };

function useCheckerCommands(): CheckerCommands {
  const startAgentReview = useOrchestrationCommand(
    orchestrationEnvironment.startAgentReview,
    QUIET,
  );
  const wingmanLook = useOrchestrationCommand(orchestrationEnvironment.wingmanLook, QUIET);
  const setAgentReview = useOrchestrationCommand(threadEnvironment.setAgentReview, QUIET);
  const setWingman = useOrchestrationCommand(threadEnvironment.setWingman, QUIET);
  return { startAgentReview, wingmanLook, setAgentReview, setWingman };
}

/** Says how it went. False when nothing changed. */
function report(outcome: CheckerOutcome, m: M): boolean {
  if (outcome.changed) {
    if (outcome.message !== null) toastManager.add({ type: "success", title: outcome.message });
  } else if (outcome.error !== undefined) {
    toastManager.add(
      stackedThreadToast({
        type: "error",
        title: outcome.title,
        description: thrownErrorMessage(outcome.error, m) ?? m(msg("An error occurred.")),
      }),
    );
  }
  return outcome.changed;
}

/** Checks a thread once or gives it its setup. Resolves false when nothing changed. */
export function useSetUpChecker() {
  const m = useMessages();
  const commands = useCheckerCommands();
  return async (
    thread: ScopedThreadRef,
    request: ThreadCheckerRequest,
    /** The composer's model pick when it is not saved on the thread yet. */
    picked?: ModelSelection,
  ): Promise<boolean> => {
    const pick = picked && {
      model: picked,
      release: () => {
        if (unsavedModelPick(thread) !== picked) return false;
        useComposerDraftStore.getState().releaseModelSelection(thread, picked);
        return true;
      },
      restore: () => useComposerDraftStore.getState().restoreModelSelection(thread, picked),
    };
    const outcome = await setUpChecker(commands, thread, request, m, pick);
    if (outcome.changed && outcome.agentModel !== undefined) {
      // The pick checks the agent now, so new threads go back to the agent's model.
      useComposerDraftStore.getState().setStickyModelSelection(outcome.agentModel);
    }
    return report(outcome, m);
  };
}

/** Runs a thread menu's review and Wingman items. False for any other item. */
export function useThreadCheckerAction() {
  const m = useMessages();
  const commands = useCheckerCommands();
  return async (thread: ScopedThreadRef, itemId: ThreadActionMenuId): Promise<boolean> => {
    const chosen = threadCheckerActionOf(itemId);
    if (chosen === null) return false;
    const { checker, action } = chosen;
    if (action === "customize") {
      openThreadCheckerDialog(thread, checker);
      return true;
    }
    const shell = readThreadShell(thread) ?? undefined;
    report(await runCheckerAction(commands, thread, { checker, action }, shell, m), m);
    return true;
  };
}
