import { scopedThreadKey } from "@t3tools/client-runtime/environment";
import type { ScopedThreadRef } from "@t3tools/contracts/environment";
import { create } from "zustand";

export type SwarmMainViewMode = "swarm" | "chat";

export interface SwarmComposerInsertRequest {
  readonly id: number;
  readonly text: string;
  /** True when inserting at the start as a reply/quote rather than appending at the caret. */
  readonly prepend?: boolean;
}

export interface SwarmAddAgentRequest {
  readonly id: number;
  readonly initialName?: string;
  readonly initialBrief?: string;
}

export interface SwarmEndRequest {
  readonly id: number;
  readonly swarmId: string;
  readonly action?: "settle" | "unsettle";
}

interface SwarmThreadUiState {
  readonly mainView: SwarmMainViewMode;
  readonly selectedSwarmId: string | null;
  readonly mapOpen: boolean;
}

const DEFAULT_THREAD_UI: SwarmThreadUiState = {
  mainView: "swarm",
  selectedSwarmId: null,
  mapOpen: false,
};

interface SwarmViewStoreState {
  readonly byThread: Readonly<Record<string, SwarmThreadUiState>>;
  readonly draftBySwarm: Readonly<Record<string, string>>;
  readonly insertRequestBySwarm: Readonly<Record<string, SwarmComposerInsertRequest>>;
  readonly addAgentRequestBySwarm: Readonly<Record<string, SwarmAddAgentRequest>>;
  readonly endRequestByThread: Readonly<Record<string, SwarmEndRequest>>;
  readonly nextRequestId: number;
  getMainView: (threadRef: ScopedThreadRef) => SwarmMainViewMode;
  setMainView: (threadRef: ScopedThreadRef, mode: SwarmMainViewMode) => void;
  setSelectedSwarmId: (threadRef: ScopedThreadRef, swarmId: string | null) => void;
  setMapOpen: (threadRef: ScopedThreadRef, open: boolean) => void;
  toggleMapOpen: (threadRef: ScopedThreadRef) => void;
  setDraft: (swarmKey: string, text: string) => void;
  requestComposerInsert: (
    swarmKey: string,
    input: { readonly text: string; readonly prepend?: boolean },
  ) => void;
  clearComposerInsert: (swarmKey: string, id: number) => void;
  requestAddAgent: (
    swarmKey: string,
    input?: { readonly initialName?: string; readonly initialBrief?: string },
  ) => void;
  clearAddAgentRequest: (swarmKey: string, id: number) => void;
  requestEndSwarm: (
    threadRef: ScopedThreadRef,
    swarmId: string,
    action?: "settle" | "unsettle",
  ) => void;
  clearEndSwarmRequest: (threadRef: ScopedThreadRef, id: number) => void;
}

export const swarmDraftKey = (threadRef: ScopedThreadRef, swarmId: string): string =>
  `${scopedThreadKey(threadRef)}:${swarmId}`;

export const useSwarmViewStore = create<SwarmViewStoreState>((set, get) => ({
  byThread: {},
  draftBySwarm: {},
  insertRequestBySwarm: {},
  addAgentRequestBySwarm: {},
  endRequestByThread: {},
  nextRequestId: 1,
  getMainView: (threadRef) =>
    get().byThread[scopedThreadKey(threadRef)]?.mainView ?? DEFAULT_THREAD_UI.mainView,
  setMainView: (threadRef, mainView) =>
    set((state) => {
      const key = scopedThreadKey(threadRef);
      const current = state.byThread[key] ?? DEFAULT_THREAD_UI;
      const nextSelected = mainView === "swarm" ? null : current.selectedSwarmId;
      if (current.mainView === mainView && current.selectedSwarmId === nextSelected) return state;
      return {
        byThread: {
          ...state.byThread,
          [key]: { ...current, mainView, selectedSwarmId: nextSelected },
        },
      };
    }),
  setSelectedSwarmId: (threadRef, selectedSwarmId) =>
    set((state) => {
      const key = scopedThreadKey(threadRef);
      const current = state.byThread[key] ?? DEFAULT_THREAD_UI;
      if (current.selectedSwarmId === selectedSwarmId) return state;
      return { byThread: { ...state.byThread, [key]: { ...current, selectedSwarmId } } };
    }),
  setMapOpen: (threadRef, mapOpen) =>
    set((state) => {
      const key = scopedThreadKey(threadRef);
      const current = state.byThread[key] ?? DEFAULT_THREAD_UI;
      if (current.mapOpen === mapOpen) return state;
      return { byThread: { ...state.byThread, [key]: { ...current, mapOpen } } };
    }),
  toggleMapOpen: (threadRef) => {
    const key = scopedThreadKey(threadRef);
    const current = get().byThread[key] ?? DEFAULT_THREAD_UI;
    get().setMapOpen(threadRef, !current.mapOpen);
  },
  setDraft: (swarmKey, text) =>
    set((state) => {
      if ((state.draftBySwarm[swarmKey] ?? "") === text) return state;
      if (text === "") {
        const { [swarmKey]: _, ...rest } = state.draftBySwarm;
        return { draftBySwarm: rest };
      }
      return { draftBySwarm: { ...state.draftBySwarm, [swarmKey]: text } };
    }),
  requestComposerInsert: (swarmKey, input) =>
    set((state) => ({
      nextRequestId: state.nextRequestId + 1,
      insertRequestBySwarm: {
        ...state.insertRequestBySwarm,
        [swarmKey]: { id: state.nextRequestId, ...input },
      },
    })),
  clearComposerInsert: (swarmKey, id) =>
    set((state) => {
      if (state.insertRequestBySwarm[swarmKey]?.id !== id) return state;
      const { [swarmKey]: _, ...rest } = state.insertRequestBySwarm;
      return { insertRequestBySwarm: rest };
    }),
  requestAddAgent: (swarmKey, input) =>
    set((state) => ({
      nextRequestId: state.nextRequestId + 1,
      addAgentRequestBySwarm: {
        ...state.addAgentRequestBySwarm,
        [swarmKey]: { id: state.nextRequestId, ...input },
      },
    })),
  clearAddAgentRequest: (swarmKey, id) =>
    set((state) => {
      if (state.addAgentRequestBySwarm[swarmKey]?.id !== id) return state;
      const { [swarmKey]: _, ...rest } = state.addAgentRequestBySwarm;
      return { addAgentRequestBySwarm: rest };
    }),
  requestEndSwarm: (threadRef, swarmId, action = "settle") =>
    set((state) => {
      const key = scopedThreadKey(threadRef);
      const current = state.byThread[key] ?? DEFAULT_THREAD_UI;
      return {
        nextRequestId: state.nextRequestId + 1,
        byThread: {
          ...state.byThread,
          [key]: { ...current, mainView: "swarm", selectedSwarmId: swarmId },
        },
        endRequestByThread: {
          ...state.endRequestByThread,
          [key]: { id: state.nextRequestId, swarmId, action },
        },
      };
    }),
  clearEndSwarmRequest: (threadRef, id) =>
    set((state) => {
      const key = scopedThreadKey(threadRef);
      if (state.endRequestByThread[key]?.id !== id) return state;
      const { [key]: _, ...rest } = state.endRequestByThread;
      return { endRequestByThread: rest };
    }),
}));

export function useSwarmMainView(threadRef: ScopedThreadRef | null): SwarmMainViewMode {
  const key = threadRef === null ? null : scopedThreadKey(threadRef);
  return useSwarmViewStore((state) =>
    key === null ? DEFAULT_THREAD_UI.mainView : (state.byThread[key]?.mainView ?? "swarm"),
  );
}

export function useSwarmSelectedId(threadRef: ScopedThreadRef | null): string | null {
  const key = threadRef === null ? null : scopedThreadKey(threadRef);
  return useSwarmViewStore((state) =>
    key === null ? null : (state.byThread[key]?.selectedSwarmId ?? null),
  );
}

export function useSwarmMapOpen(threadRef: ScopedThreadRef | null): boolean {
  const key = threadRef === null ? null : scopedThreadKey(threadRef);
  return useSwarmViewStore((state) =>
    key === null ? false : (state.byThread[key]?.mapOpen ?? false),
  );
}
