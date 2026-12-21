import { expect, it } from "@effect/vitest";
import * as Effect from "effect/Effect";
import * as Schema from "effect/Schema";
import { advertisedJsonSchema } from "../../advertisedJsonSchema.ts";
import * as Exposure from "../../McpToolExposure.ts";
import { OrchestratorSwarmToolkit } from "./tools.ts";
const tools = OrchestratorSwarmToolkit.tools;
const decode = Schema.decodeUnknownOption(tools.swarm_manage.parametersSchema);
it("accepts explicit routes and rejects unsafe or reserved roster names", () => {
  for (const name of ["user", "coordinator", "everyone", "UPPER", "a.b", "x".repeat(25), ""])
    expect(decode({ action: "add", name })._tag).toBe("None");
  expect(
    decode({
      action: "add",
      name: "worker-1_x",
      target: {
        providerInstanceId: "second",
        model: "model",
        options: { effort: "high" },
        environmentId: "remote",
      },
    }),
  ).toMatchObject({
    _tag: "Some",
    value: { target: { options: [{ id: "effort", value: "high" }] } },
  });
  expect(decode({ action: "configure", stallTimeoutSeconds: 0 })._tag).toBe("Some");
  expect(decode({ action: "create", stallTimeoutSeconds: -1 })._tag).toBe("None");
});
it.effect("offers the three schemas through search with no direct registration", () =>
  Effect.gen(function* () {
    const entries = Object.values(tools).map((tool) => ({
      name: tool.name,
      description: tool.description ?? "",
      inputSchema: advertisedJsonSchema(tool),
    }));
    const exposure = Exposure.make(
      () => entries,
      () => Effect.void,
    );
    for (const tool of entries) {
      expect(exposure.isListed("fresh", tool.name)).toBe(false);
      expect(exposure.isListed("fixed", tool.name, "deferred-proxy")).toBe(false);
    }
    const matches = yield* exposure.search("fixed", "swarm_*", { mode: "deferred-proxy" });
    expect(matches.map((t) => t.name).sort()).toEqual(["swarm_manage", "swarm_post", "swarm_read"]);
    for (const entry of matches)
      expect(entry.inputSchema).toMatchObject({
        type: "object",
        properties: { swarmId: { type: "string" } },
      });
    yield* exposure.search("dynamic", "swarm_read");
    expect(exposure.isListed("dynamic", "swarm_read")).toBe(true);
    expect(exposure.isListed("fresh", "swarm_read")).toBe(false);
  }),
);
