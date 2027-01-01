import { assert } from "@effect/vitest";
import type { ProviderReplayTranscript } from "@t3tools/contracts/orchestrationV2";

import type { OrchestratorV2ScenarioResult } from "../../OrchestratorScenario.ts";
import {
  assertBaseProjection,
  assertProviderNativeSubagentRootTurns,
  assertSemanticProjectionIntegrity,
  assertUserMessagesInclude,
  assistantTexts,
  OPENCODE2_NESTED_BACKGROUND_PROMPT,
  projectionFor,
} from "../shared.ts";

export function assertOpenCode2NestedBackgroundOutput(
  result: OrchestratorV2ScenarioResult,
  transcript: ProviderReplayTranscript,
) {
  assertBaseProjection({ result, transcript, runCount: 1, runStatuses: ["completed"] });
  const projection = projectionFor(result, transcript.scenario);
  assertSemanticProjectionIntegrity(projection);
  assertProviderNativeSubagentRootTurns(result);
  assertUserMessagesInclude(projection, [OPENCODE2_NESTED_BACKGROUND_PROMPT]);
  assert.deepEqual(assistantTexts(projection.turnItems), ["ROOT_OK"]);

  const [middle] = projection.subagents;
  assert.lengthOf(projection.subagents, 1);
  assert.deepInclude(middle, { status: "completed", result: "MIDDLE_OK" });
  const middleThread = result.projections.get(middle!.childThreadId!);
  assert.isDefined(middleThread);
  assert.lengthOf(middleThread.subagents, 1);
  const grandchild = middleThread.subagents[0]!;
  assert.deepInclude(grandchild, { status: "completed", result: "GRANDCHILD_OK" });
  const grandchildThread = result.projections.get(grandchild.childThreadId!);
  assert.isDefined(grandchildThread);
  assert.deepEqual(assistantTexts(grandchildThread.turnItems), ["GRANDCHILD_OK"]);
  assert.deepEqual(assistantTexts(middleThread.turnItems), ["MIDDLE_OK", "GRANDCHILD_OK"]);

  const indexOf = (predicate: (event: (typeof result.domainEvents)[number]) => boolean) =>
    result.domainEvents.findIndex(predicate);
  const rootTurnEnded = indexOf(
    (event) =>
      event.type === "run.updated" &&
      event.payload.id === projection.runs[0]?.id &&
      event.payload.status === "completed",
  );
  const grandchildDone = indexOf(
    (event) =>
      event.type === "subagent.updated" &&
      event.payload.id === grandchild.id &&
      event.payload.status === "completed",
  );
  // Capture starts at turn end while the provider keeps streaming nested work.
  const runCaptured = indexOf(
    (event) =>
      event.type === "run.updated" &&
      event.payload.id === projection.runs[0]?.id &&
      event.payload.checkpointId !== null,
  );
  assert.isAtLeast(rootTurnEnded, 0);
  assert.isAbove(grandchildDone, rootTurnEnded, "the thread's turn ends before the grandchild");
  assert.isAbove(runCaptured, rootTurnEnded, "the checkpoint follows the completed root turn");

  const roster = result.domainEvents.flatMap((event, index) =>
    event.type === "provider-thread.updated" &&
    event.payload.id === projection.runs[0]?.providerThreadId
      ? [
          {
            index,
            pending:
              event.payload.pendingBackgroundTasks?.some(
                (task) =>
                  task.kind === "subagent" && task.childThreadId === grandchildThread.thread.id,
              ) ?? false,
          },
        ]
      : [],
  );
  assert.isTrue(
    roster.findLast((update) => update.index < rootTurnEnded)?.pending,
    "the root still tracks the grandchild when its turn ends",
  );
  const cleared = roster.find((update) => update.index > rootTurnEnded && !update.pending);
  assert.isDefined(cleared);
  assert.isAbove(cleared.index, grandchildDone, "the grandchild stays listed until it finishes");

  const shell = result.shellSnapshot.threads.find((thread) => thread.id === projection.thread.id);
  assert.isDefined(shell);
  assert.deepEqual(shell.pendingBackgroundTasks ?? [], []);
}
