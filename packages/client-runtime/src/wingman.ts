import {
  DEFAULT_WINGMAN_CHECKS,
  type WingmanSettings,
  type WingmanSettingsPatch,
  type WingmanWhenStuck,
} from "@t3tools/contracts/wingman";
import { isProviderTextGenerationCapable } from "@t3tools/contracts/server";
import { mSource, msg } from "gt-i18n";

import {
  choiceMenu,
  modelMenuOptions,
  positiveIntegerRow,
  type SettingRow,
  type SettingRowsContext,
} from "./settingRows.ts";

export const WINGMAN_WHEN_STUCK: Record<WingmanWhenStuck, string> = {
  restart: msg("Restart it fresh"),
  notify: msg("Correct it and tell me"),
};

export const WINGMAN_DESCRIPTION = msg(
  "Another model looks at what an agent does while it works, and puts it back on track when it loses its way.",
);

export const WINGMAN_AGENT_DESCRIPTION = msg(
  "It reads the thread itself and can look up details, but uses several times more tokens.",
);

/** The checks as someone edits them: their own, or the built-in ones. */
export const wingmanChecksText = ({ checks }: Pick<WingmanSettings, "checks">): string =>
  checks || DEFAULT_WINGMAN_CHECKS;

/** What edited checks save as. Emptied or unchanged ones follow the built-in text again. */
export const wingmanChecksPatch = (text: string): Pick<WingmanSettings, "checks"> => ({
  checks: text.trim() === DEFAULT_WINGMAN_CHECKS ? "" : text.trim(),
});

/** The settings as rows a phone lists. */
export function wingmanRows(
  input: SettingRowsContext & { readonly wingman: WingmanSettings },
): ReadonlyArray<SettingRow<WingmanSettingsPatch>> {
  const { wingman, providers } = input;
  const m = input.resolve ?? mSource;
  const { modelSelection } = wingman;
  const usable = input.models.filter(({ selection: { instanceId, model } }) => {
    if (wingman.agent) return true;
    const provider = providers.find((candidate) => candidate.instanceId === instanceId);
    return (
      provider !== undefined &&
      isProviderTextGenerationCapable(provider) &&
      provider.models.find(({ slug }) => slug === model)?.supportsTextGeneration !== false
    );
  });
  const defaultModel = m(msg("Text generation model"));
  return [
    {
      kind: "toggle",
      id: "automatic",
      label: m(msg("Watch working agents")),
      description: m(WINGMAN_DESCRIPTION),
      value: wingman.automatic,
      patch: (automatic) => ({ automatic }),
    },
    {
      kind: "toggle",
      id: "agent",
      label: m(msg("Run as an agent")),
      description: m(WINGMAN_AGENT_DESCRIPTION),
      value: wingman.agent,
      patch: (agent) => ({ agent }),
    },
    {
      kind: "menu",
      id: "model",
      label: m(msg("Model")),
      value:
        modelSelection === null
          ? defaultModel
          : (usable.find(
              ({ selection }) =>
                selection.instanceId === modelSelection.instanceId &&
                selection.model === modelSelection.model,
            )?.label ?? m(msg("Unavailable"))),
      options: [
        {
          id: "default",
          title: defaultModel,
          group: "default",
          on: modelSelection === null,
          run: () => ({ modelSelection: null }),
        },
        ...modelMenuOptions<WingmanSettingsPatch>(usable, modelSelection, (selection) => ({
          modelSelection: selection,
        })),
      ],
    },
    positiveIntegerRow(
      { id: "minutes", label: m(msg("Minutes between looks")), value: wingman.everyMinutes },
      (everyMinutes) => ({ everyMinutes }),
    ),
    {
      kind: "menu",
      id: "when-stuck",
      label: m(msg("If the agent stays off course")),
      ...choiceMenu("when-stuck", WINGMAN_WHEN_STUCK, wingman.whenStuck, m, (whenStuck) => ({
        whenStuck,
      })),
    },
    {
      kind: "paragraphs",
      id: "checks",
      label: m(msg("What to watch for")),
      value: wingmanChecksText(wingman),
      patch: wingmanChecksPatch,
    },
  ];
}
