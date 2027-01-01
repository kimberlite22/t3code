import { OrchestratorMcpFailure } from "@t3tools/contracts/orchestratorMcp";
import * as Effect from "effect/Effect";

import * as McpToolAccess from "../../McpToolAccess.ts";
import { dispatchFailure, newCommandId, readCaller, unavailable } from "../../threadAccess.ts";
import { MessageToolkit } from "./tools.ts";

const handlers = {
  send_to_user: McpToolAccess.actsAsCaller((input) =>
    Effect.succeed({
      sentMessage: input.message,
      message: "Shown to the user. Don't repeat it.",
    }),
  ),
  notify_user: McpToolAccess.actsAsCaller((input) =>
    Effect.gen(function* () {
      const trimmed = input.message.trim();
      if (trimmed.length === 0) {
        return yield* new OrchestratorMcpFailure({
          code: "invalid_request",
          message: "Message must not be empty.",
        });
      }
      const { scope, threads } = yield* readCaller();
      if (scope.thread === undefined) return yield* unavailable();
      const result = yield* threads
        .notifyUser({
          threadId: scope.thread.threadId,
          commandId: yield* newCommandId(),
          message: trimmed,
        })
        .pipe(Effect.mapError(dispatchFailure));
      return {
        messageId: result.messageId,
        notifiedAt: result.notifiedAt,
        message: "Posted in the thread and notified the user.",
      };
    }),
  ),
} satisfies McpToolAccess.Handlers<typeof MessageToolkit.tools>;

export const layer = McpToolAccess.toLayer(MessageToolkit, handlers);
