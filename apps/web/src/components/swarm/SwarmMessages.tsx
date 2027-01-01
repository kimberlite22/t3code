import { useAtomValue } from "@effect/atom-react";
import {
  reachesEveryone,
  SWARM_COORDINATOR,
  SWARM_USER,
  swarmEvent,
  swarmFailure,
  swarmLook,
  swarmMember,
  swarmMessagePreview,
  swarmRecipients,
} from "@t3tools/client-runtime/swarm";
import type { EnvironmentId } from "@t3tools/contracts/baseSchemas";
import type { ScopedThreadRef } from "@t3tools/contracts/environment";
import type { SwarmDetails, SwarmMessage, SwarmPeer } from "@t3tools/contracts/swarm";
import { formatModelSlugName } from "@t3tools/shared/model";
import { T, useGT, Var } from "gt-react";
import { ArrowDownIcon, GitCommitHorizontalIcon, ReplyIcon, UserIcon } from "lucide-react";
import { Fragment, useRef, useState } from "react";

import { useClientSettings } from "~/hooks/useSettings";
import { cn } from "~/lib/utils";
import { serverEnvironment } from "~/state/server";
import { swarmDraftKey, useSwarmViewStore } from "~/state/swarmViewStore";
import { formatFullTimestamp, formatShortTimestamp } from "~/timestampFormat";
import { PullRequestGlyph } from "../pullRequest/pullRequestIcons";
import { Button, InlineButton } from "../ui/button";
import { SharedTooltipTrigger } from "../ui/shared-tooltip";
import { SwarmAgentTrigger } from "./SwarmAgentTrigger";
import { SwarmAvatar } from "./SwarmAvatar";
import { SwarmImage } from "./SwarmImage";
import { SwarmMarkdown, SwarmMemberLink, SwarmPlainText } from "./SwarmText";
import type { SwarmHistory } from "./useSwarmMessages";
import { useSwarmContextMenu } from "./useSwarmContextMenu";
import { joinedWith, useModelLabel, useSwarmModel } from "./useSwarmModel";

function MessageTime({ createdAt }: { createdAt: string }) {
  const format = useClientSettings((settings) => settings.timestampFormat);
  return (
    <SharedTooltipTrigger
      label={formatFullTimestamp(createdAt, format)}
      render={
        <time dateTime={createdAt} className="shrink-0 text-xs text-secondary-label tabular-nums" />
      }
    >
      {formatShortTimestamp(createdAt, format)}
    </SharedTooltipTrigger>
  );
}

function EventRow({
  message,
  details,
  threadRef,
}: {
  message: SwarmMessage;
  details: SwarmDetails;
  threadRef: ScopedThreadRef;
}) {
  const menu = useSwarmContextMenu();
  const event = swarmEvent(message);
  const joined =
    event.type === "joined" ? details.peers.find((peer) => peer.name === event.name) : undefined;
  const joinedModel = useModelLabel(
    joined?.environmentId ?? threadRef.environmentId,
    joined ? joinedWith(joined) : null,
  );
  const scope = { details, threadRef };
  const content = () => {
    switch (event.type) {
      case "joined":
        return (
          <T>
            <Var>
              <SwarmMemberLink
                {...scope}
                name={event.name}
                className="font-medium text-foreground"
              />
            </Var>{" "}
            joined, running <Var>{joinedModel?.model ?? formatModelSlugName(event.model)}</Var>
          </T>
        );
      case "stopped":
        return (
          <T>
            <Var>
              <SwarmMemberLink
                {...scope}
                name={event.name}
                className="font-medium text-foreground"
              />
            </Var>{" "}
            was stopped
          </T>
        );
      case "ended":
        return <T>The swarm was settled</T>;
      case "reopened":
        return <T>The swarm was unsettled</T>;
      case "quiet":
        return event.name === null ? (
          <T>
            No agent has been working for <Var>{event.minutes}</Var> min, so{" "}
            <Var>
              <SwarmMemberLink
                {...scope}
                name={SWARM_COORDINATOR}
                className="font-medium text-foreground"
              />
            </Var>{" "}
            was told
          </T>
        ) : (
          <T>
            <Var>
              <SwarmMemberLink
                {...scope}
                name={event.name}
                className="font-medium text-foreground"
              />
            </Var>{" "}
            has been silent for <Var>{event.minutes}</Var> min, so{" "}
            <Var>
              <SwarmMemberLink
                {...scope}
                name={SWARM_COORDINATOR}
                className="font-medium text-foreground"
              />
            </Var>{" "}
            was told
          </T>
        );
      case "other":
        return <SwarmPlainText {...scope} text={event.text} />;
    }
  };
  return (
    <li
      className="flex items-baseline gap-2 py-1.5 pl-9 text-xs text-secondary-label"
      onContextMenu={menu ? (event) => menu.openEventMenu(message, event) : undefined}
    >
      <span className="min-w-0 wrap-anywhere">{content()}</span>
      <span className="ms-auto shrink-0">
        <MessageTime createdAt={message.createdAt} />
      </span>
    </li>
  );
}

function Attachments({
  message,
  details,
  environmentId,
}: {
  message: SwarmMessage;
  details: SwarmDetails;
  environmentId: EnvironmentId;
}) {
  const gt = useGT();
  if (!message.attachments?.length) return null;
  return (
    <div className="mt-2 flex flex-wrap items-center gap-x-4 gap-y-2">
      {Array.from(message.attachments.entries(), ([index, file]) =>
        "commit" in file ? (
          <span
            key={index}
            aria-label={gt`Commit`}
            className="inline-flex min-w-0 items-center gap-1.5"
          >
            <GitCommitHorizontalIcon aria-hidden className="size-4 shrink-0 text-icon-muted" />
            <code className="font-mono text-xs wrap-anywhere select-text">
              {file.commit.slice(0, 10)}
            </code>
          </span>
        ) : "pr" in file ? (
          <a
            key={index}
            href={file.pr}
            target="_blank"
            rel="noopener noreferrer"
            className="inline-flex min-w-0 items-center gap-1.5 text-info-foreground hover:underline"
          >
            <PullRequestGlyph.pullRequest aria-hidden className="size-4 shrink-0" />
            <span className="wrap-anywhere">{file.pr.replace(/^https?:\/\/(?:www\.)?/, "")}</span>
          </a>
        ) : (
          <SwarmImage
            key={index}
            details={details}
            environmentId={environmentId}
            author={message.author}
            image={file.image}
          />
        ),
      )}
    </div>
  );
}

function AuthorModel({ member, peer }: { member: ScopedThreadRef; peer: SwarmPeer | undefined }) {
  const label = useSwarmModel(member, peer);
  return label && <span className="text-xs text-secondary-label">{label.model}</span>;
}

function MessageRow({
  message,
  details,
  threadRef,
  canPost,
}: {
  message: SwarmMessage;
  details: SwarmDetails;
  threadRef: ScopedThreadRef;
  canPost: boolean;
}) {
  const gt = useGT();
  const menu = useSwarmContextMenu();
  const [expanded, setExpanded] = useState(false);
  const failure = message.kind === "error" ? swarmFailure(message) : null;
  const author = failure?.name ?? message.author;
  const peer = details.peers.find((candidate) => candidate.name === author);
  const member = swarmMember(details, threadRef.environmentId, author);
  const recipients = swarmRecipients(message);
  const scope = { details, threadRef };
  const recipientLinks = recipients.map((name, index) => (
    <Fragment key={name}>
      {index === 0 ? null : ", "}
      <SwarmMemberLink {...scope} name={name}>
        {name === SWARM_USER ? gt({ context: "message recipient" })`you` : name}
      </SwarmMemberLink>
    </Fragment>
  ));
  const text = failure?.error ?? message.text;
  const preview = swarmMessagePreview(text);
  const canReply =
    canPost &&
    author !== SWARM_USER &&
    member !== null &&
    (author === SWARM_COORDINATOR || (peer !== undefined && peer.state !== "killed"));
  return (
    <li
      className="group/msg flex gap-3 py-2.5"
      onContextMenu={menu ? (event) => menu.openMessageMenu(message, event) : undefined}
    >
      {author === SWARM_USER || member === null ? (
        <UserIcon aria-hidden className="size-6 shrink-0 text-icon-muted" />
      ) : (
        <SwarmAgentTrigger
          panelRef={threadRef}
          peer={member}
          className="shrink-0 self-start rounded-sm"
          onContextMenu={menu ? (event) => menu.openMemberMenu(member, event) : undefined}
        >
          <SwarmAvatar look={swarmLook(details.peers, author)} size="small" />
        </SwarmAgentTrigger>
      )}
      <div className="min-w-0 flex-1">
        <div className="flex items-center gap-2">
          <div className="flex min-w-0 flex-1 flex-wrap items-baseline gap-x-1.5">
            <SwarmMemberLink {...scope} name={author} className="font-medium">
              {author === SWARM_USER ? <T>You</T> : author}
            </SwarmMemberLink>
            {member && <AuthorModel member={member} peer={peer} />}
            {failure !== null ? (
              <span className="text-destructive-foreground">
                {gt({ context: "agent status" })`Failed`}
              </span>
            ) : recipients.length === 0 ? null : (
              <span className="min-w-0 text-secondary-label">
                {reachesEveryone(message, recipients, details.peers) ? (
                  gt`to everyone`
                ) : (
                  <T>
                    to <Var>{recipientLinks}</Var>
                  </T>
                )}
              </span>
            )}
          </div>
          <div className="ms-auto flex shrink-0 items-center gap-1">
            {canReply ? (
              <span className="opacity-0 transition-opacity pointer-coarse:opacity-100 group-focus-within/msg:opacity-100 group-hover/msg:opacity-100 focus-within:opacity-100">
                <Button
                  size="icon-xs"
                  variant="ghost-muted"
                  aria-label={gt`Reply to ${{ author }}`}
                  onClick={() =>
                    useSwarmViewStore
                      .getState()
                      .requestComposerInsert(swarmDraftKey(threadRef, details.swarm.swarmId), {
                        text: `@${author} `,
                      })
                  }
                >
                  <ReplyIcon aria-hidden />
                </Button>
              </span>
            ) : null}
            <MessageTime createdAt={message.createdAt} />
          </div>
        </div>
        {failure !== null && (preview === null || expanded) ? (
          <p className="mt-0.5 leading-relaxed whitespace-pre-line text-destructive-foreground wrap-anywhere select-text">
            <SwarmPlainText {...scope} text={text} />
          </p>
        ) : preview === null || expanded ? (
          <div className="mt-0.5 select-text">
            <SwarmMarkdown {...scope} text={text} author={peer} />
          </div>
        ) : (
          <p
            className={cn(
              "mt-0.5 line-clamp-4 leading-relaxed whitespace-pre-line wrap-anywhere select-text",
              failure !== null && "text-destructive-foreground",
            )}
          >
            <SwarmPlainText {...scope} text={preview} />
          </p>
        )}
        {preview === null ? null : (
          <InlineButton onClick={() => setExpanded(!expanded)} aria-expanded={expanded}>
            {expanded ? <T>Show less</T> : <T>Read all</T>}
          </InlineButton>
        )}
        <Attachments message={message} details={details} environmentId={threadRef.environmentId} />
      </div>
    </li>
  );
}

export function SwarmMessages({
  details,
  threadRef,
  history,
}: {
  details: SwarmDetails;
  threadRef: ScopedThreadRef;
  history: SwarmHistory;
}) {
  const gt = useGT();
  const canPost = useAtomValue(serverEnvironment.swarmPost.permissionAtom(threadRef.environmentId));
  const scrollRef = useRef<HTMLDivElement>(null);
  const [scrolledUp, setScrolledUp] = useState(false);
  const [seenCount, setSeenCount] = useState(history.messages.length);
  const hasNewMessages = scrolledUp && history.messages.length > seenCount;

  const handleScroll = () => {
    const node = scrollRef.current;
    if (!node) return;
    const up = Math.abs(node.scrollTop) > 120;
    if (!up) {
      setScrolledUp(false);
      setSeenCount(history.messages.length);
    } else if (!scrolledUp) {
      setSeenCount(history.messages.length);
      setScrolledUp(true);
    }
  };

  const jumpToLatest = () => {
    scrollRef.current?.scrollTo({ top: 0, behavior: "smooth" });
    setScrolledUp(false);
    setSeenCount(history.messages.length);
  };

  return (
    <div className="relative flex min-h-0 flex-1 flex-col">
      {/* Reversed, so it opens at the newest message and stays there as more arrive. */}
      <div
        ref={scrollRef}
        onScroll={handleScroll}
        className="scrollbar-gutter-both flex min-h-0 flex-1 flex-col-reverse overflow-y-auto"
      >
        <div className="mx-auto mb-auto w-full max-w-(--chat-content-max-width) px-3 py-1 sm:px-6">
          {history.earlier ? (
            <div className="flex justify-center py-2">
              <Button
                variant="ghost"
                size="xs"
                disabled={history.loadingEarlier}
                onClick={history.earlier}
              >
                <T>Load earlier messages</T>
              </Button>
            </div>
          ) : null}
          {details.latestSeq === 0 ? (
            <p className="py-3 text-sm text-secondary-label">
              <T>The agents write to each other here. Nothing yet.</T>
            </p>
          ) : null}
          <ol
            aria-label={gt`Messages`}
            aria-busy={history.loadingLater || history.loadingEarlier || undefined}
          >
            {history.messages.map((message) =>
              message.kind === "system" ? (
                <EventRow
                  key={message.id}
                  message={message}
                  details={details}
                  threadRef={threadRef}
                />
              ) : (
                <MessageRow
                  key={message.id}
                  message={message}
                  details={details}
                  threadRef={threadRef}
                  canPost={canPost}
                />
              ),
            )}
          </ol>
          {history.later ? (
            <div className="flex justify-center py-2">
              <Button variant="ghost" size="xs" onClick={history.later}>
                <T>Load later messages</T>
              </Button>
            </div>
          ) : null}
        </div>
      </div>
      {hasNewMessages ? (
        <div className="pointer-events-none absolute inset-x-0 bottom-3 flex justify-center">
          <div className="pointer-events-auto">
            <Button size="xs" variant="outline" onClick={jumpToLatest}>
              <ArrowDownIcon aria-hidden />
              <T>New messages</T>
            </Button>
          </div>
        </div>
      ) : null}
    </div>
  );
}
