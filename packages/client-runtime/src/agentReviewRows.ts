import type {
  AgentReviewer,
  AgentReviewSettings,
  AgentReviewSettingsPatch,
  ModelCapabilities,
  ModelSelection,
} from "@t3tools/contracts";
import {
  buildProviderOptionSelectionsFromDescriptors,
  createModelSelection,
  getProviderOptionCurrentLabel,
  getProviderOptionCurrentValue,
  getProviderOptionDescriptors,
  pickModelSelection,
} from "@t3tools/shared/model";
import { mSource, msg, type M } from "gt-i18n";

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

export interface AgentReviewModel {
  readonly label: string;
  readonly providerLabel: string;
  readonly capabilities: ModelCapabilities | null;
  readonly selection: ModelSelection;
}

export interface AgentReviewPrompt {
  readonly title: string;
  readonly placeholder?: string;
  readonly initialValue: string;
  /** The change the text makes, or null when it is not usable. */
  readonly patch: (text: string) => AgentReviewSettingsPatch | null;
}

export interface AgentReviewMenuOption {
  readonly id: string;
  readonly title: string;
  readonly subtitle?: string;
  readonly group: string;
  /** Names a group a menu can fold into a submenu. */
  readonly groupTitle?: string;
  readonly on: boolean;
  readonly destructive?: boolean;
  readonly run: () => AgentReviewSettingsPatch | AgentReviewPrompt;
}

export type AgentReviewRow = { readonly id: string; readonly label: string } & (
  | {
      readonly kind: "toggle";
      readonly description?: string;
      readonly value: boolean;
      readonly disabled?: boolean;
      readonly patch: (value: boolean) => AgentReviewSettingsPatch;
    }
  | {
      readonly kind: "menu";
      readonly value: string;
      readonly options: ReadonlyArray<AgentReviewMenuOption>;
    }
  | { readonly kind: "text"; readonly value: string; readonly prompt: AgentReviewPrompt }
  | {
      /** Several lines, edited in place. */
      readonly kind: "paragraphs";
      readonly value: string;
      readonly patch: (text: string) => AgentReviewSettingsPatch;
    }
);

export const isAgentReviewPrompt = (
  result: AgentReviewSettingsPatch | AgentReviewPrompt,
): result is AgentReviewPrompt => "patch" in result;

/** The review settings as rows a phone lists; each app only draws them. */
export function agentReviewRows(input: {
  readonly review: AgentReviewSettings;
  readonly models: ReadonlyArray<AgentReviewModel>;
  readonly agentModel: ModelSelection | null;
  readonly resolve?: M;
}): ReadonlyArray<AgentReviewRow> {
  const { review, models } = input;
  const m = input.resolve ?? mSource;
  const replace = (id: string, patch: Partial<AgentReviewer>): AgentReviewSettingsPatch => ({
    reviewers: review.reviewers.map((reviewer) =>
      reviewer.id === id ? { ...reviewer, ...patch } : reviewer,
    ),
  });
  const modelOptions = (
    current: ModelSelection | null,
    pick: (selection: ModelSelection) => AgentReviewSettingsPatch,
  ): ReadonlyArray<AgentReviewMenuOption> =>
    models.map(({ label, providerLabel, selection: { instanceId, model } }) => ({
      id: `model:${instanceId}:${model}`,
      title: label,
      subtitle: providerLabel,
      group: `model:${instanceId}`,
      groupTitle: providerLabel,
      on: current?.instanceId === instanceId && current.model === model,
      run: () => pick(pickModelSelection(current, instanceId, model)),
    }));
  const choices = <Value extends string>(
    group: string,
    labels: Record<Value, string>,
    current: Value,
    patch: (value: Value) => AgentReviewSettingsPatch,
  ) => ({
    value: m(labels[current]),
    options: (Object.keys(labels) as Array<Value>).map((value) => ({
      id: value,
      title: m(labels[value]),
      group,
      on: value === current,
      run: () => patch(value),
    })),
  });

  const reviewerRow = (reviewer: AgentReviewer): AgentReviewRow => {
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
    const traits = descriptors.flatMap((descriptor): ReadonlyArray<AgentReviewMenuOption> =>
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
        ...modelOptions(modelSelection, (selection) =>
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
  const requestedChanges = choices(
    "follow-up",
    AGENT_REVIEW_FOLLOW_UPS,
    review.followUp,
    (followUp) => ({ followUp }),
  );
  return [
    {
      kind: "toggle",
      id: "automatic",
      label: m(msg("Automatic reviews")),
      description: noReviewers
        ? m(msg("Add a reviewer to turn this on."))
        : m(
            msg(
              "Reviewers check an agent's work when it finishes. Reviews count toward their providers' usage limits.",
            ),
          ),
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
      options: modelOptions(null, (modelSelection) => {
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
            ...choices(
              "later-rounds",
              AGENT_REVIEW_LATER_ROUNDS,
              review.laterRounds,
              (laterRounds) => ({ laterRounds }),
            ),
          },
        ]
      : []),
    {
      kind: "menu",
      id: "trigger",
      label: m(msg("Reviewed turns")),
      ...choices("trigger", AGENT_REVIEW_TRIGGERS, review.trigger, (trigger) => ({ trigger })),
    },
    {
      kind: "text",
      id: "every-turns",
      label: m(msg("Turns per review")),
      value: String(review.everyTurns),
      prompt: {
        title: m(msg("Turns per review")),
        initialValue: String(review.everyTurns),
        patch: (text) => {
          const everyTurns = Number(text.trim());
          return Number.isInteger(everyTurns) && everyTurns >= 1 ? { everyTurns } : null;
        },
      },
    },
    {
      kind: "menu",
      id: "approval",
      label: m(msg("Who must approve")),
      ...choices("approval", AGENT_REVIEW_APPROVALS, review.approval, (approval) => ({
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
