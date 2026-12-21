import { threadUsageRuns } from "@t3tools/client-runtime/state/orchestration-v2-projection";
import type {
  OrchestrationV2ConversationMessage,
  OrchestrationV2DelegatedTaskUsage,
} from "@t3tools/contracts";
import { isAttachmentOnlyBootstrapPrompt } from "@t3tools/shared/composerContextReferences";
import { formatModelSlugName } from "@t3tools/shared/model";
import { formatDuration } from "@t3tools/shared/orchestrationTimingCopy";
import { formatPercent } from "@t3tools/shared/usageFormat";
import * as DateTime from "effect/DateTime";
import { useGT, useMessages } from "gt-react";
import { ChevronDownIcon } from "lucide-react";
import type { ReactNode } from "react";

import { usePrimarySettings } from "../../hooks/useSettings";
import { useFormattingLocale } from "../../i18n/I18nProvider";
import { formatContextWindowTokens } from "../../lib/contextWindow";
import { cn } from "../../lib/utils";
import { formatDayAwareTimestamp } from "../../timestampFormat";
import { Collapsible, CollapsiblePanel, CollapsibleTrigger } from "../ui/collapsible";
import { Tooltip, TooltipPopup, TooltipTrigger } from "../ui/tooltip";
import { ThreadDetailsControl, ThreadDetailsMoreButton } from "./ThreadDetailsControl";
import {
  THREAD_DETAILS_PANEL_CHEVRON_CLASS,
  THREAD_DETAILS_PANEL_LOCKED_ROW_CLASS,
} from "./threadDetailsPanelStyles";
import { ThreadDetailsSection } from "./ThreadDetailsSection";
import { userMessagePreview } from "./timelineMinimapItems";

type Tokens = OrchestrationV2DelegatedTaskUsage["tokens"];
type Reading = OrchestrationV2DelegatedTaskUsage["subscription"]["windows"][number];
type Run = ReturnType<typeof threadUsageRuns>[number];

const RECENT_TURNS = 8;

const FILL = {
  cached: "bg-foreground/25",
  fresh: "bg-foreground/55",
  output: "bg-foreground",
} as const;

// Providers count cached tokens as part of the input.
function tokenShares({ inputTokens, cachedInputTokens, outputTokens }: Tokens) {
  const cached = Math.min(cachedInputTokens, inputTokens);
  return { cached, fresh: inputTokens - cached, output: outputTokens };
}

/** `full` is the token count a bar across the whole row stands for, so turns compare by length. */
function TokenBar({ tokens, full }: { readonly tokens: Tokens; readonly full: number }) {
  if (tokens.totalTokens === 0) return null;
  const shares = tokenShares(tokens);
  return (
    <span
      aria-hidden
      className="flex h-1.5 min-w-2 gap-0.5"
      style={{ width: `${(tokens.totalTokens / full) * 100}%` }}
    >
      {(["cached", "fresh", "output"] as const)
        .filter((kind) => shares[kind] > 0)
        .map((kind) => (
          <span
            key={kind}
            className={cn("min-w-0.5 first:rounded-s-xs last:rounded-e-xs", FILL[kind])}
            style={{ flex: `${(shares[kind] / tokens.totalTokens) * 100} 1 0` }}
          />
        ))}
    </span>
  );
}

function Rows({ label, children }: { readonly label: string; readonly children: ReactNode }) {
  return (
    <ul
      aria-label={label}
      className="grid grid-cols-[1rem_minmax(0,1fr)_auto_auto] gap-x-2.5 gap-y-1 mx-px px-2.5 text-xs text-foreground/80 tabular-nums"
    >
      {children}
    </ul>
  );
}

function Row({
  mark,
  label,
  change,
  value,
}: {
  readonly mark?: ReactNode;
  readonly label: ReactNode;
  readonly change?: string | undefined;
  readonly value: string;
}) {
  return (
    <li className="col-span-full grid grid-cols-subgrid items-baseline">
      <span className="flex justify-center self-center">{mark}</span>
      <span className={cn("wrap-break-word", change === undefined && "col-span-2")}>{label}</span>
      {change === undefined ? null : <span className="text-end">{change}</span>}
      <span className="text-end">{value}</span>
    </li>
  );
}

function TokenRows({ tokens }: { readonly tokens: Tokens }) {
  const gt = useGT();
  const locale = useFormattingLocale();
  const shares = tokenShares(tokens);
  const other = tokens.otherUsage;
  const share = (label: string, count: number, fill: string) => (
    <Row
      mark={<span className={cn("size-2 rounded-xs", fill)} />}
      label={label}
      change={formatPercent(count / Math.max(1, tokens.totalTokens), 0, locale)}
      value={count.toLocaleString(locale)}
    />
  );
  const part = (label: string, count: number) =>
    count > 0 ? (
      <Row label={<span className="ps-3">{label}</span>} value={count.toLocaleString(locale)} />
    ) : null;
  return (
    <Rows label={gt`Tokens by type`}>
      {share(gt`From cache`, shares.cached, FILL.cached)}
      {share(gt`New input`, shares.fresh, FILL.fresh)}
      {part(gt`Saved to cache`, tokens.cacheCreationTokens)}
      {share(gt`Output`, shares.output, FILL.output)}
      {part(gt`Thinking`, tokens.reasoningTokens)}
      {/* Providers report these beside the turn's own counts, so no total here includes them. */}
      {other ? (
        <Row
          label={gt`Subagents and compaction`}
          value={`+${(other.inputTokens + other.outputTokens).toLocaleString(locale)}`}
        />
      ) : null}
    </Rows>
  );
}

function LimitRow({ reading }: { readonly reading: Reading }) {
  const gt = useGT();
  const locale = useFormattingLocale();
  const format = (value: number) =>
    value.toLocaleString(locale, { maximumFractionDigits: 1, useGrouping: false });
  const {
    beforeUsedPercent: before,
    afterUsedPercent: after,
    observedDeltaPercentagePoints: delta,
  } = reading;
  const known = after ?? before;
  if (reading.status === "available" && delta !== null && before !== null && after !== null) {
    return (
      <Row
        label={reading.label}
        change={`${delta > 0 ? "+" : ""}${format(delta)}%`}
        value={gt`${{ before: format(before) }}% → ${{ after: format(after) }}%`}
      />
    );
  }
  const status =
    reading.status === "reset"
      ? gt`Reset`
      : reading.status === "stale"
        ? gt`Not updated`
        : gt`Unavailable`;
  return known === null ? (
    <Row label={reading.label} value={status} />
  ) : (
    <Row label={reading.label} change={status} value={`${format(known)}%`} />
  );
}

function TurnDetails({ run }: { readonly run: Run }) {
  const gt = useGT();
  const m = useMessages();
  const timestampFormat = usePrimarySettings((settings) => settings.timestampFormat);
  const { tokens, subscription } = run.usage ?? {};
  const models = tokens?.models ?? [run.modelSelection.model];
  const shared = subscription?.sharedThreadCount ?? 0;
  return (
    <div className="flex flex-col gap-2 pt-1 pb-2">
      {tokens && tokens.status !== "unavailable" ? <TokenRows tokens={tokens} /> : null}
      <Rows label={gt`Turn details`}>
        {models.map((model, index) => (
          <Row
            key={model}
            label={index === 0 ? gt`Model` : null}
            value={formatModelSlugName(model)}
          />
        ))}
        {run.startedAt ? (
          <Row
            label={gt`Started`}
            value={formatDayAwareTimestamp(
              DateTime.formatIso(run.startedAt),
              timestampFormat,
              undefined,
              undefined,
              m,
            )}
          />
        ) : null}
      </Rows>
      {subscription?.windows.length ? (
        <div className="flex flex-col gap-1">
          <div className="mx-px ps-9 pe-2.5 text-xs font-medium">
            <Tooltip>
              <TooltipTrigger render={<span tabIndex={0} />}>{gt`Account limits`}</TooltipTrigger>
              <TooltipPopup>
                {gt`Observed account change. Other activity on this account can affect the reading.`}
              </TooltipPopup>
            </Tooltip>
          </div>
          <Rows label={gt`Account limits`}>
            {subscription.windows.map((reading) => (
              <LimitRow key={reading.id} reading={reading} />
            ))}
          </Rows>
          {shared > 0 ? (
            <div className="mx-px ps-9 pe-2.5 text-xs text-foreground/80">
              {shared === 1
                ? gt`Shared with 1 other thread`
                : gt`Shared with ${{ shared }} other threads`}
            </div>
          ) : null}
        </div>
      ) : null}
    </div>
  );
}

function Turn({
  run,
  prompt,
  full,
  open,
  onOpenChange,
}: {
  readonly run: Run;
  readonly prompt: string | null;
  readonly full: number;
  readonly open: boolean;
  readonly onOpenChange: (open: boolean) => void;
}) {
  const gt = useGT();
  const m = useMessages();
  const locale = useFormattingLocale();
  const tokens = run.usage?.tokens;
  const measured = tokens !== undefined && tokens.status !== "unavailable";
  const preview = prompt === null ? null : userMessagePreview(prompt);
  const running = run.completedAt === null;
  const count = measured ? formatContextWindowTokens(tokens.totalTokens, locale) : "";
  const summary = (
    <span className="grid min-w-0 flex-1 gap-1.5 text-start">
      <span className="flex items-baseline gap-2">
        <span>{gt`Turn ${{ number: run.ordinal }}`}</span>
        {run.startedAt && run.completedAt ? (
          <span className="text-xs font-normal tabular-nums">
            {formatDuration(
              DateTime.toEpochMillis(run.completedAt) - DateTime.toEpochMillis(run.startedAt),
              m,
            )}
          </span>
        ) : null}
        <span className="ms-auto tabular-nums">
          {running
            ? gt({ context: "turn in progress" })`Running`
            : !measured
              ? gt`Unavailable`
              : tokens.status === "partial"
                ? gt`${{ total: count }} (partial)`
                : count}
        </span>
      </span>
      {measured ? <TokenBar tokens={tokens} full={full} /> : null}
      {preview ? <span className="truncate text-xs font-normal">{preview}</span> : null}
    </span>
  );
  if (running) {
    return (
      <li
        className={cn(
          THREAD_DETAILS_PANEL_LOCKED_ROW_CLASS,
          "flex h-auto py-1.5 ps-9 text-start sm:h-auto",
        )}
      >
        {summary}
      </li>
    );
  }
  return (
    <li>
      <Collapsible open={open} onOpenChange={onOpenChange}>
        <CollapsibleTrigger
          render={<ThreadDetailsControl multiline />}
          className="group/turn items-start"
        >
          <ChevronDownIcon
            aria-hidden
            className={cn(
              THREAD_DETAILS_PANEL_CHEVRON_CLASS,
              "mt-0.5 -rotate-90 group-aria-expanded/turn:rotate-0",
            )}
          />
          {summary}
        </CollapsibleTrigger>
        <CollapsiblePanel>
          <TurnDetails run={run} />
        </CollapsiblePanel>
      </Collapsible>
    </li>
  );
}

export function ThreadDetailsThreadUsage({
  threadTokens: tokens,
  runs,
  messages,
  openTurns,
  onTurnOpenChange,
  showsAll,
  onShowsAllChange,
}: {
  readonly threadTokens: Tokens;
  readonly runs: Parameters<typeof threadUsageRuns>[0];
  readonly messages: ReadonlyArray<OrchestrationV2ConversationMessage>;
  readonly openTurns: Readonly<Record<string, boolean>>;
  readonly onTurnOpenChange: (runId: string, open: boolean) => void;
  readonly showsAll: boolean;
  readonly onShowsAllChange: (showsAll: boolean) => void;
}) {
  const gt = useGT();
  const locale = useFormattingLocale();
  const turns = threadUsageRuns(runs);
  const latest = turns.find((run) => run.completedAt !== null);
  const shown = showsAll ? turns : turns.slice(0, RECENT_TURNS);
  const full = Math.max(1, ...shown.map((run) => run.usage?.tokens.totalTokens ?? 0));
  const measured = tokens.status !== "unavailable";
  const total = formatContextWindowTokens(tokens.totalTokens, locale);
  const promptOf = (run: Run) => {
    const message = messages.findLast((candidate) => candidate.id === run.userMessageId);
    // Wake-ups and workflow scripts are written by T3 Code, not by whoever sent the turn.
    return !message ||
      message.notification ||
      message.delegatedCompletion ||
      message.workflowScript ||
      isAttachmentOnlyBootstrapPrompt(message.text)
      ? null
      : message.text;
  };
  return (
    <>
      <ThreadDetailsSection
        headingId="thread-details-thread-usage-heading"
        title={gt`Thread usage`}
        showHeading={false}
      >
        <div className="flex flex-col gap-2">
          <div
            className={cn(
              THREAD_DETAILS_PANEL_LOCKED_ROW_CLASS,
              "flex items-center justify-between",
            )}
          >
            <span>{gt`Thread usage`}</span>
            <span className="tabular-nums">
              {measured
                ? tokens.status === "partial"
                  ? gt`${{ total }} tokens (partial)`
                  : gt`${{ total }} tokens`
                : latest
                  ? gt`Tokens unavailable`
                  : null}
            </span>
          </div>
          {measured ? (
            <>
              <div className="mx-px px-2.5">
                <TokenBar tokens={tokens} full={tokens.totalTokens} />
              </div>
              <TokenRows tokens={tokens} />
            </>
          ) : null}
        </div>
      </ThreadDetailsSection>
      {turns.length > 0 ? (
        <ThreadDetailsSection
          headingId="thread-details-turn-usage-heading"
          title={gt`Usage by turn`}
          showHeading={false}
        >
          <div data-thread-details-usage-list>
            <ul className="flex flex-col">
              {shown.map((run) => (
                <Turn
                  key={run.id}
                  run={run}
                  prompt={promptOf(run)}
                  full={full}
                  open={openTurns[run.id] ?? run.id === latest?.id}
                  onOpenChange={(open) => onTurnOpenChange(run.id, open)}
                />
              ))}
            </ul>
            {turns.length > RECENT_TURNS ? (
              <ThreadDetailsMoreButton
                expanded={showsAll}
                remaining={turns.length - RECENT_TURNS}
                onToggle={() => onShowsAllChange(!showsAll)}
              />
            ) : null}
          </div>
        </ThreadDetailsSection>
      ) : null}
    </>
  );
}
