import type {
  AgentReviewer,
  AgentReviewSettings,
  AgentReviewSettingsPatch,
} from "@t3tools/contracts/agentReview";
import {
  buildProviderOptionSelectionsFromDescriptors,
  createModelSelection,
  getProviderOptionCurrentLabel,
  getProviderOptionCurrentValue,
  getProviderOptionDescriptors,
} from "@t3tools/shared/model";
import { mSource, msg } from "gt-i18n";

import {
  AGENT_REVIEW_APPROVALS,
  AGENT_REVIEW_FOLLOW_UPS,
  AGENT_REVIEW_LATER_ROUNDS,
  AGENT_REVIEW_TRIGGERS,
  agentReviewChecksPatch,
  agentReviewChecksText,
  agentReviewRoundLimitLabel,
  agentReviewRoundLimits,
  nextAgentReviewer,
} from "./agentReview.ts";
import { replaceDescriptorCurrentValue, selectableProviderOptionChoices } from "./modelTraits.ts";
import {
  choiceMenu,
  modelMenuOptions,
  positiveIntegerRow,
  type SettingMenuOption,
  type SettingRow,
  type SettingRowsContext,
} from "./settingRows.ts";

/** The review settings as rows a phone lists; each app only draws them. */
export function agentReviewRows(
  input: SettingRowsContext & { readonly review: AgentReviewSettings },
): ReadonlyArray<SettingRow<AgentReviewSettingsPatch>> {
  const { review, models } = input;
  const m = input.resolve ?? mSource;
  const replace = (id: string, patch: Partial<AgentReviewer>): AgentReviewSettingsPatch => ({
    reviewers: review.reviewers.map((reviewer) =>
      reviewer.id === id ? { ...reviewer, ...patch } : reviewer,
    ),
  });
  const reviewerRow = (reviewer: AgentReviewer): SettingRow<AgentReviewSettingsPatch> => {
    const { modelSelection } = reviewer;
    const model = models.find(
      ({ selection }) =>
        selection.instanceId === modelSelection.instanceId &&
        selection.model === modelSelection.model,
    );
    const descriptors = model?.capabilities
      ? getProviderOptionDescriptors({
          caps: model.capabilities,
          selections: modelSelection.options,
        })
      : [];
    const withValue = (id: string, value: string | boolean) => () =>
      replace(reviewer.id, {
        modelSelection: createModelSelection(
          modelSelection.instanceId,
          modelSelection.model,
          buildProviderOptionSelectionsFromDescriptors(
            replaceDescriptorCurrentValue(descriptors, id, value),
          ),
        ),
      });
    const traits = descriptors.flatMap(
      (descriptor): ReadonlyArray<SettingMenuOption<AgentReviewSettingsPatch>> =>
        descriptor.type === "select"
          ? selectableProviderOptionChoices(descriptor).map((choice) => ({
              id: `option:${descriptor.id}:${choice.id}`,
              title: choice.label,
              group: `option:${descriptor.id}`,
              groupTitle: descriptor.label,
              on: getProviderOptionCurrentValue(descriptor) === choice.id,
              run: withValue(descriptor.id, choice.id),
            }))
          : [
              {
                id: `option:${descriptor.id}`,
                title: descriptor.label,
                group: "switches",
                on: getProviderOptionCurrentValue(descriptor) === true,
                run: withValue(descriptor.id, getProviderOptionCurrentValue(descriptor) !== true),
              },
            ],
    );
    const effort = descriptors.find((descriptor) => descriptor.type === "select");
    return {
      kind: "menu",
      id: `reviewer:${reviewer.id}`,
      label: model?.label ?? modelSelection.model,
      value:
        model === undefined
          ? m(msg("Unavailable"))
          : reviewer.focus || (effort ? (getProviderOptionCurrentLabel(effort) ?? "") : ""),
      options: [
        ...modelMenuOptions(models, modelSelection, (selection) =>
          replace(reviewer.id, { modelSelection: selection }),
        ),
        ...traits,
        {
          id: "focus",
          title: m(msg("Focus…")),
          group: "edit",
          on: false,
          run: () => ({
            title: m(msg("Focus")),
            placeholder: m(msg("Focus, such as security")),
            initialValue: reviewer.focus,
            patch: (text) => replace(reviewer.id, { focus: text.trim() }),
          }),
        },
        {
          id: "remove",
          title: m(msg("Remove reviewer")),
          group: "edit",
          on: false,
          destructive: true,
          run: () => ({ reviewers: review.reviewers.filter(({ id }) => id !== reviewer.id) }),
        },
      ],
    };
  };

  const noReviewers = review.reviewers.length === 0;
  const requestedChanges = choiceMenu(
    "follow-up",
    AGENT_REVIEW_FOLLOW_UPS,
    review.followUp,
    m,
    (followUp) => ({ followUp }),
  );
  return [
    {
      kind: "toggle",
      id: "automatic",
      label: m(msg("Automatic reviews")),
      description: noReviewers
        ? m(msg("Add a reviewer to turn this on."))
        : m(msg("Reviewers check an agent's work when it finishes.")),
      value: review.automatic,
      disabled: noReviewers && !review.automatic,
      patch: (automatic) => ({ automatic }),
    },
    ...review.reviewers.map(reviewerRow),
    {
      kind: "menu",
      id: "add",
      label: m(msg("Add reviewer")),
      value: models.length === 0 ? m(msg("No models available")) : "",
      options: modelMenuOptions(models, null, (modelSelection) => {
        const added = nextAgentReviewer(review.reviewers, [modelSelection], input.agentModel);
        return added === null ? {} : { reviewers: [...review.reviewers, added] };
      }),
    },
    {
      kind: "paragraphs",
      id: "checks",
      label: m(msg("What to check")),
      value: agentReviewChecksText(review),
      patch: agentReviewChecksPatch,
    },
    {
      kind: "menu",
      id: "follow-up",
      label: m(msg("Requested changes")),
      ...requestedChanges,
    },
    ...(review.followUp === "fix"
      ? [
          {
            kind: "menu" as const,
            id: "rounds",
            label: m(msg("Review rounds")),
            value: agentReviewRoundLimitLabel(review.maxRounds, m),
            options: agentReviewRoundLimits(review.maxRounds).map((maxRounds) => ({
              id: String(maxRounds),
              title: agentReviewRoundLimitLabel(maxRounds, m),
              group: "rounds",
              on: maxRounds === review.maxRounds,
              run: () => ({ maxRounds }),
            })),
          },
          {
            kind: "menu" as const,
            id: "later-rounds",
            label: m(msg("Later rounds")),
            ...choiceMenu(
              "later-rounds",
              AGENT_REVIEW_LATER_ROUNDS,
              review.laterRounds,
              m,
              (laterRounds) => ({ laterRounds }),
            ),
          },
        ]
      : []),
    {
      kind: "menu",
      id: "trigger",
      label: m(msg("Reviewed turns")),
      ...choiceMenu("trigger", AGENT_REVIEW_TRIGGERS, review.trigger, m, (trigger) => ({
        trigger,
      })),
    },
    positiveIntegerRow(
      { id: "every-turns", label: m(msg("Turns per review")), value: review.everyTurns },
      (everyTurns) => ({ everyTurns }),
    ),
    {
      kind: "menu",
      id: "approval",
      label: m(msg("Who must approve")),
      ...choiceMenu("approval", AGENT_REVIEW_APPROVALS, review.approval, m, (approval) => ({
        approval,
      })),
    },
    {
      kind: "toggle",
      id: "skip-own-model",
      label: m(msg("Skip the agent's own model")),
      description: m(
        msg(
          "Leaves out a reviewer that runs the same model as the agent, if another one can review.",
        ),
      ),
      value: review.skipOwnModel,
      patch: (skipOwnModel) => ({ skipOwnModel }),
    },
  ];
}
