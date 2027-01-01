import { useAtomValue } from "@effect/atom-react";
import {
  type FullLimit,
  fullLimits,
  summarizeThreadUsage,
  type ThreadUsageAccount,
  type ThreadUsageTurn,
} from "@t3tools/client-runtime/state/thread-usage";
import type { EnvironmentId, MessageId, ThreadId } from "@t3tools/contracts/baseSchemas";
import type { OrchestrationV2Run, ThreadLimitShares } from "@t3tools/contracts/orchestrationV2";
import { isAttachmentOnlyBootstrapPrompt } from "@t3tools/shared/composerContextReferences";
import { formatModelSlugName } from "@t3tools/shared/model";
import { formatDuration } from "@t3tools/shared/orchestrationTimingCopy";
import { formatPercent, formatTokens, formatUsdEstimate } from "@t3tools/shared/usageFormat";
import { planMonthlyPriceUsd } from "@t3tools/shared/usageLimits";
import { useNavigate } from "@tanstack/react-router";
import { useGT, useMessages } from "gt-react";
import { ChevronRightIcon } from "lucide-react";
import { createContext, use, useRef, type ReactNode, type RefObject } from "react";

import { usePrimarySettings } from "../../hooks/useSettings";
import { useFormattingLocale } from "../../i18n/I18nProvider";
import { cn } from "../../lib/utils";
import {
  brandProviderInstanceEntries,
  deriveProviderInstanceEntries,
} from "../../providerInstances";
import { useEnvironmentQuery } from "../../state/query";
import { serverEnvironment } from "../../state/server";
import { formatDayAwareTimestamp } from "../../timestampFormat";
import { Button } from "../ui/button";
import { Collapsible, CollapsiblePanel, CollapsibleTrigger } from "../ui/collapsible";
import { ScrollArea } from "../ui/scroll-area";
import { Tooltip, TooltipPopup, TooltipTrigger } from "../ui/tooltip";
import { THREAD_DETAILS_PANEL_HEADING_CLASS } from "./threadDetailsPanelStyles";
import { ThreadDetailsControl } from "./ThreadDetailsControl";
import { ThreadDetailsSection } from "./ThreadDetailsSection";
import { userMessagePreview } from "./timelineMinimapItems";

type Tokens = ThreadUsageAccount["tokens"];
type Turn = ThreadUsageTurn["turn"];
type Window = ThreadUsageAccount["windows"][number];
type WaitingWindow = ThreadUsageAccount["waiting"][number];
type Fact = readonly [label: string, ...values: ReadonlyArray<string>];

const FOCUS_CLASS =
  "-m-1 rounded-md p-1 outline-none focus-visible:ring-2 focus-visible:ring-ring focus-visible:ring-inset";

/** Null while there is nothing to show, so the card around it can stay away as well. */
export function useThreadUsage(
  environmentId: EnvironmentId,
  threadId: ThreadId,
  thread: {
    readonly runs: ReadonlyArray<Pick<OrchestrationV2Run, "id" | "completedAt" | "usage">>;
    readonly threadTokens: Tokens | undefined;
  } | null,
) {
  const finished = thread?.runs.filter((run) => run.completedAt !== null) ?? [];
  const limits = useEnvironmentQuery(
    finished.length > 0
      ? serverEnvironment.threadLimitShares(
          { environmentId, input: { threadId } },
          finished.findLast((run) => run.usage)?.id,
        )
      : null,
  );
  if (finished.length === 0) return null;
  // The thread's total also covers turns from before each one kept its own count.
  const total = thread?.threadTokens?.status === "unavailable" ? undefined : thread?.threadTokens;
  const summary = limits.data && summarizeThreadUsage(limits.data);
  return summary || total || limits.error ? { shares: limits.data, summary, total } : null;
}

/** Above this, bars keep a fixed width in whole pixels, because fractions of one blur. */
const STRETCHED_TURNS = 48;

const NO_VALUE = "–";

const HoverAnchorContext = createContext<RefObject<HTMLElement | null> | undefined>(undefined);

/** Opens beside the card rather than over it, so the figures being read stay in view. */
function HoverText({ children }: { readonly children: ReactNode }) {
  return (
    <TooltipPopup
      anchor={use(HoverAnchorContext)}
      side="right"
      align="start"
      sideOffset={28}
      instantPosition
    >
      <div className="flex max-w-72 flex-col gap-1.5 py-0.5">{children}</div>
    </TooltipPopup>
  );
}

function useFormat() {
  const locale = useFormattingLocale();
  return {
    percent: (percent: number) => formatPercent(percent / 100, percent >= 10 ? 0 : 1, locale),
    wholePercent: (percent: number) => formatPercent(percent / 100, 0, locale),
    tokens: (count: number) => formatTokens(count, locale),
    usd: (value: number) => formatUsdEstimate(value, locale),
  };
}

function Facts({
  head,
  groups,
  className,
}: {
  readonly head?: ReadonlyArray<string>;
  readonly className?: string;
  readonly groups: ReadonlyArray<ReadonlyArray<Fact>>;
}) {
  return (
    <table className={cn("tabular-nums", className)}>
      {head ? (
        <thead>
          <tr>
            <td />
            {head.map((label) => (
              <th key={label} scope="col" className="ps-4 text-end font-normal whitespace-nowrap">
                {label}
              </th>
            ))}
          </tr>
        </thead>
      ) : null}
      {groups
        .filter((group) => group.length > 0)
        .map((group, groupIndex) => (
          <tbody key={group[0]![0]}>
            {group.map(([label, ...values], index) => (
              <tr key={label} className={cn(groupIndex > 0 && index === 0 && "[&>*]:pt-1.5")}>
                <th scope="row" className="text-start align-top font-normal whitespace-nowrap">
                  {label}
                </th>
                {values.map((value, column) => (
                  <td
                    key={head?.[column] ?? column}
                    className="ps-4 text-end align-top font-medium"
                  >
                    {value}
                  </td>
                ))}
              </tr>
            ))}
          </tbody>
        ))}
    </table>
  );
}

function useTokenFacts() {
  const gt = useGT();
  const format = useFormat();
  return (tokens: Tokens): Fact[] => {
    // Providers count cached tokens as part of the input.
    const cached = Math.min(tokens.cachedInputTokens, tokens.inputTokens);
    const other = tokens.otherUsage;
    const facts: Fact[] = [
      [gt`Cached`, format.tokens(cached)],
      [gt`New input`, format.tokens(tokens.inputTokens - cached)],
      [gt`Output`, format.tokens(tokens.outputTokens)],
    ];
    // Providers report these beside the turn's own counts, so no total here includes them.
    if (other) {
      facts.push([
        gt`Subagents and compaction`,
        `+${format.tokens(other.inputTokens + other.outputTokens)}`,
      ]);
    }
    return facts;
  };
}

function Figure({
  value,
  label,
  mark,
  large = false,
  hoverText,
}: {
  readonly value: string;
  readonly label: string;
  /** Repeats how the chart draws this figure. */
  readonly mark?: ReactNode;
  readonly large?: boolean;
  readonly hoverText?: ReactNode;
}) {
  const className = "flex min-w-0 flex-col-reverse justify-end tabular-nums";
  const content = (
    <>
      <dt className="flex items-center gap-1.5 text-xs text-foreground/75">
        {mark}
        <span className="min-w-0 wrap-break-word">{label}</span>
      </dt>
      <dd className={large ? "text-xl font-semibold" : "text-sm font-medium"}>{value}</dd>
    </>
  );
  return hoverText ? (
    <Tooltip>
      <TooltipTrigger render={<div tabIndex={0} className={cn(className, FOCUS_CLASS)} />}>
        {content}
      </TooltipTrigger>
      <HoverText>{hoverText}</HoverText>
    </Tooltip>
  ) : (
    <div className={className}>{content}</div>
  );
}

function promptOf({ prompt }: Turn) {
  return prompt === null || isAttachmentOnlyBootstrapPrompt(prompt)
    ? null
    : userMessagePreview(prompt) || null;
}

function TurnFacts({
  turn,
  windows,
}: {
  readonly turn: Turn;
  readonly windows: ReadonlyArray<Window>;
}) {
  const gt = useGT();
  const m = useMessages();
  const format = useFormat();
  const tokenFacts = useTokenFacts();
  const timestampFormat = usePrimarySettings((settings) => settings.timestampFormat);
  const limitFacts = windows.flatMap(({ id, label }): Fact[] => {
    const share = turn.shares.find(({ windowId }) => windowId === id);
    return share ? [[label, format.percent(share.percent)]] : [];
  });
  return (
    <>
      <span className="line-clamp-2 font-medium">
        {promptOf(turn) ?? gt`Turn ${{ number: turn.ordinal }}`}
      </span>
      <Facts
        groups={[
          limitFacts,
          turn.tokens ? tokenFacts(turn.tokens) : [[gt`Tokens`, gt`Unavailable`]],
          [
            [gt`Model`, turn.models.map(formatModelSlugName).join(", ")],
            [
              gt`Started`,
              formatDayAwareTimestamp(turn.startedAt, timestampFormat, undefined, undefined, m),
            ],
            [
              gt`Took`,
              formatDuration(Date.parse(turn.completedAt) - Date.parse(turn.startedAt), m),
            ],
          ],
        ]}
      />
    </>
  );
}

function scrollToEnd(content: HTMLElement | null) {
  content?.parentElement?.scrollTo({ left: content.scrollWidth, behavior: "instant" });
}

function TurnChart({
  usage: { turns, windows },
  average,
  onShowMessage,
}: {
  readonly usage: ThreadUsageAccount;
  readonly average: number;
  readonly onShowMessage: (messageId: MessageId) => void;
}) {
  const gt = useGT();
  const format = useFormat();
  const latest = turns[0];
  const highest = Math.max(...turns.map(({ amount }) => amount ?? 0), Number.MIN_VALUE);
  const amountText = (amount: number | null) =>
    amount === null
      ? gt`Unavailable`
      : windows.length > 0
        ? format.percent(amount)
        : format.tokens(amount);
  const column = (entry: ThreadUsageTurn) => {
    const { turn, amount } = entry;
    return (
      <TooltipTrigger
        key={turn.runId}
        payload={turn}
        delay={0}
        render={
          <button
            type="button"
            tabIndex={entry === latest ? 0 : -1}
            aria-label={gt`Turn ${{ number: turn.ordinal }}: ${{ amount: amountText(amount) }}`}
            // Turns T3 Code started itself have no message to go to.
            onClick={turn.prompt === null ? undefined : () => onShowMessage(turn.messageId)}
            className={cn(
              "group/turn flex h-full items-end rounded-t-xs outline-none focus-visible:ring-2 focus-visible:ring-ring focus-visible:ring-inset",
              turns.length > STRETCHED_TURNS ? "w-0.75 shrink-0 pe-px" : "max-w-5.5 flex-1 pe-0.5",
            )}
          />
        }
      >
        {amount === null ? (
          <span
            className={cn("h-0.75 w-full", entry === latest ? "bg-info" : "bg-foreground/25")}
          />
        ) : (
          <span
            className={cn(
              "min-h-0.75 w-full rounded-t-xs forced-colors:bg-[Highlight]",
              entry === latest
                ? "bg-info"
                : "bg-info/45 group-hover/turn:bg-info/75 group-data-popup-open/turn:bg-info/75",
            )}
            style={{ height: `${(amount / highest) * 100}%` }}
          />
        )}
      </TooltipTrigger>
    );
  };
  const columns = turns.toReversed().map(column);
  return (
    <Tooltip<Turn>>
      {({ payload }) => (
        <>
          <ScrollArea scrollFade scrollFadePadding={false} radius="none" focusRing={false}>
            <div
              // Each finished turn starts the chart anew, so a long one opens at its newest turn.
              key={turns[0]!.turn.runId}
              ref={scrollToEnd}
              role="group"
              aria-label={gt`Turns`}
              className="relative flex h-14 w-max min-w-full border-b border-foreground/20"
              onKeyDown={(event) => {
                const step =
                  event.key === "ArrowLeft" ? -1 : event.key === "ArrowRight" ? 1 : undefined;
                if (step === undefined || !(event.target instanceof HTMLButtonElement)) return;
                const buttons = [...event.currentTarget.querySelectorAll("button")];
                event.preventDefault();
                buttons[buttons.indexOf(event.target) + step]?.focus();
              }}
            >
              {columns}
              <span
                aria-hidden
                className="pointer-events-none absolute inset-x-0 border-t border-dashed border-foreground/60"
                style={{ bottom: `${(average / highest) * 100}%` }}
              />
            </div>
          </ScrollArea>
          <HoverText>{payload ? <TurnFacts turn={payload} windows={windows} /> : null}</HoverText>
        </>
      )}
    </Tooltip>
  );
}

function FullLimits({
  environmentId,
  account,
  lookbackDays,
}: {
  readonly environmentId: EnvironmentId;
  readonly account: NonNullable<ThreadUsageAccount["account"]>;
  readonly lookbackDays: number;
}) {
  const gt = useGT();
  const format = useFormat();
  const navigate = useNavigate();
  const { providerInstanceId: instanceId, plan, windows } = account;
  const settings = useAtomValue(serverEnvironment.configValueAtom(environmentId))?.settings;
  const price =
    settings?.providerInstances[instanceId]?.monthlyPriceUsd ?? planMonthlyPriceUsd(plan, windows);
  const limits = fullLimits(account, price);
  if (limits.length === 0) return null;
  const week = account.windows.find((window) => window.kind === "weekly");
  const weekly = limits.find((limit) => limit.id === week?.id);
  const subsidy = (share: number) => format.wholePercent(Math.floor(share * 100));
  const fact = (
    label: string,
    value: (limit: FullLimit) => number | null,
    show: (value: number) => string,
    unknown = NO_VALUE,
  ): Fact => [
    label,
    ...limits.map((limit) => {
      const known = value(limit);
      return known === null ? unknown : show(known);
    }),
  ];
  return (
    <Collapsible className="-mx-2.5 -mb-1.5">
      <CollapsibleTrigger
        render={<ThreadDetailsControl multiline={weekly?.threadTokens != null} />}
        className="group/full"
      >
        <span className="flex min-w-0 flex-1 flex-col gap-1 whitespace-normal">
          <span>{gt`What 100% gets you`}</span>
          {weekly?.threadTokens != null ? (
            <span className="grid grid-cols-[1fr_auto] items-baseline gap-x-2 text-xs font-normal tabular-nums group-aria-expanded/full:hidden">
              <span>{weekly.label}</span>
              <span className="text-end font-medium text-foreground">
                ~{format.tokens(weekly.threadTokens)} {gt`tokens`}
              </span>
              {weekly.subsidized !== null ? (
                <>
                  <span>{gt`Subsidized`}</span>
                  <span className="text-end font-medium text-foreground">
                    {subsidy(weekly.subsidized)}
                  </span>
                </>
              ) : null}
            </span>
          ) : null}
        </span>
        <ChevronRightIcon aria-hidden className="group-aria-expanded/full:rotate-90" />
      </CollapsibleTrigger>
      <CollapsiblePanel>
        <div className="flex flex-col gap-1.5 px-2.5 pt-1 pb-1.5 text-xs">
          <Facts
            className="w-full [&_th[scope=row]]:whitespace-normal"
            head={limits.map(({ label }) => label)}
            groups={[
              [
                fact(gt`Tokens like this thread`, (limit) => limit.threadTokens, format.tokens),
                fact(gt`Average tokens`, (limit) => limit.averageTokens, format.tokens),
              ],
              [
                fact(gt`At API prices`, (limit) => limit.usd, format.usd),
                ...(limits.some(({ paidUsd }) => paidUsd !== null)
                  ? [
                      fact(gt`You pay`, (limit) => limit.paidUsd, format.usd, ""),
                      fact(
                        gt`Subsidized`,
                        (limit) => limit.subsidized,
                        // Rounding up would call a cheap subscription free.
                        subsidy,
                        "",
                      ),
                    ]
                  : []),
              ],
            ]}
          />
          <div className="flex items-center justify-between gap-2">
            {price === null ? null : (
              <span>{gt`Based on ${{ price: format.usd(price) }} a month`}</span>
            )}
            <Button
              variant="outline"
              size="xs"
              onClick={() =>
                void navigate({ to: "/settings/providers", search: { environmentId, instanceId } })
              }
            >
              {price === null ? gt`Set your monthly price` : gt`Change`}
            </Button>
          </div>
          <span>
            {gt`The average is over every thread on this account in the last ${{ days: lookbackDays }} days. Use outside T3 Code makes all of this read too low.`}
          </span>
        </div>
      </CollapsiblePanel>
    </Collapsible>
  );
}

function AccountUsage({
  environmentId,
  usage,
  shares,
  total,
  onShowMessage,
}: {
  readonly environmentId: EnvironmentId;
  readonly usage: ThreadUsageAccount;
  readonly shares: ThreadLimitShares;
  readonly total: Tokens | undefined;
  readonly onShowMessage: (messageId: MessageId) => void;
}) {
  const gt = useGT();
  const format = useFormat();
  const tokenFacts = useTokenFacts();
  const { account, windows, waiting, turns, tokens, countedTurns, unlistedTurns } = usage;
  const latest = turns[0]!;
  const average = windows[0]?.share.averageTurnPercent ?? tokens.totalTokens / countedTurns;
  const amountText = windows.length > 0 ? format.percent : format.tokens;
  const windowText = ({ kind, label }: WaitingWindow, general: boolean) =>
    !general || kind === "other"
      ? gt`of ${{ label }}`
      : kind === "session"
        ? gt`of a session`
        : kind === "weekly"
          ? gt`of the week`
          : gt`of the month`;
  const waitingText = ({ label, observedPercentagePoints }: WaitingWindow) =>
    gt`${{ label }} needs ${{ needed: format.wholePercent(shares.neededPercentagePoints) }} of use to estimate, ${{ seen: format.wholePercent(observedPercentagePoints) }} so far`;
  const latestShare = ({ id }: Window) =>
    latest.turn.shares.find(({ windowId }) => windowId === id)?.percent;
  // Two limits fit beside the tokens; hovering the first one lists any others.
  const shown = windows.slice(0, 2);
  const otherFacts = windows
    .slice(2)
    .map(({ label, share }): Fact => [label, `~${format.percent(share.threadPercent)}`]);
  const priced = windows.flatMap(({ share, ...window }) =>
    share.tokensPerPercent ? [{ ...window, ...share.tokensPerPercent }] : [],
  );
  // Without a price for this thread's own mix, the account's average still gives the ratio.
  const ratio = windows.find(({ share, perPercent }) => share.tokensPerPercent ?? perPercent);
  const ratioTokens = ratio?.share.tokensPerPercent?.mixed ?? ratio?.perPercent?.tokens;
  const priceFact = (label: string, kind: "mixed" | "cached" | "newInput" | "output"): Fact => [
    label,
    ...priced.map((window) => format.tokens(window[kind])),
  ];
  return (
    <div className="flex flex-col gap-3">
      <dl className="grid grid-cols-3 gap-x-3">
        {shown.map((window, index) => (
          <Figure
            key={window.id}
            large
            value={`~${format.percent(window.share.threadPercent)}`.replace("~<", "<")}
            label={windowText(window, window.general)}
            hoverText={
              <>
                <Facts
                  groups={[
                    [
                      [
                        gt`Last turn`,
                        latestShare(window) === undefined
                          ? NO_VALUE
                          : format.percent(latestShare(window)!),
                      ],
                      [gt`Average turn`, format.percent(window.share.averageTurnPercent)],
                    ],
                    index === 0 ? otherFacts : [],
                  ]}
                />
                <span>
                  {gt`Estimated from ${{ percent: format.wholePercent(window.observedPercentagePoints) }} of use in the last ${{ days: shares.lookbackDays }} days. Use outside T3 Code makes it read too high.`}
                </span>
                {window.share.threadPercent > 100 ? (
                  <span>{gt`Over 100% means the thread used more than one full limit.`}</span>
                ) : null}
              </>
            }
          />
        ))}
        {account
          ? waiting
              .slice(0, 2 - shown.length)
              .map((window) => (
                <Figure
                  key={window.id}
                  large
                  value={NO_VALUE}
                  label={windowText(window, true)}
                  hoverText={waitingText(window)}
                />
              ))
          : null}
        <div className={cn(account && "col-start-3")}>
          <Figure
            large
            value={format.tokens(tokens.totalTokens)}
            label={gt`tokens`}
            hoverText={
              <>
                <Facts
                  groups={[
                    tokenFacts(tokens),
                    total && total.totalTokens > tokens.totalTokens
                      ? [[gt`Whole thread`, format.tokens(total.totalTokens)]]
                      : [],
                  ]}
                />
                {tokens.status === "partial" ? <span>{gt`Partial count`}</span> : null}
                {account
                  ? null
                  : waiting.map((window) => <span key={window.id}>{waitingText(window)}</span>)}
              </>
            }
          />
        </div>
      </dl>
      {countedTurns > 1 ? (
        <TurnChart usage={usage} average={average} onShowMessage={onShowMessage} />
      ) : null}
      {unlistedTurns > 0 ? (
        <span className="text-xs text-foreground/75">
          {gt`Bars show the newest ${{ turns: turns.length }} turns`}
        </span>
      ) : null}
      {countedTurns > 1 || ratio ? (
        <dl className="grid grid-cols-3 gap-x-3">
          {countedTurns > 1 ? (
            <>
              <Figure
                value={latest.amount === null ? NO_VALUE : amountText(latest.amount)}
                label={gt`Last turn`}
                mark={<span aria-hidden className="size-2 shrink-0 rounded-xs bg-info" />}
              />
              <Figure
                value={amountText(average)}
                label={gt`Average`}
                mark={
                  <span
                    aria-hidden
                    className="w-2.5 shrink-0 border-t border-dashed border-foreground/60"
                  />
                }
              />
            </>
          ) : null}
          {ratio && ratioTokens !== undefined ? (
            <div className="col-start-3">
              <Figure
                value={format.tokens(ratioTokens)}
                label={`${gt`tokens = 1%`} ${windowText(ratio, ratio.general)}`}
                hoverText={
                  <>
                    {account?.model ? (
                      <span className="font-medium">
                        {account.plan
                          ? gt`${{ model: formatModelSlugName(account.model) }} on ${{ plan: account.plan }}`
                          : formatModelSlugName(account.model)}
                      </span>
                    ) : null}
                    {priced.length > 0 ? (
                      <Facts
                        head={priced.map(({ label }) => label)}
                        groups={[
                          [
                            priceFact(gt`Mixed like this thread`, "mixed"),
                            priceFact(gt`Only cached`, "cached"),
                            priceFact(gt`Only new input`, "newInput"),
                            priceFact(gt`Only output`, "output"),
                          ],
                        ]}
                      />
                    ) : (
                      <span>{gt`Average of every thread on this account`}</span>
                    )}
                  </>
                }
              />
            </div>
          ) : null}
        </dl>
      ) : null}
      {account ? (
        <FullLimits
          environmentId={environmentId}
          account={account}
          lookbackDays={shares.lookbackDays}
        />
      ) : null}
    </div>
  );
}

function AccountName({
  environmentId,
  account,
}: {
  readonly environmentId: EnvironmentId;
  readonly account: NonNullable<ThreadUsageAccount["account"]>;
}) {
  const config = useAtomValue(serverEnvironment.configValueAtom(environmentId));
  const provider = config?.providers.find(
    ({ instanceId }) => instanceId === account.providerInstanceId,
  );
  const [entry] =
    config && provider
      ? brandProviderInstanceEntries(deriveProviderInstanceEntries([provider]), config.settings)
      : [];
  return (
    <h4 className="text-xs font-medium">{entry?.displayName ?? account.providerInstanceId}</h4>
  );
}

export function ThreadDetailsThreadUsage({
  environmentId,
  shares,
  summary,
  total,
  onShowMessage,
}: NonNullable<ReturnType<typeof useThreadUsage>> & {
  readonly environmentId: EnvironmentId;
  readonly onShowMessage: (messageId: MessageId) => void;
}) {
  const gt = useGT();
  const format = useFormat();
  const tokenFacts = useTokenFacts();
  const contentRef = useRef<HTMLDivElement>(null);
  return (
    <HoverAnchorContext value={contentRef}>
      <ThreadDetailsSection
        headingId="thread-details-thread-usage-heading"
        title={gt`Thread usage`}
        showHeading={false}
      >
        <div ref={contentRef} className="flex flex-col gap-3 px-2.5 pt-1 pb-1.5">
          <div className="flex items-baseline justify-between gap-3 text-xs text-foreground/75">
            <h3 className={cn("text-foreground", THREAD_DETAILS_PANEL_HEADING_CLASS)}>
              {gt`This thread`}
            </h3>
            {!summary && !total ? <span>{gt`Unavailable`}</span> : null}
            {summary && summary.countedTurns < summary.finishedTurns ? (
              <Tooltip>
                <TooltipTrigger
                  render={<span tabIndex={0} className={cn("tabular-nums", FOCUS_CLASS)} />}
                >
                  {gt`${{ counted: summary.countedTurns }} of ${{ turns: summary.finishedTurns }} turns counted`}
                </TooltipTrigger>
                <HoverText>
                  {gt`The rest have no token count or no known price, or ran on an account without enough use to estimate.`}
                </HoverText>
              </Tooltip>
            ) : null}
          </div>
          {summary && shares ? (
            summary.accounts.map((usage, index) => (
              <div
                key={usage.account?.providerInstanceId ?? "tokens"}
                className={cn("flex flex-col gap-1.5", index > 0 && "pt-2")}
              >
                {usage.account && summary.accounts.length > 1 ? (
                  <AccountName environmentId={environmentId} account={usage.account} />
                ) : null}
                <AccountUsage
                  environmentId={environmentId}
                  usage={usage}
                  shares={shares}
                  total={total}
                  onShowMessage={onShowMessage}
                />
              </div>
            ))
          ) : total ? (
            <dl>
              <Figure
                large
                value={format.tokens(total.totalTokens)}
                label={gt`tokens`}
                hoverText={<Facts groups={[tokenFacts(total)]} />}
              />
            </dl>
          ) : null}
        </div>
      </ThreadDetailsSection>
    </HoverAnchorContext>
  );
}
