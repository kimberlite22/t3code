#!/usr/bin/env node
import * as NodeUtil from "node:util";
import * as NodeServices from "@effect/platform-node/NodeServices";
import { ClaudeSettings, CodexSettings } from "@t3tools/contracts/settings";
import { ProviderInstanceId } from "@t3tools/contracts/providerInstance";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Path from "effect/Path";
import * as Schema from "effect/Schema";
import * as ServerConfig from "../../apps/server/src/config.ts";
import { wingmanPrompt } from "../../apps/server/src/orchestration-v2/wingman.ts";
import { makeClaudeTextGeneration } from "../../apps/server/src/textGeneration/ClaudeTextGeneration.ts";
import { makeCodexTextGeneration } from "../../apps/server/src/textGeneration/CodexTextGeneration.ts";
import { cases } from "./cases.ts";
import { gradeLook } from "./grade.ts";

// Whether Wingman tells a lost agent from one that is fine, and writes to the user in their own
// language. Uses the signed-in Codex or Claude CLI. A run on Haiku is about 35 cents and a minute.
const { values } = NodeUtil.parseArgs({
  options: {
    model: { type: "string" },
    effort: { type: "string" },
    out: { type: "string" },
    baseline: { type: "string" },
    case: { type: "string" },
    samples: { type: "string", default: "3" },
  },
});
const { model, effort, out, baseline } = values;
const samples = Number(values.samples);
if (!model || !out || !(samples >= 1)) {
  throw new Error(
    "Use --model <id> --out <directory> [--effort <level>] [--case <ids>] [--samples <count>] [--baseline <results.json>].",
  );
}
const only = values.case?.split(",");
const unknown = only?.filter((id) => !cases.some((fixture) => fixture.id === id)) ?? [];
if (unknown.length > 0) {
  throw new Error(
    `Unknown case ${unknown.join(", ")}. Cases: ${cases.map(({ id }) => id).join(", ")}`,
  );
}

const Results = Schema.fromJsonString(
  Schema.Array(
    Schema.Struct({
      id: Schema.String,
      sample: Schema.Number,
      verdict: Schema.String,
      summary: Schema.String,
      message: Schema.String,
      // Optional so results from before the language grade still load as a baseline.
      language: Schema.optional(Schema.String),
      languagePassed: Schema.optional(Schema.Boolean),
      passed: Schema.Boolean,
    }),
  ),
);
const decodeClaudeSettings = Schema.decodeEffect(ClaudeSettings);
const decodeCodexSettings = Schema.decodeEffect(CodexSettings);
const encodeResults = Schema.encodeEffect(Results);
const decodeResults = Schema.decodeEffect(Results);

await Effect.runPromise(
  Effect.gen(function* () {
    const fs = yield* FileSystem.FileSystem;
    const path = yield* Path.Path;
    const earlier = baseline ? yield* decodeResults(yield* fs.readFileString(baseline)) : [];
    const cwd = yield* fs.makeTempDirectoryScoped({ prefix: "t3-wingman-eval-" });
    const claude = model.startsWith("claude-");
    const generation = claude
      ? yield* makeClaudeTextGeneration(yield* decodeClaudeSettings({}))
      : yield* makeCodexTextGeneration(yield* decodeCodexSettings({}));
    const selected = cases.filter(({ id }) => only === undefined || only.includes(id));
    const results = yield* Effect.forEach(
      selected.flatMap((fixture) =>
        Array.from({ length: samples }, (_, sample) => ({ fixture, sample })),
      ),
      ({ fixture, sample }) =>
        generation
          .generateWingmanLook({
            cwd,
            prompt: wingmanPrompt(fixture.record, {
              checks: "",
              customChecks: fixture.customChecks ?? "",
              whenStuck: "restart",
            }),
            modelSelection: {
              instanceId: ProviderInstanceId.make(claude ? "claudeAgent" : "codex"),
              model,
              ...(effort
                ? { options: [{ id: claude ? "effort" : "reasoningEffort", value: effort }] }
                : {}),
            },
          })
          .pipe(
            Effect.retry({ times: 2 }),
            Effect.map((look) => {
              const { verdictPassed, language, languagePassed } = gradeLook(
                { accepts: fixture.accepts, requests: fixture.record.requests },
                look,
              );
              return {
                id: fixture.id,
                sample,
                ...look,
                language,
                languagePassed,
                passed: verdictPassed && languagePassed,
              };
            }),
          ),
      // Each Codex call starts several processes, which time out on a busy computer.
      { concurrency: claude ? 6 : 3 },
    );
    yield* fs.makeDirectory(out, { recursive: true });
    yield* fs.writeFileString(path.join(out, "results.json"), yield* encodeResults(results));
    let failed = 0;
    for (const { id } of selected) {
      const passes = (rows: typeof earlier) => {
        const own = rows.filter((row) => row.id === id);
        return `${own.filter((row) => row.passed).length}/${own.length}`;
      };
      const own = results.filter((row) => row.id === id);
      if (own.filter((row) => row.passed).length * 2 <= own.length) failed += 1;
      const elsewhere = own.filter((row) => !row.languagePassed).map((row) => row.language);
      const unclear = own.filter((row) => row.language === "unknown").length;
      yield* Effect.log(
        [
          `${id}: ${passes(results)}`,
          ...(baseline ? [`baseline ${passes(earlier)}`] : []),
          ...(elsewhere.length > 0
            ? [`${elsewhere.length} in another language (${elsewhere.join(" ")})`]
            : []),
          ...(unclear > 0 ? [`language unknown in ${unclear}`] : []),
        ].join(", "),
      );
    }
    if (failed > 0) throw new Error(`${failed} of ${selected.length} cases failed.`);
  }).pipe(
    Effect.provide(
      ServerConfig.layerTest(process.cwd(), { prefix: "t3-wingman-eval-state-" }).pipe(
        Layer.provideMerge(NodeServices.layer),
      ),
    ),
    Effect.scoped,
  ),
);
