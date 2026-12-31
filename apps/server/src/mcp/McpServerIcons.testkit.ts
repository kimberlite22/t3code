import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";

import { McpServerIcons } from "./McpServerIcons.ts";

export const layer = Layer.succeed(
  McpServerIcons,
  McpServerIcons.of({ iconFor: () => Effect.undefined }),
);
