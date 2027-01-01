import { useAtomValue } from "@effect/atom-react";
import { isValidSwarmAgentName, normalizeSwarmAgentName } from "@t3tools/client-runtime/swarm";
import type { EnvironmentId, ProjectId } from "@t3tools/contracts/baseSchemas";
import type { ModelSelection } from "@t3tools/contracts/modelSelection";
import type { ProviderInstanceId } from "@t3tools/contracts/providerInstance";
import type { ScopedThreadRef } from "@t3tools/contracts/environment";
import type { SwarmPeer } from "@t3tools/contracts/swarm";
import { createModelSelection } from "@t3tools/shared/model";
import { T, useGT, useMessages } from "gt-react";
import { XIcon } from "lucide-react";
import { useState } from "react";
import { create } from "zustand";

import { useEnvironmentSettings } from "~/hooks/useSettings";
import { getAppModelOptionsForInstance, selectsPlanAgent } from "~/modelSelection";
import { NO_PROVIDER_MODEL_SELECTION, providerInstanceEntriesFor } from "~/providerInstances";
import { useQuietThreadShell } from "~/state/entities";
import { formatEnvironmentQueryError } from "~/state/query";
import { providersIgnoringCheckedAtAtom, serverEnvironment } from "~/state/server";
import { useAtomCommand } from "~/state/use-atom-command";
import { ComposerBanner } from "../chat/ComposerBanner";
import { ProviderModelPicker } from "../chat/ProviderModelPicker";
import { TraitsPicker } from "../chat/TraitsPicker";
import { Button } from "../ui/button";
import { Input } from "../ui/input";
import { Textarea } from "../ui/textarea";
import { Toggle, ToggleGroup } from "../ui/toggle-group";
import { Tooltip, TooltipPopup, TooltipTrigger } from "../ui/tooltip";

/** The model picked for new agents, kept per swarm so it survives leaving the swarm view. */
const useAgentModelPicks = create<{
  readonly bySwarm: Readonly<Record<string, ModelSelection>>;
  readonly pick: (swarmKey: string, selection: ModelSelection) => void;
}>((set) => ({
  bySwarm: {},
  pick: (swarmKey, selection) =>
    set((state) => ({ bySwarm: { ...state.bySwarm, [swarmKey]: selection } })),
}));

/** The model new agents start with: the one picked here, else the coordinator's. */
export function useSwarmAgentModel(
  threadRef: ScopedThreadRef,
  projectId: ProjectId,
  swarmKey: string,
) {
  const picked = useAgentModelPicks((state) => state.bySwarm[swarmKey]);
  const pick = useAgentModelPicks((state) => state.pick);
  const coordinator = useQuietThreadShell(threadRef)?.modelSelection;
  const settings = useEnvironmentSettings(threadRef.environmentId);
  const providers = useAtomValue(providersIgnoringCheckedAtAtom(threadRef.environmentId));
  const selection = picked ?? coordinator ?? null;
  const entries = providerInstanceEntriesFor(providers, settings, projectId);
  const optionsByInstance = new Map(
    entries.map((entry) => [
      entry.instanceId,
      getAppModelOptionsForInstance(
        settings,
        entry,
        entry.instanceId === selection?.instanceId ? selection.model : null,
        { keepHiddenSelection: true },
      ),
    ]),
  );
  return {
    environmentId: threadRef.environmentId,
    selection,
    entries,
    optionsByInstance,
    pick: (next: ModelSelection) => pick(swarmKey, next),
  };
}

export function SwarmAgentModelControls({
  model,
  disabled = false,
}: {
  model: ReturnType<typeof useSwarmAgentModel>;
  disabled?: boolean;
}) {
  const gt = useGT();
  const { selection, entries } = model;
  const shown = selection ?? NO_PROVIDER_MODEL_SELECTION;
  const entry = entries.find((candidate) => candidate.instanceId === shown.instanceId);
  return (
    <>
      <ProviderModelPicker
        environmentId={model.environmentId}
        activeInstanceId={shown.instanceId}
        model={shown.model}
        lockedProvider={null}
        instanceEntries={entries}
        modelOptionsByInstance={model.optionsByInstance}
        isComposerOwned={false}
        disabled={disabled}
        settingLabel={gt`Model for new agents: ${{ model: shown.model }}`}
        onInstanceModelChange={(instanceId: ProviderInstanceId, slug: string) => {
          // Picking the same model again keeps its effort and other options.
          if (instanceId === shown.instanceId && slug === shown.model) return;
          model.pick(createModelSelection(instanceId, slug));
        }}
      />
      {selection && entry ? (
        <TraitsPicker
          provider={entry.driverKind}
          instanceId={entry.instanceId}
          models={entry.models}
          model={selection.model}
          modelOptions={selection.options ?? []}
          allowPromptInjectedEffort={false}
          includePlanAgent={selectsPlanAgent(selection.options)}
          disabled={disabled}
          onModelOptionsChange={(options) =>
            model.pick(createModelSelection(selection.instanceId, selection.model, options))
          }
        />
      ) : null}
    </>
  );
}

/** Adds an agent from the composer, drawn as a drawer attached to it. */
export function SwarmAddAgentForm({
  environmentId,
  swarmId,
  peers,
  pendingNames,
  model,
  initialName,
  initialBrief,
  onAdded,
  onClose,
}: {
  environmentId: EnvironmentId;
  swarmId: string;
  peers: ReadonlyArray<SwarmPeer>;
  /** Agents added from here that `peers` does not list yet. */
  pendingNames: ReadonlyArray<string>;
  model: ReturnType<typeof useSwarmAgentModel>;
  initialName: string;
  initialBrief: string;
  onAdded: (name: string) => void;
  onClose: () => void;
}) {
  const gt = useGT();
  const m = useMessages();
  const control = useAtomCommand(serverEnvironment.swarmControl, { reportFailure: false });
  const canUseWorktree = useAtomValue(
    serverEnvironment.swarmControl.permissionAtom(environmentId, {
      action: "add",
      workspace: "worktree",
    }),
  );
  const [name, setName] = useState(initialName);
  const [brief, setBrief] = useState(initialBrief);
  const [workspace, setWorkspace] = useState<"inherit" | "worktree">("inherit");
  const [adding, setAdding] = useState(false);
  const [error, setError] = useState<string | null>(null);

  const agentName = normalizeSwarmAgentName(name);
  const existing = peers.find((peer) => peer.name === agentName);
  const nameError =
    name === ""
      ? null
      : existing?.state === "killed"
        ? gt`A stopped agent already used that name.`
        : existing || pendingNames.includes(agentName)
          ? gt`That name is taken.`
          : isValidSwarmAgentName(agentName)
            ? null
            : gt`coordinator, user and everyone are reserved. Use letters, digits, - or _.`;
  const ready = name !== "" && nameError === null && brief.trim() !== "";

  const submit = async () => {
    if (!ready || adding) return;
    setAdding(true);
    setError(null);
    const { selection } = model;
    const result = await control({
      environmentId,
      input: {
        swarmId,
        action: "add",
        name: agentName,
        brief: brief.trim(),
        workspace,
        // Without a target the server copies the coordinator's model.
        ...(selection
          ? {
              target: {
                providerInstanceId: selection.instanceId,
                model: selection.model,
                options: selection.options ?? [],
              },
            }
          : {}),
      },
    });
    setAdding(false);
    if (result._tag === "Failure") {
      setError(formatEnvironmentQueryError(result.cause, m));
      return;
    }
    onAdded(agentName);
  };

  const worktreeToggle = (
    <Toggle value="worktree" disabled={!canUseWorktree || adding}>
      <T>New worktree</T>
    </Toggle>
  );

  return (
    <ComposerBanner.Attachment>
      <ComposerBanner.Root density="spacious">
        <form
          aria-label={gt`Add an agent`}
          className="flex flex-col gap-2 pt-0.5"
          onSubmit={(event) => {
            event.preventDefault();
            void submit();
          }}
          onKeyDown={(event) => {
            // Keys from the pickers' popups bubble here too; only the form's own count.
            if (!(event.target instanceof Node) || !event.currentTarget.contains(event.target)) {
              return;
            }
            if (event.nativeEvent.isComposing || event.keyCode === 229) return;
            if (event.key === "Escape" && !adding) {
              event.preventDefault();
              event.stopPropagation();
              onClose();
              return;
            }
            if (event.key === "Enter" && (event.metaKey || event.ctrlKey)) {
              event.preventDefault();
              if (!event.repeat) void submit();
            }
          }}
        >
          <div className="flex items-center gap-2">
            <span className="min-w-0 flex-1 font-medium text-foreground text-sm">
              <T>Add an agent</T>
            </span>
            <Button
              type="button"
              size="icon-xs"
              variant="ghost"
              aria-label={gt`Close`}
              disabled={adding}
              onClick={onClose}
            >
              <XIcon aria-hidden />
            </Button>
          </div>
          <Input
            size="sm"
            aria-label={gt`Name`}
            aria-invalid={nameError !== null}
            placeholder={gt`Name`}
            autoComplete="off"
            spellCheck={false}
            autoFocus={initialName === ""}
            readOnly={adding}
            value={name}
            onChange={(event) =>
              setName(
                event.target.value
                  .toLowerCase()
                  .replace(/^@+/, "")
                  .replace(/\s+/g, "-")
                  .replace(/[^a-z0-9_-]/g, "")
                  .slice(0, 24),
              )
            }
          />
          {nameError === null ? null : (
            <p role="alert" className="text-destructive-foreground">
              {nameError}
            </p>
          )}
          <Textarea
            size="sm"
            rows={3}
            aria-label={gt`Task`}
            placeholder={gt`What should this agent do?`}
            autoFocus={initialName !== ""}
            readOnly={adding}
            value={brief}
            onChange={(event) => setBrief(event.target.value)}
          />
          {error === null ? null : (
            <p role="alert" className="text-destructive-foreground wrap-anywhere">
              {error}
            </p>
          )}
          <div className="flex flex-wrap items-center gap-1.5">
            <SwarmAgentModelControls model={model} disabled={adding} />
            <ToggleGroup
              aria-label={gt`Workspace`}
              value={[workspace]}
              onValueChange={(next) => {
                if (next[0] === "inherit" || next[0] === "worktree") setWorkspace(next[0]);
              }}
            >
              <Toggle value="inherit" disabled={adding}>
                <T>Shared checkout</T>
              </Toggle>
              {canUseWorktree ? (
                worktreeToggle
              ) : (
                <Tooltip>
                  <TooltipTrigger render={<span className="inline-flex" />}>
                    {worktreeToggle}
                  </TooltipTrigger>
                  <TooltipPopup>
                    <T>You need source control write access to create a worktree.</T>
                  </TooltipPopup>
                </Tooltip>
              )}
            </ToggleGroup>
            <div className="ms-auto flex items-center gap-1.5">
              <Button type="button" size="xs" variant="ghost" disabled={adding} onClick={onClose}>
                <T>Cancel</T>
              </Button>
              <Button type="submit" size="xs" disabled={!ready || adding}>
                {adding ? gt`Adding…` : error === null ? gt`Add agent` : gt`Retry`}
              </Button>
            </div>
          </div>
        </form>
      </ComposerBanner.Root>
    </ComposerBanner.Attachment>
  );
}
