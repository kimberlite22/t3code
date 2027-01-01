import { useAtomValue } from "@effect/atom-react";
import {
  detectSwarmMentionTrigger,
  normalizeSwarmAgentName,
  SWARM_COORDINATOR,
  SWARM_EVERYONE,
  swarmMentions,
  swarmMentionTargets,
} from "@t3tools/client-runtime/swarm";
import type { EnvironmentId } from "@t3tools/contracts/baseSchemas";
import type { ScopedThreadRef } from "@t3tools/contracts/environment";
import type { ServerProviderSkill } from "@t3tools/contracts/server";
import type { SwarmDetails } from "@t3tools/contracts/swarm";
import * as Schema from "effect/Schema";
import { T, useGT, useMessages } from "gt-react";
import {
  ChevronDownIcon,
  CornerUpRightIcon,
  ListPlusIcon,
  PlusIcon,
  TriangleAlertIcon,
} from "lucide-react";
import { type RefObject, useEffect, useId, useRef, useState } from "react";

import { useLocalStorage } from "~/hooks/useLocalStorage";
import { useEnvironmentIdentificationMode } from "~/hooks/useSettings";
import { useHasSoftwareKeyboard, useSoftwareKeyboardOpen } from "~/hooks/useSoftwareKeyboardOpen";
import { isMacPlatform } from "~/lib/utils";
import { useShortcutModifierState } from "~/shortcutModifierState";
import { useQuietThreadShell } from "~/state/entities";
import { formatEnvironmentQueryError } from "~/state/query";
import { serverEnvironment } from "~/state/server";
import { swarmDraftKey, useSwarmViewStore } from "~/state/swarmViewStore";
import { useAtomCommand } from "~/state/use-atom-command";
import { ComposerBanner } from "../chat/ComposerBanner";
import { composerSuggestionOptionId } from "../chat/ComposerCommandMenu";
import { ComposerCommandMenuLayer } from "../chat/ComposerCommandMenuLayer";
import { ComposerControl, ComposerControlIcon } from "../chat/ComposerControl";
import { composerMainSurfaceClassName, ComposerSurface } from "../chat/ComposerSurface";
import { EMPTY_COMPOSER_CONTEXT_RECORDS } from "../composerContextPresentation";
import {
  type ComposerPromptEditorHandle,
  ComposerPromptEditorTiptap,
} from "../ComposerPromptEditorTiptap";
import { StageBackdropButtonArt, useSidebarStageBackdropVariant } from "../SidebarStageBackdrop";
import { Button } from "../ui/button";
import { Menu, MenuPopup, MenuRadioGroup, MenuRadioItem, MenuTrigger } from "../ui/menu";
import { Tooltip, TooltipPopup, TooltipTrigger } from "../ui/tooltip";
import {
  SwarmAddAgentForm,
  SwarmAgentModelControls,
  useSwarmAgentModel,
} from "./SwarmAddAgentForm";
import {
  type SwarmMentionItem,
  swarmMentionItemName,
  swarmMentionItems,
  SwarmMentionMenu,
} from "./SwarmMentionMenu";
import { useModelLabel } from "./useSwarmModel";

const DELIVERY_MODE_KEY = "t3code:swarm-delivery-mode";
const DeliveryMode = Schema.Literals(["wake", "steer"]);
const NO_SKILLS: ReadonlyArray<ServerProviderSkill> = [];
// Pasted text goes in as typed; this composer takes no attachments.
const keepPaste = () => {};

export interface SwarmComposerProps {
  readonly environmentId: EnvironmentId;
  readonly threadRef: ScopedThreadRef;
  readonly details: SwarmDetails;
  readonly onSent: () => void;
  readonly onAgentAdded: () => void;
}

export function SwarmComposer(props: SwarmComposerProps) {
  const draftKey = swarmDraftKey(props.threadRef, props.details.swarm.swarmId);
  // Keyed, so an open form, an error or a send in flight never carries over to another swarm.
  return <Composer key={draftKey} draftKey={draftKey} {...props} />;
}

/** Waits a frame, so the editor holds the new text before the caret moves into it. */
function focusEditorAt(editorRef: RefObject<ComposerPromptEditorHandle | null>, cursor: number) {
  window.requestAnimationFrame(() => editorRef.current?.focusAt(cursor));
}

/** A reply or mention goes at the start or the caret, spaced from what is around it. */
function insertIntoDraft(
  draft: string,
  insert: { readonly text: string; readonly prepend?: boolean },
  caret: number,
) {
  const { text, prepend = false } = insert;
  if (prepend && draft.startsWith(text)) return { draft, cursor: text.length };
  const at = prepend ? 0 : Math.min(caret, draft.length);
  const before = draft.slice(0, at);
  const after = draft.slice(at);
  const lead =
    before === "" || (text.startsWith(">") ? before.endsWith("\n") : /\s$/.test(before))
      ? ""
      : text.startsWith(">")
        ? "\n\n"
        : " ";
  const tail = /\s$/.test(text) || /^\s/.test(after) ? "" : " ";
  const inserted = `${lead}${text}${tail}`;
  return { draft: `${before}${inserted}${after}`, cursor: at + inserted.length };
}

function withoutMention(text: string, name: string): string {
  let result = text;
  for (const mention of swarmMentions(text).toReversed()) {
    if (mention.name !== name) continue;
    const end = mention.index + mention.text.length;
    result = result.slice(0, mention.index) + result.slice(result[end] === " " ? end + 1 : end);
  }
  return result.trim();
}

interface AddForm {
  readonly name: string;
  readonly brief: string;
  /** The brief is the draft's text, so adding the agent takes it out of the draft. */
  readonly fromDraft: boolean;
}

function Composer({
  environmentId,
  threadRef,
  details,
  onSent,
  onAgentAdded,
  draftKey,
}: SwarmComposerProps & { draftKey: string }) {
  const gt = useGT();
  const m = useMessages();
  const { swarmId, projectId } = details.swarm;
  const draft = useSwarmViewStore((state) => state.draftBySwarm[draftKey] ?? "");
  const setDraft = useSwarmViewStore((state) => state.setDraft);
  const insertRequest = useSwarmViewStore((state) => state.insertRequestBySwarm[draftKey]);
  const addRequest = useSwarmViewStore((state) => state.addAgentRequestBySwarm[draftKey]);
  const post = useAtomCommand(serverEnvironment.swarmPost, { reportFailure: false });
  const mayPost = useAtomValue(serverEnvironment.swarmPost.permissionAtom(environmentId));
  const mayAdd = useAtomValue(
    serverEnvironment.swarmControl.permissionAtom(environmentId, { action: "add" }),
  );
  const coordinating = useQuietThreadShell(threadRef)?.source.activityRunStatus != null;
  const agentModel = useSwarmAgentModel(threadRef, projectId, draftKey);
  const newAgentModel = useModelLabel(environmentId, agentModel.selection)?.model ?? null;
  const [mode, setMode] = useLocalStorage(DELIVERY_MODE_KEY, "wake", DeliveryMode);
  const [cursor, setCursor] = useState(draft.length);
  const [focused, setFocused] = useState(false);
  const [dismissedAt, setDismissedAt] = useState<number | null>(null);
  const [highlight, setHighlight] = useState<{ query: string; id: string } | null>(null);
  const [form, setForm] = useState<AddForm | null>(null);
  const [seenAddRequest, setSeenAddRequest] = useState(0);
  const [addedNames, setAddedNames] = useState<ReadonlyArray<string>>([]);
  /** A send held back because the draft names someone who would not get it. */
  const [held, setHeld] = useState<{ draft: string; now: boolean } | null>(null);
  const [sending, setSending] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [menuAnchor, setMenuAnchor] = useState<HTMLDivElement | null>(null);
  const editorRef = useRef<ComposerPromptEditorHandle>(null);
  const listId = useId();
  const softwareKeyboardOpen = useSoftwareKeyboardOpen();
  const hasSoftwareKeyboard = useHasSoftwareKeyboard();
  const isMac = isMacPlatform(navigator.platform);
  const modifierHeld = useShortcutModifierState()[isMac ? "metaKey" : "ctrlKey"];
  const backdrop = useSidebarStageBackdropVariant(useEnvironmentIdentificationMode());

  const canPost = mayPost;
  const canAdd = mayAdd;
  const livePeers = details.peers.filter((peer) => peer.state !== "killed");
  const pendingNames = addedNames.filter((name) => !details.peers.some((p) => p.name === name));
  const liveMembers = [SWARM_COORDINATOR, ...livePeers.map((peer) => peer.name), ...pendingNames];
  const working = coordinating || livePeers.some((peer) => peer.state === "working");

  if (addRequest && addRequest.id !== seenAddRequest) {
    setSeenAddRequest(addRequest.id);
    if (canAdd) {
      setForm({
        name: normalizeSwarmAgentName(addRequest.initialName ?? ""),
        brief: addRequest.initialBrief ?? "",
        fromDraft: false,
      });
    }
  }
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- takes the one-shot add request out of the shared store once this form has read it
  useEffect(() => {
    if (addRequest) {
      useSwarmViewStore.getState().clearAddAgentRequest(draftKey, addRequest.id);
    }
  }, [addRequest, draftKey]);

  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- moves a reply or mention requested elsewhere in the app into the draft and focuses the editor
  useEffect(() => {
    if (!insertRequest) return;
    const store = useSwarmViewStore.getState();
    // Another composer for this swarm may have taken it already.
    if (store.insertRequestBySwarm[draftKey]?.id !== insertRequest.id) return;
    store.clearComposerInsert(draftKey, insertRequest.id);
    if (!canPost) return;
    const current = store.draftBySwarm[draftKey] ?? "";
    const caret = editorRef.current?.readSnapshot().cursor ?? current.length;
    const next = insertIntoDraft(current, insertRequest, caret);
    store.setDraft(draftKey, next.draft);
    focusEditorAt(editorRef, next.cursor);
  }, [insertRequest, draftKey, canPost]);

  const trigger = canPost ? detectSwarmMentionTrigger(draft, cursor) : null;
  const items =
    trigger === null || trigger.start === dismissedAt
      ? []
      : swarmMentionItems({ query: trigger.query, peers: details.peers, canAdd });
  const menuOpen = focused && items.length > 0;
  const activeItem = menuOpen
    ? (items.find((item) => highlight?.query === trigger?.query && item.id === highlight?.id) ??
      items[0])
    : undefined;

  const heldTargets =
    held !== null && held.draft === draft ? swarmMentionTargets(draft, liveMembers) : null;
  const unreached = heldTargets?.unknown ?? [];
  const stoppedNames = unreached.filter((name) => details.peers.some((p) => p.name === name));
  const missingNames = unreached.filter((name) => !stoppedNames.includes(name));
  const atNames = (names: ReadonlyArray<string>) => names.map((name) => `@${name}`).join(", ");

  const openForm = (next: AddForm) => {
    setHeld(null);
    setForm(next);
  };
  const closeForm = () => {
    setForm(null);
    focusEditorAt(editorRef, cursor);
  };

  const selectItem = (item: SwarmMentionItem) => {
    if (trigger === null) return;
    const mention = `@${swarmMentionItemName(item)} `;
    const next = `${draft.slice(0, trigger.start)}${mention}${draft.slice(trigger.end).replace(/^ /, "")}`;
    const at = trigger.start + mention.length;
    setDraft(draftKey, next);
    setCursor(at);
    if (item.type === "add") {
      openForm({ name: item.name, brief: withoutMention(next, item.name), fromDraft: true });
    } else {
      focusEditorAt(editorRef, at);
    }
  };

  const agentAdded = (name: string) => {
    setAddedNames((names) => [...names, name]);
    let at = cursor;
    if (form?.fromDraft) {
      const current = useSwarmViewStore.getState().draftBySwarm[draftKey] ?? "";
      const rest = withoutMention(current, form.name);
      // The brief went to the agent as its task, so it must not be posted again.
      const extra = form.brief ? rest.replace(form.brief, "").trim() : rest;
      const next = `@${name} ${extra}`;
      at = next.length;
      setDraft(draftKey, next);
      setCursor(at);
    }
    setForm(null);
    focusEditorAt(editorRef, at);
    onAgentAdded();
  };

  const send = async (now: boolean, confirmed = false) => {
    const text = draft.trim();
    if (!text || sending || !canPost) return;
    const targets = swarmMentionTargets(text, liveMembers);
    if (targets.unknown.length > 0 && !confirmed) {
      setHeld({ draft, now });
      return;
    }
    setHeld(null);
    setSending(true);
    setError(null);
    setDraft(draftKey, "");
    setCursor(0);
    const result = await post({
      environmentId,
      input: {
        swarmId,
        text,
        [now ? "steer" : mode]:
          targets.everyone || targets.mentioned.length === 0 ? [SWARM_EVERYONE] : targets.mentioned,
      },
    });
    setSending(false);
    if (result._tag === "Failure") {
      setError(formatEnvironmentQueryError(result.cause, m));
      // Whatever was typed while it was on its way stays below it.
      const typed = useSwarmViewStore.getState().draftBySwarm[draftKey] ?? "";
      const restored = typed === "" ? draft : `${text}\n${typed}`;
      setDraft(draftKey, restored);
      setCursor(restored.length);
      return;
    }
    onSent();
  };

  const onCommandKey = (key: string, event: KeyboardEvent) => {
    if (event.isComposing || event.keyCode === 229) return false;
    const modified = event.metaKey || event.ctrlKey;
    if (activeItem && trigger && !modified && !event.altKey && !event.shiftKey) {
      if (key === "ArrowDown" || key === "ArrowUp") {
        const step = key === "ArrowDown" ? 1 : -1;
        const index = (items.indexOf(activeItem) + step + items.length) % items.length;
        setHighlight({ query: trigger.query, id: items[index]!.id });
        return true;
      }
      if (key === "Enter" || key === "Tab") {
        selectItem(activeItem);
        return true;
      }
    }
    if (key === "Escape") {
      if (menuOpen && trigger) setDismissedAt(trigger.start);
      else if (unreached.length > 0) setHeld(null);
      else if (form) setForm(null);
      else return false;
      return true;
    }
    if (key !== "Enter" || event.shiftKey || event.altKey) return false;
    // A software keyboard's Enter is a newline, as in the chat composer.
    if (!modified && (softwareKeyboardOpen || (hasSoftwareKeyboard && event.code === ""))) {
      return false;
    }
    if (!event.repeat) void send(modified);
    return true;
  };

  // A draft stays readable when posting stops being possible under it.
  if (!canPost && draft === "" && !(canAdd && form)) return null;

  const sendNow = modifierHeld || mode === "steer";
  const shortcut = isMac ? "⌘Enter" : "Ctrl+Enter";
  const sendLabel = !working ? gt`Send` : sendNow ? gt`Send now` : gt`Send when they finish`;
  const sendTooltip =
    working && !sendNow ? gt`Send when they finish. ${{ shortcut }} sends now.` : sendLabel;

  return (
    <div className="shrink-0 px-3 pb-safe">
      <ComposerSurface.Shell className="mb-4 sm:mb-5">
        <ComposerSurface.Host>
          <div data-chat-composer-form="true" className="relative z-10 w-full min-w-0">
            {form && canAdd ? (
              <SwarmAddAgentForm
                key={`${form.name}\n${form.brief}`}
                environmentId={environmentId}
                swarmId={swarmId}
                peers={details.peers}
                pendingNames={pendingNames}
                model={agentModel}
                initialName={form.name}
                initialBrief={form.brief}
                onAdded={agentAdded}
                onClose={closeForm}
              />
            ) : null}
            {held && unreached.length > 0 ? (
              <ComposerBanner.Attachment>
                <ComposerBanner.Root variant="warning" role="alert">
                  <ComposerBanner.Row layout="wrap-actions">
                    <ComposerBanner.Icon>
                      <TriangleAlertIcon />
                    </ComposerBanner.Icon>
                    <ComposerBanner.Content className="flex-wrap gap-x-3">
                      {stoppedNames.length > 0 ? (
                        <span>{gt`Stopped: ${{ names: atNames(stoppedNames) }}`}</span>
                      ) : null}
                      {missingNames.length > 0 ? (
                        <span>{gt`No agent named ${{ names: atNames(missingNames) }}`}</span>
                      ) : null}
                    </ComposerBanner.Content>
                    <ComposerBanner.Actions>
                      {canAdd
                        ? missingNames.map((name) => (
                            <Button
                              key={name}
                              size="xs"
                              variant="outline"
                              onClick={() =>
                                openForm({
                                  name,
                                  brief: withoutMention(draft, name),
                                  fromDraft: true,
                                })
                              }
                            >
                              {gt`Add @${{ name }}`}
                            </Button>
                          ))
                        : null}
                      <Button
                        size="xs"
                        variant="ghost"
                        disabled={sending}
                        onClick={() => void send(held.now, true)}
                      >
                        {heldTargets && (heldTargets.everyone || heldTargets.mentioned.length > 0)
                          ? gt`Send anyway`
                          : gt`Send to everyone`}
                      </Button>
                    </ComposerBanner.Actions>
                  </ComposerBanner.Row>
                </ComposerBanner.Root>
              </ComposerBanner.Attachment>
            ) : null}
            <div data-chat-composer-main-surface="true" className={composerMainSurfaceClassName()}>
              <div className="rounded-2xl">
                <div
                  ref={setMenuAnchor}
                  className="relative px-4 pt-3.5 pb-2 sm:pt-4"
                  onFocus={() => setFocused(true)}
                  onBlur={(event) => {
                    if (!event.currentTarget.contains(event.relatedTarget)) setFocused(false);
                  }}
                >
                  {menuOpen && trigger ? (
                    <ComposerCommandMenuLayer anchor={menuAnchor}>
                      <SwarmMentionMenu
                        listId={listId}
                        items={items}
                        activeId={activeItem?.id ?? null}
                        details={details}
                        threadRef={threadRef}
                        newAgentModel={newAgentModel}
                        onHighlight={(id) => setHighlight({ query: trigger.query, id })}
                        onSelect={selectItem}
                      />
                    </ComposerCommandMenuLayer>
                  ) : null}
                  <ComposerPromptEditorTiptap
                    draftKey={draftKey}
                    literalText
                    value={draft}
                    cursor={cursor}
                    editorRef={editorRef}
                    contextRecords={EMPTY_COMPOSER_CONTEXT_RECORDS}
                    skills={NO_SKILLS}
                    disabled={!canPost}
                    ariaLabel={gt`Message the swarm`}
                    placeholder={
                      canAdd
                        ? gt`Message everyone. Type @ to pick or add an agent`
                        : gt`Message everyone. Type @ to pick an agent`
                    }
                    suggestionListId={listId}
                    activeSuggestionId={
                      activeItem ? composerSuggestionOptionId(listId, activeItem.id) : undefined
                    }
                    onPaste={keepPaste}
                    onChange={(value, nextCursor) => {
                      setDraft(draftKey, value);
                      setCursor(nextCursor);
                      // Escape closes the menu for one `@`, not for the next one.
                      if (detectSwarmMentionTrigger(value, nextCursor)?.start !== dismissedAt) {
                        setDismissedAt(null);
                      }
                    }}
                    onCommandKeyDown={onCommandKey}
                  />
                </div>
                {error === null ? null : (
                  <p
                    role="alert"
                    className="px-4 pb-1.5 text-destructive-foreground text-xs wrap-anywhere"
                  >
                    {error}
                  </p>
                )}
                <div
                  data-chat-composer-footer="true"
                  className="flex min-w-0 flex-nowrap items-center gap-2 overflow-visible px-2 pb-2"
                >
                  <div className="flex min-w-0 flex-1 items-center gap-0.5">
                    {canAdd ? (
                      <ComposerControl
                        aria-pressed={form !== null}
                        aria-label={gt`Add agent`}
                        onClick={() =>
                          form ? closeForm() : openForm({ name: "", brief: "", fromDraft: false })
                        }
                      >
                        <ComposerControlIcon icon={PlusIcon} />
                        <span
                          data-composer-control-label
                          className="@max-[520px]/composer-surface:sr-only"
                        >
                          <T>Add agent</T>
                        </span>
                      </ComposerControl>
                    ) : null}
                    {/* The open form has its own copy of these. */}
                    {canAdd && !form ? <SwarmAgentModelControls model={agentModel} /> : null}
                    {canPost ? null : (
                      <span className="px-2 text-muted-foreground text-xs">{gt`Read only`}</span>
                    )}
                  </div>
                  {canPost ? (
                    <Menu>
                      <MenuTrigger
                        render={
                          <ComposerControl
                            aria-label={
                              mode === "steer"
                                ? gt`Delivery: Send now`
                                : gt`Delivery: When they finish`
                            }
                          />
                        }
                      >
                        <ComposerControlIcon
                          icon={mode === "steer" ? CornerUpRightIcon : ListPlusIcon}
                        />
                        <span
                          data-composer-control-label
                          className="@max-[420px]/composer-surface:sr-only"
                        >
                          {mode === "steer" ? <T>Send now</T> : <T>When they finish</T>}
                        </span>
                        <ChevronDownIcon aria-hidden data-composer-control-chevron />
                      </MenuTrigger>
                      <MenuPopup
                        side="top"
                        align="end"
                        finalFocus={() => {
                          editorRef.current?.focus();
                          return false;
                        }}
                      >
                        <MenuRadioGroup
                          value={mode}
                          onValueChange={(value) => setMode(value === "steer" ? "steer" : "wake")}
                        >
                          <MenuRadioItem value="wake" closeOnClick>
                            <T>When they finish</T>
                            <span className="block text-secondary-label text-xs">
                              <T>They read it after what they are doing now</T>
                            </span>
                          </MenuRadioItem>
                          <MenuRadioItem value="steer" closeOnClick>
                            <T>Send now</T>
                            <span className="block text-secondary-label text-xs">
                              <T>They read it in the middle of their work</T>
                            </span>
                          </MenuRadioItem>
                        </MenuRadioGroup>
                      </MenuPopup>
                    </Menu>
                  ) : null}
                  <Tooltip>
                    <TooltipTrigger render={<span className="inline-flex" />}>
                      <button
                        type="button"
                        aria-label={sendLabel}
                        aria-busy={sending || undefined}
                        disabled={!draft.trim() || sending || !canPost}
                        // Keeps the caret in the editor, as the chat composer does on phones.
                        onPointerDown={(event) => event.preventDefault()}
                        onClick={(event) => void send(event.metaKey || event.ctrlKey)}
                        className={
                          backdrop
                            ? "relative isolate flex h-9 w-9 items-center justify-center overflow-hidden rounded-full bg-transparent text-white shadow-xs transition-all duration-150 enabled:cursor-pointer enabled:shadow-black/24 enabled:inset-shadow-control-highlight hover:scale-105 enabled:hover:brightness-110 active:inset-shadow-control-pressed active:shadow-none disabled:pointer-events-none disabled:opacity-64 disabled:shadow-none disabled:hover:scale-100 sm:h-8 sm:w-8 [&_svg]:pointer-events-none"
                            : "relative isolate flex h-9 w-9 items-center justify-center overflow-hidden rounded-full bg-message-action text-message-action-foreground shadow-xs transition-all duration-150 enabled:cursor-pointer enabled:shadow-message-action/24 enabled:inset-shadow-control-highlight hover:scale-105 hover:bg-message-action-hover active:inset-shadow-control-pressed active:shadow-none disabled:pointer-events-none disabled:bg-foreground/12 disabled:text-muted-foreground disabled:shadow-none disabled:hover:scale-100 sm:h-8 sm:w-8 [&_svg]:pointer-events-none"
                        }
                      >
                        {backdrop ? (
                          <span className="pointer-events-none absolute inset-0 -z-10" aria-hidden>
                            <StageBackdropButtonArt variant={backdrop} />
                          </span>
                        ) : null}
                        {working && !sendNow ? (
                          <ListPlusIcon className="size-4" aria-hidden />
                        ) : working ? (
                          <CornerUpRightIcon className="size-4" aria-hidden />
                        ) : (
                          <svg width="14" height="14" viewBox="0 0 14 14" fill="none" aria-hidden>
                            <path
                              d="M7 11.5V2.5M7 2.5L3 6.5M7 2.5L11 6.5"
                              stroke="currentColor"
                              strokeWidth="1.8"
                              strokeLinecap="round"
                              strokeLinejoin="round"
                            />
                          </svg>
                        )}
                      </button>
                    </TooltipTrigger>
                    <TooltipPopup>{sendTooltip}</TooltipPopup>
                  </Tooltip>
                </div>
              </div>
            </div>
          </div>
        </ComposerSurface.Host>
      </ComposerSurface.Shell>
    </div>
  );
}
