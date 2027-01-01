import type { ProviderInstanceId } from "@t3tools/contracts/providerInstance";
import type { ThreadId } from "@t3tools/contracts/baseSchemas";
import * as McpProviderSessions from "@t3tools/provider-core/server/McpProviderSessions";
import { isSkillDisabled } from "@t3tools/shared/agentTools";
import {
  SKILL_MENTION_PATTERN,
  SKILL_TRAILING_BOUNDARY,
} from "@t3tools/shared/composerInlineTokens";
import { SCRIPT_PUNCTUATION } from "@t3tools/shared/markdownLinks";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Option from "effect/Option";

import * as ProviderRegistry from "../provider/ProviderRegistry.ts";
import * as SharedSkills from "../provider/SharedSkills.ts";

/** These put the file of a picked skill they list in the prompt; the others only pass its name on. */
const LOADS_OWN_SKILLS: ReadonlySet<string> = new Set([
  "acpRegistry",
  "claudeAgent",
  "codex",
  "cursor",
  "opencode",
  "pi",
]);

/**
 * Goal commands on these drivers pass the whole text as the goal condition, so reference skills
 * by path instead of inlining their full body.
 */
const GOAL_SKILL_PATH_REFERENCE_DRIVERS: ReadonlySet<string> = new Set(["claudeAgent", "opencode"]);

/** A slash skill opening a `/goal` objective, such as `/goal /orchestrate ...`. */
const GOAL_LEADING_SLASH_SKILL_PATTERN = new RegExp(
  `^\\/([a-zA-Z0-9][a-zA-Z0-9_-]*(?::[a-zA-Z0-9_-]+)*)${SKILL_TRAILING_BOUNDARY}`,
  "u",
);

/** Candidate mid-sentence `/skill` mentions; filtered against known skills before loading. */
const SLASH_SKILL_CANDIDATE_PATTERN = new RegExp(
  `(?:^|\\s|${SCRIPT_PUNCTUATION.source})[*~]*\\/([a-zA-Z0-9][a-zA-Z0-9_-]*(?::[a-zA-Z0-9_-]+)*)${SKILL_TRAILING_BOUNDARY}`,
  "gu",
);

/** Services are optional so the orchestration core keeps running without providers in tests. */
export const makePickedSkillText = Effect.gen(function* () {
  const fileSystem = yield* Effect.serviceOption(FileSystem.FileSystem);
  const registry = yield* Effect.serviceOption(ProviderRegistry.ProviderRegistry);
  const sessions = yield* Effect.serviceOption(McpProviderSessions.McpProviderSessions);
  const sharedSkills = yield* Effect.serviceOption(SharedSkills.SharedSkills);

  /**
   * Appends skills `text` names that the provider will not load (shared skills, colliding Codex
   * names, earlier Claude skills, and `/goal` skills: path-referenced on Claude/OpenCode).
   */
  return Effect.fn("pickedSkillText")(function* (input: {
    readonly threadId: ThreadId;
    readonly instanceId: ProviderInstanceId;
    readonly cwd: string | null;
    readonly text: string;
    readonly inlineGoalSkills?: boolean;
  }) {
    const { cwd, instanceId } = input;
    const inlineGoalSkills = input.inlineGoalSkills === true;
    const leadingSlash = inlineGoalSkills
      ? GOAL_LEADING_SLASH_SKILL_PATTERN.exec(input.text.trimStart())?.[1]
      : undefined;
    const dollarNames = [...input.text.matchAll(SKILL_MENTION_PATTERN)].flatMap(
      (match) => match[2] ?? [],
    );
    const slashCandidates = [...input.text.matchAll(SLASH_SKILL_CANDIDATE_PATTERN)].flatMap(
      (match) => match[1] ?? [],
    );
    if (
      (leadingSlash === undefined && dollarNames.length === 0 && slashCandidates.length === 0) ||
      cwd === null ||
      Option.isNone(registry) ||
      Option.isNone(fileSystem)
    ) {
      return "";
    }
    const providers = yield* registry.value.refreshWorkspaceSnapshot({ instanceId, cwd });
    const provider = providers.find((candidate) => candidate.instanceId === instanceId);
    const own = (
      provider?.workspaceSnapshots?.find((snapshot) => snapshot.cwd === cwd)?.skills ??
      provider?.skills ??
      []
    ).filter((skill) => skill.shared === undefined);
    // Not read from the snapshot: a starting session may publish its own list at any moment.
    const shared = Option.isNone(sharedSkills) ? [] : yield* sharedSkills.value.list(cwd);
    const knownNames = new Set([...own, ...shared].map((skill) => skill.name));
    const names = [
      ...(leadingSlash === undefined ? [] : [leadingSlash]),
      ...dollarNames,
      ...slashCandidates.filter((name) => knownNames.has(name)),
    ];
    if (names.length === 0) return "";
    const explicitDollarNames = new Set(dollarNames);
    const lastOwn = dollarNames.findLast((name) => own.some((skill) => skill.name === name));
    const disabled = Option.isNone(sessions)
      ? []
      : ((yield* sessions.value.read(input.threadId))?.tools?.disabledSkills ?? []);
    const files = yield* Effect.forEach(new Set(names), (name) => {
      const matches = own.filter((skill) => skill.name === name);
      const skill = matches[0] ?? shared.find((candidate) => candidate.name === name);
      const loaded =
        !inlineGoalSkills &&
        explicitDollarNames.has(name) &&
        matches.length === 1 &&
        LOADS_OWN_SKILLS.has(provider?.driver ?? "") &&
        (provider?.driver !== "claudeAgent" || name === lastOwn);
      if (!skill?.enabled || loaded || isSkillDisabled(disabled, name)) {
        return Effect.succeed("");
      }
      if (inlineGoalSkills && GOAL_SKILL_PATH_REFERENCE_DRIVERS.has(provider?.driver ?? "")) {
        return Effect.succeed(
          `\n\n[The user invoked /${name}. Follow the instructions at: ${skill.path}]`,
        );
      }
      return fileSystem.value.readFileString(skill.path).pipe(
        Effect.catch((error) =>
          Effect.logWarning("Could not read a picked skill.", { path: skill.path, error }).pipe(
            Effect.as("This skill file could not be read."),
          ),
        ),
        // The shape Codex gives its own skills.
        Effect.map(
          (contents) =>
            `\n\n<skill>\n<name>${name}</name>\n<path>${skill.path}</path>\n${contents.trim()}\n</skill>`,
        ),
      );
    });
    return files.join("");
  });
});
