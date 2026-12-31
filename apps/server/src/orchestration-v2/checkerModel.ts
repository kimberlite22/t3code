import type { ModelSelection, ServerProvider } from "@t3tools/contracts";

export const modelName = (
  catalog: ReadonlyArray<ServerProvider>,
  { instanceId, model }: ModelSelection,
): string =>
  catalog
    .find((provider) => provider.instanceId === instanceId)
    ?.models.find(({ slug }) => slug === model)?.name ?? model;

/**
 * The composer's pick, when it is another model than the agent runs on. Then it is meant for who
 * checks the agent, and the agent keeps its own.
 */
export const pickedForChecker = (
  agent: ModelSelection | undefined,
  pick: ModelSelection,
): ModelSelection | undefined =>
  agent !== undefined && pick.model !== agent.model ? pick : undefined;
