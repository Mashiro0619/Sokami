import type {
  ApprovalId,
  ClarificationId,
  ModelId,
  ProjectId,
  SessionId,
  SwarmId,
  SwarmTaskId,
} from "@sokami/contracts";
import type { Model, ModelProvider, ReasoningLevel, SupportedReasoningLevel } from "@sokami/host-models/protocol";
import type {
  ApprovalDecision,
  ClarificationAnswer,
  PendingApproval,
  PendingClarification,
  PendingPlan,
  PermissionCapabilities,
  PermissionMode,
  PlanDecision,
} from "@sokami/host-permissions/protocol";
import type { Project } from "@sokami/host-projects/protocol";
import type { QueuedMessage, SessionAction, SessionActionPolicy, SessionSummary } from "@sokami/host-sessions/protocol";
import type { SwarmSnapshot, SwarmTaskStatus } from "@sokami/host-swarm/protocol";
import { BOARD_PAGE_SIZE, createBoardDrafts, mergeBoard } from "@sokami/ui-desktop/lib/message-board";
import {
  Languages,
  Loader2,
  LogOut,
  Menu,
  MessageSquare,
  Moon,
  Paperclip,
  Plus,
  RefreshCw,
  Search,
  Send,
  Square,
  Sun,
  Trash2,
  Users,
  X,
} from "lucide-react";
import { type KeyboardEvent, useCallback, useEffect, useMemo, useRef, useState, useSyncExternalStore } from "react";
import { AuthScreen } from "./components/auth-screen.tsx";
import { ChatHistory, type HistoryAnchor } from "./components/chat-history.tsx";
import { ArtifactSandboxContext } from "./components/markdown-view.tsx";
import { PromptsBar } from "./components/prompts-bar.tsx";
import { SokamiLogo } from "./components/sokami-logo.tsx";
import { SwarmView } from "./components/swarm-view.tsx";
import { TodoStrip } from "./components/todo-strip.tsx";
import { createWebDrafts, type DraftKey, webDraftText } from "./drafts.ts";
import { createTranslator, detectInitialLocale, type WebLocale, type WebMessageKey } from "./i18n.ts";
import {
  type AuthFailureReason,
  type ConnectionSnapshot,
  isValidTokenFormat,
  normalizeServerUrl,
  SokamiRemoteClient,
} from "./rpc-client.ts";
import { SessionTimeline } from "./session-timeline.ts";
import { createWebUploads } from "./uploads.ts";

interface StoredCreds {
  readonly serverOrigin: string;
  readonly token: string;
}

const STORAGE_KEY_URL = "sokami.web.serverUrl";
const STORAGE_KEY_TOKEN = "sokami.web.token";
const STORAGE_KEY_THEME = "sokami.web.theme";
const STORAGE_KEY_LOCALE = "sokami.web.locale";

const PERM_KEYS: Record<PermissionMode, WebMessageKey> = {
  plan: "chat.mode.plan",
  ask: "chat.mode.ask",
  workspace_auto: "chat.mode.workspace_auto",
  auto_review: "chat.mode.auto_review",
  full_access: "chat.mode.full_access",
};

const REASONING_KEYS: Readonly<Record<string, WebMessageKey>> = {
  off: "chat.reasoning.off",
  minimal: "chat.reasoning.minimal",
  low: "chat.reasoning.low",
  medium: "chat.reasoning.medium",
  high: "chat.reasoning.high",
  xhigh: "chat.reasoning.xhigh",
  max: "chat.reasoning.max",
};

const AUTH_ERROR_KEYS: Record<AuthFailureReason, WebMessageKey> = {
  revoked: "auth.errorRevoked",
  unauthorized: "auth.errorUnauthorized",
  origin: "auth.errorOrigin",
};

function defaultServerUrl(): string {
  try {
    const saved = sessionStorage.getItem(STORAGE_KEY_URL) ?? localStorage.getItem(STORAGE_KEY_URL);
    if (saved) {
      const norm = normalizeServerUrl(saved);
      if (norm !== null) return norm;
    }
  } catch {
    // Ignore restricted storage.
  }
  if (
    typeof window !== "undefined" &&
    (window.location.protocol === "http:" || window.location.protocol === "https:")
  ) {
    return window.location.origin;
  }
  return "http://127.0.0.1:7420";
}

function loadStoredCreds(): StoredCreds | null {
  try {
    const ssToken = sessionStorage.getItem(STORAGE_KEY_TOKEN);
    const ssUrl = sessionStorage.getItem(STORAGE_KEY_URL);
    if (ssToken && ssUrl && isValidTokenFormat(ssToken)) {
      const origin = normalizeServerUrl(ssUrl);
      if (origin !== null) return { serverOrigin: origin, token: ssToken };
    }
    const lsToken = localStorage.getItem(STORAGE_KEY_TOKEN);
    const lsUrl = localStorage.getItem(STORAGE_KEY_URL);
    if (lsToken && lsUrl && isValidTokenFormat(lsToken)) {
      const origin = normalizeServerUrl(lsUrl);
      if (origin !== null) return { serverOrigin: origin, token: lsToken };
    }
  } catch {
    // Ignore storage errors.
  }
  return null;
}

function clearStoredToken(): void {
  try {
    sessionStorage.removeItem(STORAGE_KEY_TOKEN);
    localStorage.removeItem(STORAGE_KEY_TOKEN);
  } catch {
    // Ignore.
  }
}

function saveCreds(serverOrigin: string, token: string, remember: boolean): void {
  clearStoredToken();
  try {
    sessionStorage.removeItem(STORAGE_KEY_URL);
    localStorage.setItem(STORAGE_KEY_URL, serverOrigin);
    if (remember) {
      localStorage.setItem(STORAGE_KEY_TOKEN, token);
    } else {
      sessionStorage.setItem(STORAGE_KEY_URL, serverOrigin);
      sessionStorage.setItem(STORAGE_KEY_TOKEN, token);
    }
  } catch {
    // Ignore.
  }
}

function loadInitialTheme(): "dark" | "light" {
  try {
    const saved = localStorage.getItem(STORAGE_KEY_THEME);
    if (saved === "light" || saved === "dark") return saved;
  } catch {
    // Ignore.
  }
  return "dark";
}

function pickDefaultReasoning(levels: readonly SupportedReasoningLevel[]): ReasoningLevel {
  if (levels.length === 0) return "off";
  return levels.includes("medium") ? "medium" : (levels[0] ?? "off");
}

function flattenModels(
  providers: readonly ModelProvider[],
): Array<{ readonly model: Model; readonly providerName: string }> {
  const out: Array<{ readonly model: Model; readonly providerName: string }> = [];
  for (const provider of providers) {
    for (const model of provider.models) {
      out.push({ model, providerName: provider.name });
    }
  }
  return out;
}

function sortSessions(list: readonly SessionSummary[]): SessionSummary[] {
  return [...list].sort(
    (a, b) =>
      Number(a.archivedAt !== undefined) - Number(b.archivedAt !== undefined) ||
      Number(!!b.pinned) - Number(!!a.pinned) ||
      b.lastActivityAt - a.lastActivityAt ||
      a.id.localeCompare(b.id),
  );
}

export function App() {
  const [locale, setLocale] = useState<WebLocale>(() => detectInitialLocale());
  const [theme, setTheme] = useState<"dark" | "light">(() => loadInitialTheme());
  const [creds, setCreds] = useState<StoredCreds | null>(() => loadStoredCreds());
  const [authErrorReason, setAuthErrorReason] = useState<AuthFailureReason | null>(null);
  const [initialUrl, setInitialUrl] = useState<string>(() => defaultServerUrl());

  const [connState, setConnState] = useState<ConnectionSnapshot>({
    phase: "disconnected",
    retryInSeconds: 0,
    hostVersion: null,
    plugins: [],
    authFailure: null,
    lastError: null,
  });

  const [sessions, setSessions] = useState<SessionSummary[]>([]);
  const [actions, setActions] = useState<SessionActionPolicy | null>(null);
  const [projects, setProjects] = useState<Project[]>([]);
  const [providers, setProviders] = useState<ModelProvider[]>([]);
  const [activeSessionId, setActiveSessionId] = useState<SessionId | null>(null);
  const [timeline] = useState(() => new SessionTimeline());
  const {
    content,
    error: sessionLoadError,
    loading: loadingHistory,
  } = useSyncExternalStore(timeline.subscribe, timeline.getSnapshot);
  const [historyAnchors] = useState(() => new Map<SessionId, HistoryAnchor>());
  const [followRequest, requestFollow] = useState(0);
  const [permissions, setPermissions] = useState<PermissionCapabilities | null>();
  const [defaults, setDefaults] = useState<PermissionCapabilities | null>();
  const [approvals, setApprovals] = useState<PendingApproval[]>([]);
  const [clarifications, setClarifications] = useState<PendingClarification[]>([]);
  const [plans, setPlans] = useState<PendingPlan[]>([]);
  const [swarm, setSwarm] = useState<SwarmSnapshot | null>(null);
  const [swarmState, setSwarmState] = useState<"idle" | "loading" | "ready" | "error">("idle");
  const [queued, setQueued] = useState<QueuedMessage[]>([]);
  const [queueBusy, setQueueBusy] = useState<string | null>(null);
  const [activeTab, setActiveTab] = useState<"chat" | "swarm">("chat");

  const [search, setSearch] = useState("");
  const [sending, setSending] = useState(false);
  const [stopping, setStopping] = useState(false);
  const [deleting, setDeleting] = useState(false);
  const [drawerOpen, setDrawerOpen] = useState(false);
  const [deleteTarget, setDeleteTarget] = useState<SessionSummary | null>(null);
  const [bannerError, setBannerError] = useState<string | null>(null);

  const [newProjectId, setNewProjectId] = useState<string>("");
  const [newModelId, setNewModelId] = useState<string>("");
  const [newReasoning, setNewReasoning] = useState<ReasoningLevel>("off");
  const [draftPermMode, setDraftPermMode] = useState<PermissionMode | null>(null);

  const clientRef = useRef<SokamiRemoteClient | null>(null);
  const activeSessionRef = useRef<SessionId | null>(null);
  const inNewDraftRef = useRef(false);
  const sessionsRef = useRef<readonly SessionSummary[]>([]);
  sessionsRef.current = sessions;
  const swarmRef = useRef<SwarmSnapshot | null>(null);
  swarmRef.current = swarm;
  const sendingRef = useRef(false);
  const stoppingRef = useRef(false);
  const sendSeqRef = useRef(0);
  const sendTokenRef = useRef(0);
  const connectSeqRef = useRef(0);
  const navSeqRef = useRef(0);
  const tRef = useRef<(key: WebMessageKey, params?: Record<string, string | number>) => string>(() => "");
  const auxiliary = useRef({ mode: 0, queue: 0, defaults: 0 });
  const pendingChanges = useRef<(() => void)[] | null>(null);
  const subSeqRef = useRef(0);
  const swarmSeqRef = useRef(0);
  const locallyCreatedSessionIdRef = useRef<SessionId | null>(null);

  const t = useMemo(() => createTranslator(locale), [locale]);
  tRef.current = t;

  const boardDrafts = useMemo(
    () =>
      createBoardDrafts(
        creds?.serverOrigin ?? "",
        () => window.sessionStorage,
        (error) => setBannerError(error instanceof Error ? error.message : String(error)),
      ),
    [creds?.serverOrigin],
  );
  const drafts = useMemo(
    () =>
      createWebDrafts(
        creds?.serverOrigin ?? "",
        () => window.localStorage,
        (error) => setBannerError(error instanceof Error ? error.message : String(error)),
      ),
    [creds?.serverOrigin],
  );
  const currentPlaceKey: DraftKey = activeSessionId ?? `new:${newProjectId}`;
  const filePicker = useRef<HTMLInputElement>(null);
  const uploads = useMemo(() => createWebUploads(drafts), [drafts]);
  const transfers = useSyncExternalStore(uploads.subscribe, uploads.snapshot).filter(
    (item) => item.key === currentPlaceKey,
  );
  const draft = useSyncExternalStore(drafts.subscribe, () => drafts.read(currentPlaceKey));
  const setComposerForPlace = useCallback(
    (place: DraftKey, next: string | ((prev: string) => string)): void => {
      drafts.edit(place, typeof next === "function" ? next(drafts.read(place).text) : next);
    },
    [drafts],
  );
  const resetClientState = useCallback((): void => {
    subSeqRef.current += 1;
    swarmSeqRef.current += 1;
    sendSeqRef.current += 1;
    sendTokenRef.current += 1;
    connectSeqRef.current += 1;
    navSeqRef.current += 1;
    activeSessionRef.current = null;
    locallyCreatedSessionIdRef.current = null;
    inNewDraftRef.current = false;
    sendingRef.current = false;
    stoppingRef.current = false;
    setSessions([]);
    setActions(null);
    setProjects([]);
    setProviders([]);
    setActiveSessionId(null);
    timeline.clear();

    setPermissions(undefined);
    setDefaults(undefined);
    setSwarm(null);
    setSwarmState("idle");
    setQueued([]);
    setApprovals([]);
    setClarifications([]);
    setPlans([]);
    setActiveTab("chat");
    setSearch("");
    setNewProjectId("");
    setNewModelId("");
    setNewReasoning("off");
    setDraftPermMode(null);
    setSending(false);
    setStopping(false);
    setDeleting(false);
    setDeleteTarget(null);
    setDrawerOpen(false);
    setBannerError(null);
    historyAnchors.clear();
    pendingChanges.current = null;
  }, [timeline, historyAnchors]);

  useEffect(() => {
    document.documentElement.lang = locale;
    try {
      localStorage.setItem(STORAGE_KEY_LOCALE, locale);
    } catch {
      // Ignore.
    }
  }, [locale]);

  useEffect(() => {
    document.documentElement.dataset.theme = theme;
    try {
      localStorage.setItem(STORAGE_KEY_THEME, theme);
    } catch {
      // Ignore.
    }
  }, [theme]);

  // Escape closes top-most modal or mobile navigation drawer.
  useEffect(() => {
    if (deleteTarget === null && !drawerOpen) return;
    const onKey = (event: globalThis.KeyboardEvent): void => {
      if (event.isComposing || event.keyCode === 229) return;
      if (event.key !== "Escape") return;
      if (deleteTarget !== null && !deleting) {
        setDeleteTarget(null);
      } else if (drawerOpen) {
        setDrawerOpen(false);
      }
    };
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  }, [deleteTarget, drawerOpen, deleting]);

  const allModels = useMemo(() => flattenModels(providers), [providers]);

  // Keep `newModelId` and `newReasoning` valid whenever models are loaded or removed.
  useEffect(() => {
    const existing = allModels.find((m) => m.model.id === newModelId);
    if (existing !== undefined) {
      if (newReasoning !== "off" && !existing.model.reasoningLevels.includes(newReasoning)) {
        setNewReasoning(pickDefaultReasoning(existing.model.reasoningLevels));
      }
      return;
    }
    const first = allModels[0];
    if (first !== undefined) {
      setNewModelId(first.model.id);
      setNewReasoning(pickDefaultReasoning(first.model.reasoningLevels));
    } else if (newModelId !== "") {
      setNewModelId("");
      setNewReasoning("off");
    }
  }, [allModels, newModelId, newReasoning]);

  // Reconcile `newProjectId` whenever projects change (offline deletion or host switch).
  useEffect(() => {
    if (newProjectId !== "" && !projects.some((p) => p.id === newProjectId)) {
      setNewProjectId("");
    }
  }, [projects, newProjectId]);

  const refreshSwarm = useCallback(async (client: SokamiRemoteClient, sessionId: SessionId): Promise<void> => {
    // Reject stale-session calls BEFORE bumping `swarmSeqRef` or setting `swarmState("loading")`.
    if (clientRef.current !== client || activeSessionRef.current !== sessionId) return;
    if (!client.getSnapshot().plugins.includes("swarm")) {
      setSwarm(null);
      setSwarmState("ready");
      return;
    }
    const seq = ++swarmSeqRef.current;
    setSwarmState("loading");
    try {
      const res = await client.request("swarm/get", { rootSessionId: sessionId, messageLimit: BOARD_PAGE_SIZE });
      if (clientRef.current !== client || seq !== swarmSeqRef.current || activeSessionRef.current !== sessionId) return;
      setSwarm((current) => mergeBoard(current, res.snapshot));
      setSwarmState("ready");
    } catch {
      if (clientRef.current !== client || seq !== swarmSeqRef.current || activeSessionRef.current !== sessionId) return;
      setSwarmState("error");
      // Background swarm prefetch does not clobber chat errors.
    }
  }, []);

  const refreshPending = useCallback((client: SokamiRemoteClient) => {
    if (pendingChanges.current) return;
    const changes: (() => void)[] = [];
    pendingChanges.current = changes;
    void client
      .request("approval/listPending", {})
      .then(
        (pending) => {
          if (clientRef.current !== client || pendingChanges.current !== changes) return;
          setApprovals(pending.approvals);
          setClarifications(pending.clarifications);
          setPlans(pending.plans);
          for (const update of changes) update();
        },
        (error) => {
          if (pendingChanges.current === changes)
            setBannerError(error instanceof Error ? error.message : String(error));
        },
      )
      .finally(() => {
        if (pendingChanges.current === changes) pendingChanges.current = null;
      });
  }, []);

  const readPermissions = useCallback((client: SokamiRemoteClient, sessionId: SessionId | null) => {
    const key = sessionId === null ? "defaults" : "mode";
    const request = ++auxiliary.current[key];
    const publish = sessionId === null ? setDefaults : setPermissions;
    const current = () =>
      clientRef.current === client &&
      request === auxiliary.current[key] &&
      (sessionId === null || activeSessionRef.current === sessionId);
    publish(undefined);
    void client.request("permission/getMode", sessionId === null ? {} : { sessionId }).then(
      (result) => {
        if (current()) publish(result);
      },
      () => {
        if (current()) publish(null);
      },
    );
  }, []);

  const loadSessionDetail = useCallback(
    (client: SokamiRemoteClient, sessionId: SessionId) => {
      const seq = ++subSeqRef.current;
      const current = () =>
        clientRef.current === client && seq === subSeqRef.current && activeSessionRef.current === sessionId;
      const failed = (error: unknown) => {
        if (current()) setBannerError(error instanceof Error ? error.message : String(error));
      };
      const subscribed = timeline.open(client, sessionId);
      const { queue } = auxiliary.current;
      void drafts.refresh(sessionId);
      void refreshSwarm(client, sessionId);
      refreshPending(client);
      readPermissions(client, sessionId);
      void client.request("turn/queueList", { sessionId }).then((result) => {
        if (current() && auxiliary.current.queue === queue) setQueued(result.messages);
      }, failed);
      return subscribed;
    },
    [timeline, refreshSwarm, drafts, refreshPending, readPermissions],
  );

  useEffect(() => {
    if (creds === null) {
      clientRef.current?.dispose();
      clientRef.current = null;
      return;
    }

    let disposed = false;
    const client = new SokamiRemoteClient(creds.serverOrigin, creds.token);
    clientRef.current = client;

    const offStatus = client.onStatus((snap) => {
      if (disposed || clientRef.current !== client) return;
      setConnState(snap);
      if (snap.phase !== "connected") {
        timeline.disconnect();
        auxiliary.current.defaults++;
        auxiliary.current.mode++;
        setPermissions(undefined);
        setDefaults(undefined);
        subSeqRef.current++;
        pendingChanges.current = null;
        drafts.connect(null);
        uploads.connect(null);
        stoppingRef.current = false;
        setStopping(false);
      }
      if (snap.authFailure !== null) {
        if (snap.authFailure === "revoked" || snap.authFailure === "unauthorized") {
          clearStoredToken();
        }
        resetClientState();
        setAuthErrorReason(snap.authFailure);
        setCreds(null);
      }
    });

    const offConnected = client.onConnected(() => {
      if (disposed || clientRef.current !== client) return;
      drafts.connect(client);
      uploads.connect(client);
      const seq = ++connectSeqRef.current;
      const navSeq = navSeqRef.current;
      setBannerError(null);
      refreshPending(client);
      readPermissions(client, null);
      void (async () => {
        try {
          const [sesRes, prjRes, provRes] = await Promise.all([
            client.request("session/list", {}),
            client.request("project/list", {}),
            client.request("modelProvider/list", {}),
          ]);
          if (disposed || clientRef.current !== client || seq !== connectSeqRef.current) return;
          setActions(sesRes.actions);
          const sorted = sortSessions(sesRes.sessions);
          const userNavigatedDuringSync = navSeq !== navSeqRef.current;
          const locallyCreatedId = locallyCreatedSessionIdRef.current;
          if (locallyCreatedId !== null && sorted.some((s) => s.id === locallyCreatedId)) {
            locallyCreatedSessionIdRef.current = null;
          }
          setSessions((prev) => {
            // Only keep a brand-new session created locally while this `session/list` was in flight —
            // never resurrect an offline-deleted session just because the user clicked it during reconnect.
            if (
              userNavigatedDuringSync &&
              locallyCreatedId !== null &&
              activeSessionRef.current === locallyCreatedId &&
              !sorted.some((s) => s.id === locallyCreatedId)
            ) {
              const localActive = prev.find((s) => s.id === locallyCreatedId);
              if (localActive !== undefined) return sortSessions([localActive, ...sorted]);
            }
            return sorted;
          });
          setProjects(prjRes.projects);
          setProviders(provRes.providers);

          // If the user explicitly navigated (e.g. clicked New Session or selected a session) while
          // the initial catalog sync was in flight, keep catalog data fresh without clobbering navigation.
          if (userNavigatedDuringSync) return;

          const cur = activeSessionRef.current;
          const targetId =
            cur !== null && sorted.some((s) => s.id === cur)
              ? cur
              : inNewDraftRef.current
                ? null
                : (sorted[0]?.id ?? null);
          inNewDraftRef.current = targetId === null;
          // Update ref SYNCHRONOUSLY before awaiting `loadSessionDetail` so fast loopback replies are never dropped!
          activeSessionRef.current = targetId;
          setActiveSessionId(targetId);
          if (targetId !== cur) {
            sendSeqRef.current += 1;
            sendTokenRef.current += 1;
            sendingRef.current = false;
            setSending(false);
            timeline.reset();
            setPermissions(undefined);
            setSwarm(null);
            setSwarmState("idle");
            setQueued([]);
            stoppingRef.current = false;
            setStopping(false);
          }
          if (targetId !== null) {
            await loadSessionDetail(client, targetId);
          }
        } catch (error) {
          if (disposed || clientRef.current !== client || seq !== connectSeqRef.current) return;
          setBannerError(error instanceof Error ? error.message : String(error));
        }
      })();
    });

    const applyPending = (update: () => void) => {
      pendingChanges.current?.push(update);
      update();
    };
    let swarmDebounce: ReturnType<typeof setTimeout> | undefined;
    const offs = [
      offStatus,
      offConnected,
      client.onNotification("draft/updated", ({ sessionId, revision }) => drafts.updated(sessionId, revision)),
      client.onNotification("session/updated", ({ session }) => {
        if (session.executor != null) setDeleteTarget((prev) => (prev?.id === session.id ? null : prev));
        setSessions((prev) => {
          const idx = prev.findIndex((s) => s.id === session.id);
          const next = idx === -1 ? [session, ...prev] : prev.map((s) => (s.id === session.id ? session : s));
          return sortSessions(next);
        });
      }),
      client.onNotification("session/removed", ({ sessionId }) => {
        setSessions((prev) => prev.filter((s) => s.id !== sessionId));
        applyPending(() => {
          setApprovals((prev) => prev.filter((a) => a.sessionId !== sessionId));
          setClarifications((prev) => prev.filter((c) => c.sessionId !== sessionId));
          setPlans((prev) => prev.filter((p) => p.sessionId !== sessionId));
        });
        setDeleteTarget((prev) => (prev?.id === sessionId ? null : prev));
        uploads.remove(sessionId);
        drafts.remove(sessionId);
        timeline.remove(sessionId);
        historyAnchors.delete(sessionId);
        if (activeSessionRef.current === sessionId) {
          navSeqRef.current += 1;
          sendSeqRef.current += 1;
          sendTokenRef.current += 1;
          sendingRef.current = false;
          stoppingRef.current = false;
          subSeqRef.current += 1;
          swarmSeqRef.current += 1;
          inNewDraftRef.current = true;
          activeSessionRef.current = null;
          setActiveSessionId(null);
          setActiveTab("chat");
          setPermissions(undefined);
          setSwarm(null);
          setSwarmState("idle");
          setQueued([]);
          setSending(false);
          setStopping(false);
          setDraftPermMode(null);
        }
      }),
      client.onNotification("project/updated", ({ project }) => {
        setProjects((prev) => {
          const exists = prev.some((p) => p.id === project.id);
          return exists ? prev.map((p) => (p.id === project.id ? project : p)) : [...prev, project];
        });
      }),
      client.onNotification("project/removed", ({ projectId }) => {
        setProjects((prev) => prev.filter((p) => p.id !== projectId));
        setNewProjectId((cur) => (cur === projectId ? "" : cur));
      }),
      client.onNotification("modelProvider/updated", ({ provider }) => {
        setProviders((prev) => {
          const exists = prev.some((p) => p.id === provider.id);
          return exists ? prev.map((p) => (p.id === provider.id ? provider : p)) : [...prev, provider];
        });
      }),
      client.onNotification("modelProvider/removed", ({ providerId }) => {
        setProviders((prev) => prev.filter((p) => p.id !== providerId));
      }),
      client.onNotification("model/updated", ({ model }) => {
        setProviders((prev) =>
          prev.map((provider) => {
            if (provider.id !== model.providerId) return provider;
            const exists = provider.models.some((m) => m.id === model.id);
            const models = exists
              ? provider.models.map((m) => (m.id === model.id ? model : m))
              : [...provider.models, model];
            return { ...provider, models };
          }),
        );
      }),
      client.onNotification("model/removed", ({ modelId, providerId }) => {
        setProviders((prev) =>
          prev.map((provider) =>
            provider.id !== providerId
              ? provider
              : { ...provider, models: provider.models.filter((m) => m.id !== modelId) },
          ),
        );
      }),
      client.onNotification("session/queueUpdated", ({ sessionId, messages }) => {
        if (sessionId !== activeSessionRef.current) return;
        auxiliary.current.queue++;
        setQueued(messages);
      }),
      client.onNotification("session/queueBlocked", ({ sessionId, reason }) => {
        if (sessionId !== activeSessionRef.current) return;
        setBannerError(tRef.current("chat.queueBlocked", { reason }));
      }),
      client.onNotification("turn/started", (data) => timeline.notify({ method: "turn/started", data })),
      client.onNotification("turn/completed", (data) => {
        if (data.sessionId === activeSessionRef.current) {
          stoppingRef.current = false;
          setStopping(false);
        }
        timeline.notify({ method: "turn/completed", data });
      }),
      client.onNotification("item/started", (data) => timeline.notify({ method: "item/started", data })),
      client.onNotification("item/completed", (data) => timeline.notify({ method: "item/completed", data })),
      client.onNotification("item/delta", (data) => timeline.notify({ method: "item/delta", data })),
      client.onNotification("session/rewound", ({ sessionId }) => {
        historyAnchors.delete(sessionId);
        timeline.rewound(sessionId);
      }),
      client.onNotification("permission/modeChanged", ({ sessionId }) => {
        if (sessionId === null) readPermissions(client, null);
        const active = activeSessionRef.current;
        if (active !== null && (sessionId === null || sessionId === active)) readPermissions(client, active);
      }),
      client.onNotification("approval/requested", ({ approval }) => {
        applyPending(() =>
          setApprovals((prev) => (prev.some((a) => a.id === approval.id) ? prev : [...prev, approval])),
        );
      }),
      client.onNotification("approval/resolved", ({ approvalId }) => {
        applyPending(() => setApprovals((prev) => prev.filter((a) => a.id !== approvalId)));
      }),
      client.onNotification("clarification/requested", ({ clarification }) => {
        applyPending(() =>
          setClarifications((prev) => (prev.some((c) => c.id === clarification.id) ? prev : [...prev, clarification])),
        );
      }),
      client.onNotification("clarification/resolved", ({ clarificationId }) => {
        applyPending(() => setClarifications((prev) => prev.filter((c) => c.id !== clarificationId)));
      }),
      client.onNotification("plan/proposed", ({ plan }) => {
        applyPending(() => setPlans((prev) => (prev.some((p) => p.id === plan.id) ? prev : [...prev, plan])));
      }),
      client.onNotification("plan/resolved", ({ planId }) => {
        applyPending(() => setPlans((prev) => prev.filter((p) => p.id !== planId)));
      }),
      client.onNotification("swarm/updated", ({ swarmId, rootSessionId }) => {
        const cur = activeSessionRef.current;
        const currentTeam = swarmRef.current?.team;
        if (cur === null) return;
        // Walk `parentSessionId` chain so worker/subagent sessions match even before initial swarm load finishes.
        let ancestor: SessionId | undefined = cur;
        let matchesLineage = false;
        const visited = new Set<SessionId>();
        while (ancestor !== undefined && !visited.has(ancestor)) {
          visited.add(ancestor);
          if (ancestor === rootSessionId) {
            matchesLineage = true;
            break;
          }
          ancestor = sessionsRef.current.find((s) => s.id === ancestor)?.parentSessionId;
        }
        if (!matchesLineage && currentTeam?.rootSessionId !== rootSessionId && currentTeam?.id !== swarmId) {
          return;
        }
        if (swarmDebounce !== undefined) clearTimeout(swarmDebounce);
        swarmDebounce = setTimeout(() => {
          swarmDebounce = undefined;
          if (!disposed && activeSessionRef.current === cur) {
            void refreshSwarm(client, cur);
          }
        }, 120);
      }),
    ];

    client.start();
    return () => {
      disposed = true;
      if (swarmDebounce !== undefined) clearTimeout(swarmDebounce);
      for (const off of offs) off();
      drafts.connect(null);
      uploads.connect(null);
      client.dispose();
      if (clientRef.current === client) {
        clientRef.current = null;
        pendingChanges.current = null;
        timeline.disconnect();
      }
    };
  }, [
    creds,
    drafts,
    uploads,
    loadSessionDetail,
    readPermissions,
    refreshSwarm,
    resetClientState,
    timeline,
    historyAnchors,
    refreshPending,
  ]);

  const selectSession = async (sessionId: SessionId): Promise<void> => {
    setDrawerOpen(false);
    const prev = activeSessionRef.current;
    if (prev === sessionId && content !== null && sessionLoadError === null) {
      return;
    }
    navSeqRef.current += 1;
    sendSeqRef.current += 1;
    sendTokenRef.current += 1;
    sendingRef.current = false;
    stoppingRef.current = false;
    inNewDraftRef.current = false;
    setDraftPermMode(null);
    const client = clientRef.current;
    if (prev !== null && prev !== sessionId && client?.getSnapshot().phase === "connected") {
      void client.request("session/unsubscribe", { sessionId: prev }).catch(() => {});
    }
    activeSessionRef.current = sessionId;
    setActiveSessionId(sessionId);
    setActiveTab("chat");
    timeline.reset();
    setPermissions(undefined);
    setSwarm(null);
    setSwarmState("idle");
    setQueued([]);

    setSending(false);
    setStopping(false);
    if (client?.getSnapshot().phase === "connected") {
      await loadSessionDetail(client, sessionId);
    }
  };

  const enterNewSessionDraft = (): void => {
    setDrawerOpen(false);
    navSeqRef.current += 1;
    sendSeqRef.current += 1;
    sendTokenRef.current += 1;
    sendingRef.current = false;
    stoppingRef.current = false;
    const prev = activeSessionRef.current;
    const prevSummary = prev !== null ? sessionsRef.current.find((s) => s.id === prev) : undefined;
    if (prevSummary !== undefined) {
      const matched = allModels.find((m) => m.model.id === prevSummary.modelId)?.model;
      if (matched !== undefined) {
        setNewModelId(matched.id);
        setNewReasoning(
          prevSummary.reasoning !== "off" && matched.reasoningLevels.includes(prevSummary.reasoning)
            ? prevSummary.reasoning
            : pickDefaultReasoning(matched.reasoningLevels),
        );
      }
      setNewProjectId(prevSummary.projectId ?? "");
    }
    const client = clientRef.current;
    if (prev !== null && client?.getSnapshot().phase === "connected") {
      void client.request("session/unsubscribe", { sessionId: prev }).catch(() => {});
    }
    subSeqRef.current += 1;
    swarmSeqRef.current += 1;
    inNewDraftRef.current = true;
    activeSessionRef.current = null;
    setActiveSessionId(null);
    setActiveTab("chat");
    timeline.reset();
    setPermissions(undefined);
    setSwarm(null);
    setSwarmState("idle");
    setQueued([]);

    setSending(false);
    setStopping(false);
    setDraftPermMode(null);
    setBannerError(null);
  };

  const handleLogout = (): void => {
    clearStoredToken();
    resetClientState();
    setAuthErrorReason(null);
    setCreds(null);
  };

  const toggleLocale = (): void => setLocale((prev) => (prev === "zh-CN" ? "en-US" : "zh-CN"));
  const toggleTheme = (): void => setTheme((prev) => (prev === "dark" ? "light" : "dark"));

  if (creds === null) {
    return (
      <AuthScreen
        initialUrl={initialUrl}
        initialError={authErrorReason !== null ? t(AUTH_ERROR_KEYS[authErrorReason]) : null}
        locale={locale}
        theme={theme}
        t={t}
        onToggleLocale={toggleLocale}
        onToggleTheme={toggleTheme}
        onAuthenticated={({ serverOrigin, token, remember }) => {
          setAuthErrorReason(null);
          setInitialUrl(serverOrigin);
          saveCreds(serverOrigin, token, remember);
          setCreds({ serverOrigin, token });
        }}
      />
    );
  }

  const connected = connState.phase === "connected";
  const activeSession = sessions.find((s) => s.id === activeSessionId) ?? null;
  const permits = (session: SessionSummary, action: SessionAction) =>
    actions?.[session.executor == null ? "native" : "external"].includes(action) === true;
  const activeCan = (action: SessionAction) =>
    activeSession === null ? activeSessionId === null : permits(activeSession, action);
  const externalReadOnly = activeSession?.executor != null && !activeCan("turn/start");
  const activeIsSubagent = activeSession?.kind === "subagent" || activeSession?.parentSessionId !== undefined;
  const activeModel = allModels.find((m) => m.model.id === activeSession?.modelId)?.model ?? null;
  const draftModel = allModels.find((m) => m.model.id === newModelId)?.model ?? null;
  const lastTurn = content?.turns.at(-1)?.turn;
  const runningTurn = lastTurn?.status === "running" ? lastTurn : null;
  const composer = draft.text;
  const permMode = permissions?.mode ?? null;
  const effectiveDraftPermMode =
    defaults && (draftPermMode === null || defaults.allowedModes.includes(draftPermMode))
      ? (draftPermMode ?? defaults.mode)
      : null;
  const effectiveMode = activeSessionId === null ? effectiveDraftPermMode : permMode;
  const draftBlocked =
    !activeCan(runningTurn === null ? "turn/start" : "turn/enqueue") ||
    effectiveMode === null ||
    transfers.length > 0 ||
    !!draft.conflict ||
    (activeSessionId !== null && (draft.revision === null || !content || loadingHistory));
  const hasInput = composer.trim().length > 0 || draft.attachments.length > 0 || draft.quotes.length > 0;
  const artifactSandboxUrl =
    typeof window !== "undefined" && window.location.origin === creds.serverOrigin ? "/sandbox/artifact.html" : null;
  const visibleSessions = sessions.filter((s) => {
    const q = search.trim().toLowerCase();
    if (q.length === 0) return true;
    return (s.title.trim() || t("sidebar.untitled")).toLowerCase().includes(q);
  });

  const sessionApprovals = approvals.filter((a) => a.sessionId === activeSessionId);
  const sessionClarifications = clarifications.filter((c) => c.sessionId === activeSessionId);
  const sessionPlans = plans.filter((p) => p.sessionId === activeSessionId);
  const hasSwarmPlugin = connState.plugins.includes("swarm");

  const pendingCountFor = (sid: SessionId): number =>
    approvals.filter((a) => a.sessionId === sid).length +
    clarifications.filter((c) => c.sessionId === sid).length +
    plans.filter((p) => p.sessionId === sid).length;

  const actOnQueue = async (item: QueuedMessage, method: "turn/queueRemove" | "turn/queuePromote") => {
    const client = clientRef.current;
    if (!client || item.sessionId !== activeSessionRef.current || queueBusy || !activeCan(method)) return;
    setQueueBusy(item.id);
    try {
      await client.request(method, { sessionId: item.sessionId, messageId: item.id });
      const rev = auxiliary.current.queue;
      const result = await client.request("turn/queueList", { sessionId: item.sessionId });
      if (
        clientRef.current === client &&
        item.sessionId === activeSessionRef.current &&
        rev === auxiliary.current.queue
      )
        setQueued(result.messages);
    } catch (e) {
      if (item.sessionId === activeSessionRef.current) setBannerError(e instanceof Error ? e.message : String(e));
    } finally {
      setQueueBusy(null);
    }
  };

  const handleSend = async (mode: "normal" | "steer" | "queue" = "normal"): Promise<void> => {
    const client = clientRef.current;
    const targetInitial = activeSessionRef.current;
    if (targetInitial !== activeSessionId || !activeCan(runningTurn === null ? "turn/start" : "turn/enqueue")) return;
    const sourcePlaceKey = currentPlaceKey;
    const captured = drafts.read(sourcePlaceKey);
    const text = webDraftText(captured);
    if (
      client === null ||
      uploads.snapshot().some((item) => item.key === sourcePlaceKey) ||
      (!text && !captured.attachments.length) ||
      sendingRef.current ||
      !connected ||
      effectiveMode === null ||
      captured.conflict ||
      (targetInitial !== null && (captured.revision === null || !content || loadingHistory))
    )
      return;
    const input = { text, ...(captured.attachments.length ? { attachments: captured.attachments } : {}) };
    if (targetInitial === null && newModelId === "") {
      setBannerError(t("newSession.noModels"));
      return;
    }
    const desiredPermMode = effectiveMode;
    const capturedRunningTurn = targetInitial !== null && targetInitial === activeSessionId ? runningTurn : null;
    const sendSeq = sendSeqRef.current;
    const sendToken = ++sendTokenRef.current;
    sendingRef.current = true;
    setSending(true);
    setBannerError(null);

    let createdFreshSessionId: SessionId | null = null;
    try {
      let targetSession = targetInitial;
      if (targetSession === null) {
        const res = await client.request("session/create", {
          projectId: newProjectId === "" ? null : (newProjectId as ProjectId),
          modelId: newModelId as ModelId,
          reasoning: newReasoning,
        });
        createdFreshSessionId = res.session.id;

        // Another client can already be using this session. Only the explicit delete action may remove it.
        if (
          clientRef.current !== client ||
          sendSeqRef.current !== sendSeq ||
          !inNewDraftRef.current ||
          activeSessionRef.current !== null
        ) {
          return;
        }

        // ALWAYS enforce the displayed/selected remote permission mode BEFORE leaving draft or starting a turn!
        const modeRes = await client.request("permission/setMode", {
          sessionId: createdFreshSessionId,
          mode: desiredPermMode,
        });

        if (
          clientRef.current !== client ||
          sendSeqRef.current !== sendSeq ||
          !inNewDraftRef.current ||
          activeSessionRef.current !== null
        ) {
          return;
        }

        // Prevent any in-flight reconnect auto-selection from overwriting our brand-new session.
        navSeqRef.current += 1;
        subSeqRef.current += 1;
        targetSession = createdFreshSessionId;
        locallyCreatedSessionIdRef.current = createdFreshSessionId;
        inNewDraftRef.current = false;
        activeSessionRef.current = targetSession;
        setActiveSessionId(targetSession);
        setPermissions(modeRes);
        setQueued([]);
        setSessions((prev) => {
          const filtered = prev.filter((s) => s.id !== res.session.id);
          return sortSessions([res.session, ...filtered]);
        });
        const ready = await loadSessionDetail(client, targetSession);
        if (
          !ready ||
          clientRef.current !== client ||
          sendSeqRef.current !== sendSeq ||
          activeSessionRef.current !== targetSession
        )
          return;
      }

      if (capturedRunningTurn !== null && (mode === "steer" || mode === "queue")) {
        await client.request("turn/enqueue", { sessionId: targetSession, ...input, mode });
      } else {
        await client.request("turn/start", { sessionId: targetSession, input });
      }

      if (createdFreshSessionId !== null) {
        if (clientRef.current === client && activeSessionRef.current === createdFreshSessionId) {
          setDraftPermMode(null);
          void refreshSwarm(client, createdFreshSessionId);
        }
      }
      if (clientRef.current === client) {
        drafts.sent(sourcePlaceKey, captured);
      }
      if (clientRef.current === client && activeSessionRef.current === targetSession) {
        requestFollow((value) => value + 1);
      }
    } catch (error) {
      if (clientRef.current === client && sendTokenRef.current === sendToken) {
        const detail = error instanceof Error ? error.message : String(error);
        setBannerError(createdFreshSessionId ? t("newSession.checkBeforeRetry", { message: detail }) : detail);
      }
    } finally {
      if (clientRef.current === client && sendTokenRef.current === sendToken) {
        sendingRef.current = false;
        setSending(false);
      }
    }
  };

  const handleStop = async (): Promise<void> => {
    const client = clientRef.current;
    const targetSession = activeSessionRef.current;
    if (
      client === null ||
      targetSession === null ||
      targetSession !== activeSessionId ||
      !activeCan("turn/interrupt") ||
      runningTurn === null ||
      stoppingRef.current ||
      !connected
    ) {
      return;
    }
    stoppingRef.current = true;
    setStopping(true);
    try {
      await client.request("turn/interrupt", { sessionId: targetSession, turnId: runningTurn.id });
    } catch (error) {
      if (clientRef.current === client && activeSessionRef.current === targetSession) {
        stoppingRef.current = false;
        setStopping(false);
        setBannerError(error instanceof Error ? error.message : String(error));
      }
    }
  };

  const handleComposerKeyDown = (event: KeyboardEvent<HTMLTextAreaElement>): void => {
    if (event.nativeEvent.isComposing || event.keyCode === 229) return;
    if (event.key === "Enter" && !event.shiftKey) {
      event.preventDefault();
      void handleSend(runningTurn !== null ? "steer" : "normal");
    }
  };

  const handleDeleteSession = async (target: SessionSummary): Promise<void> => {
    const client = clientRef.current;
    const latest = sessionsRef.current.find((s) => s.id === target.id);
    if (client === null || deleting || !connected || !latest || !permits(latest, "session/delete")) return;
    setDeleting(true);
    try {
      await client.request("session/delete", { sessionId: target.id });
      setDeleteTarget(null);
    } catch (error) {
      setBannerError(error instanceof Error ? error.message : String(error));
    } finally {
      setDeleting(false);
    }
  };

  const handleRespondApproval = async (
    approvalId: ApprovalId,
    decision: ApprovalDecision,
    choiceId?: string,
  ): Promise<void> => {
    const client = clientRef.current;
    if (client === null) throw new Error(t("conn.disconnected"));
    await client.request("approval/respond", {
      approvalId,
      decision,
      ...(choiceId !== undefined ? { choiceId } : {}),
    });
  };

  const handleRespondClarification = async (
    clarificationId: ClarificationId,
    answers: ClarificationAnswer[],
    skippedAll?: boolean,
  ): Promise<void> => {
    const client = clientRef.current;
    if (client === null) throw new Error(t("conn.disconnected"));
    await client.request("clarification/respond", {
      clarificationId,
      answers,
      ...(skippedAll !== undefined ? { skippedAll } : {}),
    });
  };

  const handleRespondPlan = async (planId: ApprovalId, decision: PlanDecision, feedback?: string): Promise<void> => {
    const client = clientRef.current;
    if (client === null) throw new Error(t("conn.disconnected"));
    const nextMode = permissions?.planMode;
    if (decision !== "revise" && !nextMode) throw new Error(t("plan.unavailable"));
    await client.request("plan/respond", {
      ...(decision !== "revise" && nextMode ? { nextMode } : {}),
      planId,
      decision,
      ...(feedback !== undefined ? { feedback } : {}),
    });
  };

  const sidebarContent = (
    <div className="flex h-full flex-col bg-surface">
      <div className="sw-safe-top flex items-center justify-between gap-2 border-b border-border px-3 pb-3">
        <div className="flex items-center gap-2 text-sm font-semibold text-fg">
          <SokamiLogo className="h-3 w-auto text-fg" />
          <span>{t("app.name")}</span>
        </div>
        <button
          type="button"
          onClick={() => setDrawerOpen(false)}
          aria-label={t("error.dismiss")}
          className="rounded p-1 text-muted hover:text-fg lg:hidden"
        >
          <X className="size-4" />
        </button>
      </div>

      <div className="flex flex-col gap-2 p-2.5">
        <button
          type="button"
          disabled={!connected}
          onClick={enterNewSessionDraft}
          className="inline-flex items-center justify-center gap-1.5 rounded-lg bg-accent px-3 py-2 text-xs font-medium text-accent-fg hover:opacity-90 disabled:opacity-40"
        >
          <Plus className="size-3.5" aria-hidden="true" />
          <span>{t("sidebar.newSession")}</span>
        </button>
        <div className="relative">
          <Search className="pointer-events-none absolute top-1/2 left-2.5 size-3.5 -translate-y-1/2 text-muted" />
          <input
            type="text"
            aria-label={t("sidebar.searchPlaceholder")}
            value={search}
            onChange={(e) => setSearch(e.target.value)}
            placeholder={t("sidebar.searchPlaceholder")}
            className="w-full rounded-lg border border-border bg-bg py-1.5 pr-2.5 pl-8 text-xs text-fg outline-none focus:border-accent"
          />
        </div>
      </div>

      <div className="min-h-0 flex-1 overflow-y-auto px-2 pb-2">
        {visibleSessions.length === 0 ? (
          <p className="px-2 py-6 text-center text-xs text-muted">{t("sidebar.empty")}</p>
        ) : (
          <div className="flex flex-col gap-0.5">
            {visibleSessions.map((session) => {
              const selected = session.id === activeSessionId;
              const pending = pendingCountFor(session.id);
              const isRunning = session.lastTurn?.status === "running";
              const title = session.title.trim().length > 0 ? session.title : t("sidebar.untitled");
              return (
                <div
                  key={session.id}
                  className={`group flex items-center gap-1 rounded-lg px-2 py-2 text-xs transition ${
                    selected ? "bg-surface-2 text-fg" : "text-muted hover:bg-surface-2/60 hover:text-fg"
                  }`}
                >
                  <button
                    type="button"
                    onClick={() => void selectSession(session.id)}
                    className="flex min-w-0 flex-1 flex-col text-left"
                  >
                    <span className="flex items-center gap-1.5">
                      {isRunning ? (
                        <Loader2 className="size-3 shrink-0 animate-spin text-ok" aria-label={t("sidebar.running")} />
                      ) : null}
                      <span className="truncate font-medium">{title}</span>
                    </span>
                    {pending > 0 ? (
                      <span className="mt-0.5 text-[10px] text-warn">
                        {t("sidebar.pendingCount", { count: pending })}
                      </span>
                    ) : null}
                  </button>
                  {permits(session, "session/delete") && (
                    <button
                      type="button"
                      aria-label={t("sidebar.deleteSession")}
                      onClick={() => setDeleteTarget(session)}
                      className="rounded p-1 text-muted opacity-70 transition hover:text-danger focus-visible:opacity-100 lg:opacity-0 lg:group-hover:opacity-100"
                    >
                      <Trash2 className="size-3" />
                    </button>
                  )}
                </div>
              );
            })}
          </div>
        )}
      </div>

      <div className="sw-safe-bottom flex flex-col gap-2 border-t border-border px-3 pt-3 text-xs">
        <div className="flex items-center gap-2" role="status">
          <span
            aria-hidden="true"
            className={`size-2 shrink-0 rounded-full ${
              connected
                ? "bg-ok"
                : connState.phase === "connecting" || connState.phase === "reconnecting"
                  ? "bg-warn animate-pulse"
                  : "bg-danger"
            }`}
          />
          <span className="sr-only">{connected ? t("conn.connected") : t("conn.disconnected")}</span>
          <span className="truncate font-mono text-[11px] text-muted">{creds.serverOrigin}</span>
        </div>
        <div className="flex items-center justify-between gap-1">
          <div className="flex items-center gap-1">
            <button
              type="button"
              onClick={toggleLocale}
              className="inline-flex items-center gap-1 rounded-full bg-surface-2/75 px-2.5 py-1 text-[11px] text-fg transition hover:bg-surface-2"
            >
              <Languages className="size-3 text-muted" aria-hidden="true" />
              <span>{locale === "zh-CN" ? "EN" : "中文"}</span>
            </button>
            <button
              type="button"
              onClick={toggleTheme}
              aria-label={theme === "dark" ? t("sidebar.themeLight") : t("sidebar.themeDark")}
              className="rounded-full bg-surface-2/75 p-1.5 text-fg transition hover:bg-surface-2"
            >
              {theme === "dark" ? <Sun className="size-3.5" /> : <Moon className="size-3.5" />}
            </button>
          </div>
          <button
            type="button"
            onClick={handleLogout}
            aria-label={t("conn.logout")}
            className="inline-flex items-center gap-1 rounded-full bg-surface-2/75 px-2.5 py-1.5 text-[11px] text-muted transition hover:bg-danger-bg hover:text-danger"
          >
            <LogOut className="size-3" aria-hidden="true" />
          </button>
        </div>
      </div>
    </div>
  );

  return (
    <ArtifactSandboxContext.Provider value={artifactSandboxUrl}>
      <div className="flex h-dvh w-full overflow-hidden bg-bg text-fg">
        <aside className="hidden w-64 shrink-0 border-r border-border lg:block">{sidebarContent}</aside>

        {drawerOpen ? (
          <div
            className="fixed inset-0 z-40 flex lg:hidden"
            role="dialog"
            aria-modal="true"
            aria-label={t("sidebar.menu")}
          >
            <div className="w-72 max-w-[85vw] border-r border-border shadow-2xl">{sidebarContent}</div>
            <button
              type="button"
              aria-label={t("error.dismiss")}
              className="flex-1 bg-black/50 backdrop-blur-xs"
              onClick={() => setDrawerOpen(false)}
            />
          </div>
        ) : null}

        <main className="flex min-w-0 flex-1 flex-col">
          <header className="sw-safe-top flex flex-wrap items-center justify-between gap-2 border-b border-border bg-surface px-3 pb-2.5 sm:px-4">
            <div className="flex min-w-0 items-center gap-2">
              <button
                type="button"
                aria-label={t("sidebar.menu")}
                onClick={() => setDrawerOpen(true)}
                className="rounded-md p-1.5 text-fg hover:bg-surface-2 lg:hidden"
              >
                <Menu className="size-4" />
              </button>
              <span className="truncate text-sm font-medium text-fg">
                {activeSession ? activeSession.title.trim() || t("sidebar.untitled") : t("sidebar.newSession")}
              </span>
            </div>

            {activeSession !== null ? (
              <div className="sw-no-scrollbar flex max-w-full flex-nowrap items-center gap-1.5 overflow-x-auto text-xs">
                {hasSwarmPlugin ? (
                  <div role="tablist" className="inline-flex shrink-0 rounded-full bg-surface-2/85 p-0.5">
                    <button
                      type="button"
                      role="tab"
                      aria-selected={activeTab === "chat"}
                      onClick={() => setActiveTab("chat")}
                      className={`inline-flex items-center gap-1 rounded-full px-2.5 py-1 text-[11px] transition ${
                        activeTab === "chat" ? "bg-surface text-fg shadow-xs" : "text-muted hover:text-fg"
                      }`}
                    >
                      <MessageSquare className="size-3" aria-hidden="true" />
                      <span>{t("chat.tabChat")}</span>
                    </button>
                    <button
                      type="button"
                      role="tab"
                      aria-selected={activeTab === "swarm"}
                      onClick={() => setActiveTab("swarm")}
                      className={`inline-flex items-center gap-1 rounded-full px-2.5 py-1 text-[11px] transition ${
                        activeTab === "swarm" ? "bg-surface text-fg shadow-xs" : "text-muted hover:text-fg"
                      }`}
                    >
                      <Users className="size-3" aria-hidden="true" />
                      <span>{t("chat.tabSwarm")}</span>
                    </button>
                  </div>
                ) : null}

                {activeCan("session/setModel") && allModels.length > 0 ? (
                  <select
                    aria-label={t("newSession.model")}
                    disabled={!connected}
                    value={activeSession.modelId}
                    onChange={(e) => {
                      const nextModelId = e.target.value as ModelId;
                      const chosen = allModels.find((m) => m.model.id === nextModelId)?.model;
                      const nextReason: ReasoningLevel =
                        chosen &&
                        activeSession.reasoning !== "off" &&
                        chosen.reasoningLevels.includes(activeSession.reasoning)
                          ? activeSession.reasoning
                          : "off";
                      void clientRef.current
                        ?.request("session/setModel", {
                          sessionId: activeSession.id,
                          modelId: nextModelId,
                          reasoning: nextReason,
                        })
                        .catch((err: unknown) => setBannerError(err instanceof Error ? err.message : String(err)));
                    }}
                    className="max-w-44 shrink-0 truncate rounded-md border border-border bg-bg px-2 py-1 text-[11px] text-fg outline-none disabled:opacity-50"
                  >
                    {activeModel === null ? (
                      <option value={activeSession.modelId} disabled>
                        {activeSession.modelId}
                      </option>
                    ) : null}
                    {allModels.map(({ model, providerName }) => (
                      <option key={model.id} value={model.id}>
                        {model.name} ({providerName})
                      </option>
                    ))}
                  </select>
                ) : null}

                {activeCan("session/setModel") && activeModel && activeModel.reasoningLevels.length > 0 ? (
                  <select
                    aria-label={t("newSession.reasoning")}
                    disabled={!connected}
                    value={activeSession.reasoning}
                    onChange={(e) => {
                      const nextReason = e.target.value as ReasoningLevel;
                      void clientRef.current
                        ?.request("session/setModel", {
                          sessionId: activeSession.id,
                          modelId: activeSession.modelId,
                          protocol: activeSession.protocol,
                          reasoning: nextReason,
                        })
                        .catch((err: unknown) => setBannerError(err instanceof Error ? err.message : String(err)));
                    }}
                    className="shrink-0 rounded-md border border-border bg-bg px-2 py-1 text-[11px] text-fg outline-none disabled:opacity-50"
                  >
                    <option value="off">{t("chat.reasoning.off")}</option>
                    {activeModel.reasoningLevels.map((lvl) => (
                      <option key={lvl} value={lvl}>
                        {REASONING_KEYS[lvl] !== undefined ? t(REASONING_KEYS[lvl]) : lvl}
                      </option>
                    ))}
                  </select>
                ) : null}

                {!externalReadOnly && (
                  <select
                    aria-label={t("chat.permissionMode")}
                    disabled={!connected || permMode === null}
                    value={permMode ?? ""}
                    onChange={(e) => {
                      const capturedId = activeSession.id;
                      const next = e.target.value as PermissionMode;
                      const client = clientRef.current;
                      if (!client || !permissions?.allowedModes.includes(next) || next === permissions.mode) return;
                      const seq = ++auxiliary.current.mode;
                      setPermissions(undefined);
                      void client.request("permission/setMode", { sessionId: capturedId, mode: next }).then(
                        (result) => {
                          if (
                            clientRef.current === client &&
                            activeSessionRef.current === capturedId &&
                            seq === auxiliary.current.mode
                          )
                            setPermissions(result);
                        },
                        (err: unknown) => {
                          if (
                            clientRef.current !== client ||
                            activeSessionRef.current !== capturedId ||
                            seq !== auxiliary.current.mode
                          )
                            return;
                          setBannerError(err instanceof Error ? err.message : String(err));
                          readPermissions(client, capturedId);
                        },
                      );
                    }}
                    className="shrink-0 rounded-md border border-border bg-bg px-2 py-1 text-[11px] text-fg outline-none disabled:opacity-50"
                  >
                    {permMode === null ? (
                      <option value="" disabled>
                        {t("chat.modeLoading")}
                      </option>
                    ) : null}
                    {permissions?.allowedModes.map((m) => (
                      <option key={m} value={m}>
                        {t(PERM_KEYS[m])}
                      </option>
                    ))}
                    {permMode !== null && !permissions?.allowedModes.includes(permMode) ? (
                      <option value={permMode} disabled>
                        {t(PERM_KEYS[permMode])}
                      </option>
                    ) : null}
                  </select>
                )}
              </div>
            ) : (
              <div className="sw-no-scrollbar flex max-w-full flex-nowrap items-center gap-1.5 overflow-x-auto text-xs">
                {projects.length > 0 ? (
                  <select
                    aria-label={t("newSession.project")}
                    disabled={!connected}
                    value={newProjectId}
                    onChange={(e) => setNewProjectId(e.target.value)}
                    className="max-w-36 shrink-0 truncate rounded-md border border-border bg-bg px-2 py-1 text-[11px] text-fg outline-none disabled:opacity-50"
                  >
                    <option value="">{t("sidebar.noProject")}</option>
                    {projects.map((p) => (
                      <option key={p.id} value={p.id}>
                        {p.name}
                      </option>
                    ))}
                  </select>
                ) : null}

                {allModels.length > 0 ? (
                  <select
                    aria-label={t("newSession.model")}
                    disabled={!connected}
                    value={newModelId}
                    onChange={(e) => {
                      setNewModelId(e.target.value);
                      const chosen = allModels.find((m) => m.model.id === e.target.value)?.model;
                      setNewReasoning(chosen ? pickDefaultReasoning(chosen.reasoningLevels) : "off");
                    }}
                    className="max-w-44 shrink-0 truncate rounded-md border border-border bg-bg px-2 py-1 text-[11px] text-fg outline-none disabled:opacity-50"
                  >
                    {allModels.map(({ model, providerName }) => (
                      <option key={model.id} value={model.id}>
                        {model.name} ({providerName})
                      </option>
                    ))}
                  </select>
                ) : null}

                {draftModel && draftModel.reasoningLevels.length > 0 ? (
                  <select
                    aria-label={t("newSession.reasoning")}
                    disabled={!connected}
                    value={newReasoning}
                    onChange={(e) => setNewReasoning(e.target.value as ReasoningLevel)}
                    className="shrink-0 rounded-md border border-border bg-bg px-2 py-1 text-[11px] text-fg outline-none disabled:opacity-50"
                  >
                    <option value="off">{t("chat.reasoning.off")}</option>
                    {draftModel.reasoningLevels.map((lvl) => (
                      <option key={lvl} value={lvl}>
                        {REASONING_KEYS[lvl] !== undefined ? t(REASONING_KEYS[lvl]) : lvl}
                      </option>
                    ))}
                  </select>
                ) : null}

                <select
                  aria-label={t("chat.permissionMode")}
                  disabled={!connected || !defaults}
                  value={effectiveDraftPermMode ?? ""}
                  onChange={(e) => setDraftPermMode(e.target.value as PermissionMode)}
                  className="shrink-0 rounded-md border border-border bg-bg px-2 py-1 text-[11px] text-fg outline-none disabled:opacity-50"
                >
                  {effectiveDraftPermMode === null ? (
                    <option value="" disabled>
                      {t("chat.modeLoading")}
                    </option>
                  ) : null}
                  {defaults?.allowedModes.map((m) => (
                    <option key={m} value={m}>
                      {t(PERM_KEYS[m])}
                    </option>
                  ))}
                </select>
              </div>
            )}
          </header>

          {connected && (activeSessionId === null ? defaults : permissions) === null ? (
            <button
              type="button"
              className="border-b border-border px-3 py-2 text-sm text-danger"
              onClick={() => {
                if (clientRef.current) readPermissions(clientRef.current, activeSessionId);
              }}
            >
              {t("chat.permissionRetry")}
            </button>
          ) : null}
          {!connected ? (
            <div
              role="status"
              className="flex flex-wrap items-center justify-between gap-2 border-b border-warn/30 bg-warn-bg px-4 py-1.5 text-xs text-warn"
            >
              <span className="flex min-w-0 items-center gap-1.5">
                {connState.phase === "connecting" || connState.phase === "reconnecting" ? (
                  <Loader2 className="size-3.5 shrink-0 animate-spin" aria-hidden="true" />
                ) : null}
                <span className="break-words">
                  {connState.phase === "reconnecting"
                    ? t("conn.reconnecting", { seconds: connState.retryInSeconds })
                    : connState.phase === "connecting"
                      ? t("conn.connecting")
                      : t("conn.disconnected")}
                  {connState.lastError ? ` · ${connState.lastError}` : ""}
                </span>
              </span>
              <button
                type="button"
                onClick={() => clientRef.current?.reconnectNow()}
                className="inline-flex shrink-0 items-center gap-1 rounded border border-warn/40 px-2 py-0.5 text-[11px] hover:bg-warn/10"
              >
                <RefreshCw className="size-3" aria-hidden="true" />
                <span>{t("conn.reconnectNow")}</span>
              </button>
            </div>
          ) : null}

          {bannerError !== null ? (
            <div
              role="alert"
              className="flex items-start justify-between gap-3 border-b border-danger/30 bg-danger-bg px-4 py-2 text-xs text-danger"
            >
              <span className="min-w-0 flex-1 break-words">{bannerError}</span>
              <button type="button" onClick={() => setBannerError(null)} className="shrink-0 underline">
                {t("error.dismiss")}
              </button>
            </div>
          ) : null}

          {activeSession !== null && activeTab === "swarm" && hasSwarmPlugin ? (
            <SwarmView
              key={activeSession.id}
              snapshot={swarm}
              loading={
                swarmState === "loading" || (swarmState === "idle" && content === null && sessionLoadError === null)
              }
              error={swarmState === "error"}
              onRetry={() => {
                const client = clientRef.current;
                if (client !== null) void refreshSwarm(client, activeSession.id);
              }}
              isSubagent={activeIsSubagent}
              connected={connected}
              t={t}
              onCreate={async () => {
                const client = clientRef.current;
                const capturedId = activeSession.id;
                if (client === null) return;
                try {
                  const res = await client.request("swarm/create", { rootSessionId: capturedId });
                  if (clientRef.current === client && activeSessionRef.current === capturedId) {
                    swarmSeqRef.current += 1;
                    setSwarm(res.snapshot);
                    setSwarmState("ready");
                  }
                } catch (error) {
                  setBannerError(error instanceof Error ? error.message : String(error));
                  throw error;
                }
              }}
              drafts={boardDrafts}
              sessions={sessions}
              projectPath={projects.find((p) => p.id === swarm?.team.projectId)?.path ?? null}
              onEarlier={async (swarmId, beforeSeq) => {
                const client = clientRef.current;
                const capturedId = activeSession.id;
                if (!client) throw new Error(t("swarm.loadFailed"));
                try {
                  const { snapshot } = await client.request("swarm/get", {
                    swarmId,
                    beforeSeq,
                    messageLimit: BOARD_PAGE_SIZE,
                  });
                  if (clientRef.current !== client || activeSessionRef.current !== capturedId) return;
                  if (!snapshot) throw new Error(t("swarm.loadFailed"));
                  setSwarm((current) => mergeBoard(current, snapshot, beforeSeq));
                } catch (error) {
                  if (clientRef.current === client && activeSessionRef.current === capturedId)
                    setBannerError(error instanceof Error ? error.message : String(error));
                  throw error;
                }
              }}
              onPostMessage={async (swarmId: SwarmId, body: string, requestId: string) => {
                const client = clientRef.current;
                const capturedId = activeSession.id;
                if (client === null) return false;
                try {
                  await client.request("swarm/postMessage", { swarmId, body, requestId });
                } catch (error) {
                  if (clientRef.current === client && activeSessionRef.current === capturedId)
                    setBannerError(error instanceof Error ? error.message : String(error));
                  return false;
                }
                void refreshSwarm(client, capturedId);
                return true;
              }}
              onUpdateTask={async (swarmId: SwarmId, taskId: SwarmTaskId, status: SwarmTaskStatus) => {
                const client = clientRef.current;
                const capturedId = activeSession.id;
                if (client === null) return;
                try {
                  await client.request("swarm/updateTask", { swarmId, taskId, status });
                } catch (error) {
                  setBannerError(error instanceof Error ? error.message : String(error));
                  throw error;
                }
                void refreshSwarm(client, capturedId);
              }}
            />
          ) : (
            <>
              {activeSession && content && content.turns.length > 0 ? (
                <ChatHistory
                  key={`history:${activeSession.id}`}
                  content={content}
                  timeline={timeline}
                  sessionId={activeSession.id}
                  anchors={historyAnchors}
                  followRequest={followRequest}
                  t={t}
                />
              ) : (
                <div className="min-h-0 flex-1 overflow-y-auto px-3 py-4 sm:px-4">
                  <div className="mx-auto flex max-w-3xl flex-col gap-5">
                    {activeSession === null ? (
                      <div className="flex flex-col items-center justify-center gap-2.5 py-16 text-center">
                        <SokamiLogo className="mb-1 h-7 w-auto text-fg/90" />
                        <h2 className="text-base font-medium text-fg">{t("chat.emptyTitle")}</h2>
                        <p className="max-w-sm text-xs text-muted">
                          {allModels.length === 0 ? t("newSession.noModels") : t("chat.emptyDesc")}
                        </p>
                      </div>
                    ) : sessionLoadError !== null && content === null ? (
                      <div className="flex flex-col items-center gap-3 py-12 text-center text-xs">
                        <p role="alert" className="max-w-md break-words text-danger">
                          {t("chat.loadFailed", { message: sessionLoadError })}
                        </p>
                        <button
                          type="button"
                          disabled={!connected}
                          onClick={() => {
                            const client = clientRef.current;
                            if (client !== null) void loadSessionDetail(client, activeSession.id);
                          }}
                          className="rounded-lg border border-border px-3 py-1.5 text-fg hover:bg-surface-2 disabled:opacity-40"
                        >
                          {t("chat.retry")}
                        </button>
                      </div>
                    ) : content === null ? (
                      <div className="flex justify-center py-12">
                        <Loader2 className="size-5 animate-spin text-muted" />
                      </div>
                    ) : (
                      <p className="py-12 text-center text-xs text-muted">
                        {t(externalReadOnly ? "chat.externalEmpty" : "chat.noMessages")}
                      </p>
                    )}
                  </div>
                </div>
              )}

              <PromptsBar
                key={`prompts:${activeSessionId ?? "draft"}`}
                connected={connected}
                approvals={sessionApprovals}
                clarifications={sessionClarifications}
                plans={sessionPlans}
                planMode={permissions?.planMode ? t(PERM_KEYS[permissions.planMode]) : null}
                t={t}
                onRespondApproval={handleRespondApproval}
                onRespondClarification={handleRespondClarification}
                onRespondPlan={handleRespondPlan}
              />

              <TodoStrip
                key={`todos:${activeSessionId ?? "draft"}`}
                todos={content?.todos}
                running={runningTurn !== null}
                t={t}
              />

              {externalReadOnly ? (
                <div role="status" className="sw-safe-bottom border-t border-border bg-surface p-3 text-sm text-muted">
                  {t("chat.externalExecutor")}
                </div>
              ) : (
                <div className="sw-safe-bottom bg-bg px-3 pt-1 sm:px-4">
                  <div className="mx-auto flex max-w-3xl flex-col gap-2 rounded-3xl bg-surface p-3 shadow-sm ring-1 ring-border transition-[box-shadow,ring-color] duration-150 focus-within:shadow-md focus-within:ring-muted/45">
                    {draft.conflict && (
                      <div role="alert" className="flex min-w-0 flex-col gap-2 text-sm">
                        <strong>{t("draft.conflict")}</strong>
                        <div className="max-h-28 overflow-auto whitespace-pre-wrap break-words">
                          {draft.conflict.quotes?.map((q) => (
                            <div key={q.id}>{q.markdown}</div>
                          ))}
                          {draft.conflict.text}
                          {draft.conflict.attachments?.map((a) => (
                            <div key={a.resourceId}>{a.filename ?? a.mimeType}</div>
                          ))}
                        </div>
                        <div className="flex flex-wrap gap-2">
                          <button
                            type="button"
                            className="rounded-md bg-surface-2 p-2"
                            onClick={() => drafts.resolve(currentPlaceKey, "remote")}
                          >
                            {t("draft.remote")}
                          </button>
                          <button
                            type="button"
                            className="rounded-md bg-surface-2 p-2"
                            onClick={() => drafts.resolve(currentPlaceKey, "local")}
                          >
                            {t("draft.local")}
                          </button>
                        </div>
                      </div>
                    )}
                    {draft.quotes.length > 0 && (
                      <div className="max-h-32 overflow-auto">
                        {draft.quotes.map((q) => (
                          <details key={q.id} className="min-w-0 break-words text-xs">
                            <summary className="cursor-pointer break-all py-1">
                              {q.label}
                              {q.detail ? ` · ${q.detail}` : ""}
                            </summary>
                            <div className="whitespace-pre-wrap break-words">{q.markdown}</div>
                            <button
                              type="button"
                              className="rounded-md bg-surface-2 p-2"
                              disabled={sending}
                              onClick={() => drafts.removeQuote(currentPlaceKey, q.id)}
                            >
                              {t("draft.removeQuote")}
                            </button>
                          </details>
                        ))}
                      </div>
                    )}
                    {!!(draft.attachments.length || transfers.length) && (
                      <div className="max-h-32 overflow-y-auto text-xs" aria-live="polite">
                        {draft.attachments.map((a) => (
                          <div className="flex items-center gap-2" key={a.resourceId}>
                            <span className="min-w-0 flex-1 truncate">{a.filename ?? a.mimeType}</span>
                            <button
                              type="button"
                              className="rounded p-2 text-muted hover:text-fg"
                              disabled={sending}
                              aria-label={t("upload.remove", { name: a.filename ?? a.mimeType })}
                              onClick={() => drafts.removeAttachment(currentPlaceKey, a.resourceId)}
                            >
                              <X className="size-4" aria-hidden="true" />
                            </button>
                          </div>
                        ))}
                        {transfers.map((item) => (
                          <div className="flex flex-wrap items-center gap-2" key={item.id}>
                            <span className="min-w-12 flex-1 truncate">{item.file.name}</span>
                            {item.problem ? (
                              <>
                                <span className="text-danger">{t(item.problem)}</span>
                                <button
                                  type="button"
                                  className="rounded p-2"
                                  disabled={!connected || !!draft.conflict}
                                  onClick={() => void uploads.retry(item.id)}
                                >
                                  {t("upload.retry")}
                                </button>
                              </>
                            ) : (
                              <span className="text-muted tabular-nums">
                                {t("upload.progress", {
                                  percent: Math.floor((100 * item.uploaded) / Math.max(1, item.file.size)),
                                })}
                              </span>
                            )}
                            <button
                              type="button"
                              className="rounded p-2 text-muted hover:text-fg"
                              onClick={() => uploads.cancel(item.id)}
                              aria-label={t("upload.remove", { name: item.file.name })}
                            >
                              <X className="size-4" aria-hidden="true" />
                            </button>
                          </div>
                        ))}
                      </div>
                    )}
                    {queued.length > 0 && queued[0]?.sessionId === activeSessionId && (
                      <details className="max-h-32 overflow-auto px-1 text-xs">
                        <summary className="cursor-pointer py-1.5">
                          {t("chat.queuedCount", { count: queued.length })}
                        </summary>
                        {queued.map((item) => (
                          <div key={item.id} className="flex items-center gap-1 py-1">
                            <div className="min-w-0 flex-1 whitespace-pre-wrap break-words">
                              <div>{item.text}</div>
                              {item.attachments?.map((a) => (
                                <span key={a.resourceId}>{a.filename ?? a.mimeType} </span>
                              ))}
                              {item.paused && (
                                <span className="text-warn">
                                  {item.blockedReason
                                    ? t("chat.queueBlocked", { reason: item.blockedReason })
                                    : t("chat.queuePaused")}
                                </span>
                              )}
                            </div>
                            {item.paused && activeCan("turn/queuePromote") && (
                              <button
                                type="button"
                                disabled={!connected || !!queueBusy}
                                className="shrink-0 p-2"
                                onClick={() => void actOnQueue(item, "turn/queuePromote")}
                              >
                                {t("chat.retry")}
                              </button>
                            )}
                            {activeCan("turn/queueRemove") && (
                              <button
                                type="button"
                                disabled={!connected || !!queueBusy}
                                className="shrink-0 p-2"
                                onClick={() => void actOnQueue(item, "turn/queueRemove")}
                              >
                                {t("chat.queueRemove")}
                              </button>
                            )}
                          </div>
                        ))}
                      </details>
                    )}
                    {activeSessionId && draft.revision === null && connected && (
                      <button type="button" onClick={() => void drafts.refresh(activeSessionId)}>
                        {t("draft.retry")}
                      </button>
                    )}
                    <textarea
                      rows={2}
                      readOnly={sending}
                      onBlur={() => void drafts.save(currentPlaceKey)}
                      aria-label={t("chat.composerLabel")}
                      value={composer}
                      onChange={(e) => setComposerForPlace(currentPlaceKey, e.target.value)}
                      onKeyDown={handleComposerKeyDown}
                      placeholder={t("chat.placeholder")}
                      className="max-h-40 w-full resize-none bg-transparent px-1 text-sm text-fg outline-none placeholder:text-muted"
                    />
                    <div className="flex flex-wrap items-center justify-end gap-1.5">
                      <input
                        type="file"
                        hidden
                        multiple
                        ref={filePicker}
                        onChange={(event) => {
                          const files = Array.from(event.currentTarget.files ?? []);
                          event.currentTarget.value = "";
                          if (!sendingRef.current && files.length) void uploads.add(currentPlaceKey, files);
                        }}
                      />
                      <button
                        type="button"
                        className="mr-auto rounded-full p-2 text-muted hover:bg-surface-2 hover:text-fg disabled:opacity-40"
                        aria-label={t("upload.add")}
                        title={t("upload.add")}
                        disabled={
                          !connected ||
                          sending ||
                          !!draft.conflict ||
                          (activeSessionId !== null && draft.revision === null)
                        }
                        onClick={() => filePicker.current?.click()}
                      >
                        <Paperclip className="size-4" aria-hidden="true" />
                      </button>
                      {runningTurn !== null ? (
                        <>
                          <button
                            type="button"
                            disabled={sending || draftBlocked || !hasInput || !connected}
                            onClick={() => void handleSend("queue")}
                            className="rounded-full bg-surface-2 px-3 py-1.5 text-xs text-fg transition hover:opacity-90 disabled:opacity-40"
                          >
                            {t("chat.queue")}
                          </button>
                          <button
                            type="button"
                            disabled={sending || draftBlocked || !hasInput || !connected}
                            onClick={() => void handleSend("steer")}
                            className="rounded-full bg-surface-2 px-3 py-1.5 text-xs text-fg transition hover:opacity-90 disabled:opacity-40"
                          >
                            {t("chat.steer")}
                          </button>
                          <button
                            type="button"
                            disabled={!connected || stopping || !activeCan("turn/interrupt")}
                            onClick={() => void handleStop()}
                            className="inline-flex items-center gap-1 rounded-full bg-danger-bg px-3.5 py-1.5 text-xs text-danger transition hover:opacity-90 disabled:opacity-40"
                          >
                            <Square className="size-2.5 fill-current" aria-hidden="true" />
                            <span>{stopping ? t("chat.stopping") : t("chat.stop")}</span>
                          </button>
                        </>
                      ) : (
                        <button
                          type="button"
                          disabled={
                            sending ||
                            draftBlocked ||
                            !hasInput ||
                            !connected ||
                            (activeSession === null && allModels.length === 0)
                          }
                          onClick={() => void handleSend("normal")}
                          className="inline-flex items-center gap-1.5 rounded-full bg-accent px-4 py-1.5 text-xs text-accent-fg shadow-xs transition hover:opacity-90 disabled:opacity-40"
                        >
                          <Send className="size-3.5" aria-hidden="true" />
                          <span>{t("chat.send")}</span>
                        </button>
                      )}
                    </div>
                  </div>
                </div>
              )}
            </>
          )}
        </main>

        {deleteTarget !== null ? (
          <div
            className="fixed inset-0 z-50 flex items-center justify-center bg-black/55 p-4 backdrop-blur-xs"
            role="dialog"
            aria-modal="true"
            aria-labelledby="sw-delete-session-title"
          >
            <button
              type="button"
              aria-label={t("sidebar.cancel")}
              onClick={() => {
                if (!deleting) setDeleteTarget(null);
              }}
              className="absolute inset-0 cursor-default"
            />
            <div className="relative z-10 w-full max-w-sm rounded-3xl bg-surface p-5 shadow-2xl ring-1 ring-border">
              <h2 id="sw-delete-session-title" className="text-sm font-semibold text-fg">
                {t("sidebar.deleteSession")}
              </h2>
              <p className="mt-2 break-words text-xs text-muted">
                {t("sidebar.deleteConfirm", {
                  title: deleteTarget.title.trim() || t("sidebar.untitled"),
                })}
              </p>
              <div className="mt-4 flex justify-end gap-2 text-xs">
                <button
                  type="button"
                  disabled={deleting}
                  onClick={() => setDeleteTarget(null)}
                  className="rounded-lg border border-border px-3 py-1.5 text-fg hover:bg-surface-2 disabled:opacity-50"
                >
                  {t("sidebar.cancel")}
                </button>
                <button
                  type="button"
                  disabled={deleting || !connected}
                  onClick={() => void handleDeleteSession(deleteTarget)}
                  className="rounded-full bg-danger-solid px-3.5 py-1.5 text-white transition hover:opacity-90 disabled:opacity-50"
                >
                  {t("sidebar.confirmDelete")}
                </button>
              </div>
            </div>
          </div>
        ) : null}
      </div>
    </ArtifactSandboxContext.Provider>
  );
}
