// Reactive view store for live context usage per session, Context Inspector modal state, and prompt templates.

import type { SessionId } from "@sokami/contracts";
import type { PromptTemplateEntry } from "@sokami/host-prompts/protocol";
import type { ContextInspection, ContextUsageSummary } from "@sokami/host-sessions/protocol";
import { defineStore } from "@sokami/store";

export interface ContextViewSnapshot {
  readonly usageBySession: Readonly<Record<string, ContextUsageSummary>>;
  readonly inspectorOpen: boolean;
  readonly inspectorSessionId: SessionId | null;
  readonly inspection: ContextInspection | null;
  readonly loadingInspection: boolean;
  readonly compactingSessionIds: readonly SessionId[];
  readonly promptDefaults: Readonly<Record<"system" | "compaction" | "title", string>>;
  readonly promptTemplates: readonly PromptTemplateEntry[];
  readonly activePreset: string | null;
  readonly presets: readonly string[];
}

export function createContextViewStore() {
  return defineStore({
    init: (): ContextViewSnapshot => ({
      usageBySession: {},
      inspectorOpen: false,
      inspectorSessionId: null,
      inspection: null,
      loadingInspection: false,
      compactingSessionIds: [],
      promptDefaults: { system: "", compaction: "", title: "" },
      promptTemplates: [],
      activePreset: null,
      presets: [],
    }),
    actions: {
      setUsage: (state, sessionId: SessionId, usage: ContextUsageSummary) => ({
        ...state,
        usageBySession: { ...state.usageBySession, [sessionId]: usage },
      }),
      openInspector: (state, sessionId: SessionId) => ({
        ...state,
        inspectorOpen: true,
        inspectorSessionId: sessionId,
        // Clear previous session's snapshot so switching sessions never flashes stale context data!
        inspection: state.inspectorSessionId === sessionId ? state.inspection : null,
        loadingInspection: true,
      }),
      closeInspector: (state) => (state.inspectorOpen ? { ...state, inspectorOpen: false } : state),
      setInspection: (state, sessionId: SessionId, inspection: ContextInspection) => {
        const isInspectorTarget = state.inspectorSessionId === sessionId;
        return {
          ...state,
          loadingInspection: isInspectorTarget ? false : state.loadingInspection,
          inspection: isInspectorTarget ? inspection : state.inspection,
          usageBySession: { ...state.usageBySession, [sessionId]: inspection.usage },
        };
      },
      setLoadingInspection: (state, sessionId: SessionId, loading: boolean) => {
        if (state.inspectorSessionId !== sessionId) return state;
        return state.loadingInspection === loading ? state : { ...state, loadingInspection: loading };
      },
      setCompacting: (state, sessionId: SessionId, active: boolean) => {
        const exists = state.compactingSessionIds.includes(sessionId);
        if (active === exists) return state;
        return {
          ...state,
          compactingSessionIds: active
            ? [...state.compactingSessionIds, sessionId]
            : state.compactingSessionIds.filter((id) => id !== sessionId),
        };
      },
      setPromptData: (
        state,
        data: {
          defaults: Record<"system" | "compaction" | "title", string>;
          templates: PromptTemplateEntry[];
          activePreset: string | null;
          presets: string[];
        },
      ) => ({
        ...state,
        promptDefaults: data.defaults,
        promptTemplates: data.templates,
        activePreset: data.activePreset,
        presets: data.presets,
      }),
      dropSession: (state, sessionId: SessionId) => {
        const next = { ...state.usageBySession };
        delete next[sessionId];
        return {
          ...state,
          usageBySession: next,
          compactingSessionIds: state.compactingSessionIds.includes(sessionId)
            ? state.compactingSessionIds.filter((id) => id !== sessionId)
            : state.compactingSessionIds,
          ...(state.inspectorSessionId === sessionId
            ? { inspectorOpen: false, inspectorSessionId: null, inspection: null, loadingInspection: false }
            : {}),
        };
      },
    },
  });
}

export type ContextViewStore = ReturnType<typeof createContextViewStore>;
