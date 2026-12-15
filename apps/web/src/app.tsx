import type {
  ApprovalId,
  ClarificationId,
  ModelId,
  ProjectId,
  ResourceId,
  SessionId,
  SwarmId,
  SwarmTaskId,
  TurnId,
} from "@sokami/contracts";
import type {
  ModelProtocol,
  ModelProvider,
  ReasoningLevel,
  SupportedReasoningLevel,
} from "@sokami/host-models/protocol";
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
import type {
  QueuedMessage,
  SessionAction,
  SessionActionPolicy,
  SessionDeletionPreview,
  SessionSummary,
} from "@sokami/host-sessions/protocol";
import type { SwarmSnapshot, SwarmTaskStatus } from "@sokami/host-swarm/protocol";
import { businessCode } from "@sokami/rpc";
import { Dialog, DialogContent, DialogDescription, DialogTitle } from "@sokami/ui-desktop/components/dialog";
import { Sheet, SheetContent, SheetTitle, SheetTrigger } from "@sokami/ui-desktop/components/sheet";
import { BOARD_PAGE_SIZE, createBoardDrafts, mergeBoard } from "@sokami/ui-desktop/lib/message-board";
import {
  Archive,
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
  Users,
  X,
} from "lucide-react";
import {
  type KeyboardEvent,
  useCallback,
  useEffect,
  useEffectEvent,
  useMemo,
  useRef,
  useState,
  useSyncExternalStore,
} from "react";
import { AuthScreen } from "./components/auth-screen.tsx";
import { ChatHistory, type HistoryAnchor } from "./components/chat-history.tsx";
import { ArtifactSandboxContext } from "./components/markdown-view.tsx";
import { PromptsBar } from "./components/prompts-bar.tsx";
import { SessionNavigation } from "./components/session-navigation.tsx";
import { PERM_KEYS, SessionSettings } from "./components/session-settings.tsx";
import { SokamiLogo } from "./components/sokami-logo.tsx";
import { SwarmView } from "./components/swarm-view.tsx";
import { TodoStrip } from "./components/todo-strip.tsx";
import { createWebDrafts, type DraftKey, webDraftText } from "./drafts.ts";
import { createTranslator, detectInitialLocale, type WebLocale, type WebMessageKey } from "./i18n.ts";
import { resumeSession, SessionCatalog, sessionVisits } from "./lib/session-catalog.ts";
import { flattenModels, type SessionModelChoice } from "./lib/session-model.ts";
import {
  type AuthFailureReason,
  type ConnectionSnapshot,
  isValidTokenFormat,
  normalizeServerUrl,
  SokamiRemoteClient,
} from "./rpc-client.ts";
import { createWebSends, PreviousDraftAccepted, type SendCommand, SendInterrupted, sendErrorText } from "./sends.ts";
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

const AUTH_ERROR_KEYS: Record<AuthFailureReason, WebMessageKey> = {
  revoked: "auth.errorRevoked",
  unauthorized: "auth.errorUnauthorized",
  origin: "auth.errorOrigin",
  version_mismatch: "auth.errorVersionMismatch",
  forbidden: "auth.errorForbidden",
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

  const [catalog] = useState(() => new SessionCatalog());
  const [sessions, setSessions] = useState(catalog.current);
  const visits = useMemo(
    () => sessionVisits(creds?.serverOrigin ?? "", () => window.localStorage),
    [creds?.serverOrigin],
  );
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
  const [showArchive, setShowArchive] = useState(false);
  const [deleteCheck, setDeleteCheck] = useState<"checking" | "ready" | "failed" | SessionDeletionPreview>("checking");
  const [deleteError, setDeleteError] = useState<string | null>(null);
  const deleteTrigger = useRef<HTMLButtonElement | null>(null);
  const deleteCancel = useRef<HTMLButtonElement>(null);
  const drawerTitle = useRef<HTMLHeadingElement>(null);
  const [deleting, setDeleting] = useState(false);
  const [drawerOpen, setDrawerOpen] = useState(false);
  const [deleteTarget, setDeleteTarget] = useState<SessionSummary | null>(null);
  const [bannerError, setBannerError] = useState<string | null>(null);

  const [newProjectId, setNewProjectId] = useState<string>("");
  const [newModelId, setNewModelId] = useState<string>("");
  const [newProtocol, setNewProtocol] = useState<ModelProtocol | null>(null);
  const [newReasoning, setNewReasoning] = useState<ReasoningLevel>("off");
  const [draftPermMode, setDraftPermMode] = useState<PermissionMode | null>(null);

  const clientRef = useRef<SokamiRemoteClient | null>(null);
  const activeSessionRef = useRef<SessionId | null>(null);
  const inNewDraftRef = useRef(false);
  const viewingArchive = useRef(false);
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
  const removedDuringStart = useRef<Set<SessionId> | null>(null);

  const t = useMemo(() => createTranslator(locale), [locale]);
  tRef.current = t;

  useEffect(() => {
    const peer = clientRef.current;
    setDeleteCheck("checking");
    setDeleteError(null);
    if (!deleteTarget || !peer || connState.phase !== "connected") return;
    const controller = new AbortController();
    void peer
      .request("session/prepareDelete", { sessionId: deleteTarget.id }, controller.signal)
      .then(({ workspace }) => {
        if (controller.signal.aborted || clientRef.current !== peer) return;
        if (workspace === null) setDeleteCheck("ready");
        else if (
          workspace &&
          [workspace.files, workspace.directories, workspace.bytes].every((n) => Number.isSafeInteger(n) && n >= 0)
        )
          setDeleteCheck(workspace);
        else setDeleteCheck("failed");
      })
      .catch((error) => {
        if (controller.signal.aborted || clientRef.current !== peer) return;
        setDeleteCheck("failed");
        if (businessCode(error) === "session.workspace_in_use")
          setDeleteError(tRef.current("sidebar.workspaceOccupied"));
      });
    return () => controller.abort();
  }, [deleteTarget, connState.phase]);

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
  const sends = useMemo(() => createWebSends(drafts.origin, () => window.localStorage), [drafts]);
  const currentPlaceKey: DraftKey = activeSessionId ?? `new:${newProjectId}`;
  const filePicker = useRef<HTMLInputElement>(null);
  const uploads = useMemo(() => createWebUploads(drafts), [drafts]);
  const transfers = useSyncExternalStore(uploads.subscribe, uploads.snapshot).filter(
    (item) => item.key === currentPlaceKey,
  );
  const draft = useSyncExternalStore(drafts.subscribe, () => drafts.read(currentPlaceKey));
  const setComposerForPlace = useCallback(
    (place: DraftKey, next: string | ((prev: string) => string)): void => {
      if (place.startsWith("new:") && !inNewDraftRef.current) {
        inNewDraftRef.current = true;
        visits.save(place);
      }
      drafts.edit(place, typeof next === "function" ? next(drafts.read(place).text) : next);
    },
    [drafts, visits],
  );
  const resetClientState = useCallback((): void => {
    subSeqRef.current += 1;
    swarmSeqRef.current += 1;
    sendSeqRef.current += 1;
    sendTokenRef.current += 1;
    connectSeqRef.current += 1;
    navSeqRef.current += 1;
    activeSessionRef.current = null;
    viewingArchive.current = false;
    removedDuringStart.current = null;
    inNewDraftRef.current = false;
    sendingRef.current = false;
    stoppingRef.current = false;
    catalog.cancel();
    setSessions(catalog.replace([]));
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
    setShowArchive(false);
    setNewProtocol(null);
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
  }, [timeline, historyAnchors, catalog]);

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

  useEffect(() => {
    if (!drawerOpen) return;
    const desktop = window.matchMedia("(min-width: 64rem)");
    const closeOnResize = () => {
      if (desktop.matches) setDrawerOpen(false);
    };
    desktop.addEventListener("change", closeOnResize);
    return () => desktop.removeEventListener("change", closeOnResize);
  }, [drawerOpen]);

  const allModels = useMemo(() => flattenModels(providers), [providers]);

  // Keep `newModelId` and `newReasoning` valid whenever models are loaded or removed.
  useEffect(() => {
    const existing = allModels.find((m) => m.model.id === newModelId);
    if (existing !== undefined) {
      if (newProtocol !== null && !existing.protocols.includes(newProtocol)) setNewProtocol(null);
      if (newReasoning !== "off" && !existing.model.reasoningLevels.includes(newReasoning)) {
        setNewReasoning(pickDefaultReasoning(existing.model.reasoningLevels));
      }
      return;
    }
    setNewProtocol(null);
    const first = allModels[0];
    if (first !== undefined) {
      setNewModelId(first.model.id);
      setNewReasoning(pickDefaultReasoning(first.model.reasoningLevels));
    } else if (newModelId !== "") {
      setNewModelId("");
      setNewReasoning("off");
    }
  }, [allModels, newModelId, newReasoning, newProtocol]);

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
        connectSeqRef.current++;
        catalog.cancel();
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
      catalog.begin();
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
          const sorted = catalog.replace(sesRes.sessions);
          setSessions(sorted);
          setProjects(prjRes.projects);
          setProviders(provRes.providers);

          const cur = activeSessionRef.current;
          const saved = cur === null && !inNewDraftRef.current ? visits.read() : undefined;
          const targetId = resumeSession(sorted, cur, viewingArchive.current, inNewDraftRef.current, saved);
          // A valid selection made during the sync already has its own subscription.
          if (navSeq !== navSeqRef.current && targetId === cur) return;
          if (saved?.startsWith("new:")) {
            const projectId = saved.slice(4);
            setNewProjectId(prjRes.projects.some((p) => p.id === projectId) ? projectId : "");
          }
          viewingArchive.current =
            viewingArchive.current &&
            targetId === cur &&
            sorted.some((s) => s.id === cur && s.archivedAt !== undefined);
          inNewDraftRef.current = targetId === null;
          // Update ref SYNCHRONOUSLY before awaiting `loadSessionDetail` so fast loopback replies are never dropped!
          activeSessionRef.current = targetId;
          setActiveSessionId(targetId);
          if (targetId !== cur) {
            if (cur !== null) {
              void client.request("session/unsubscribe", { sessionId: cur }).catch(() => {});
              setShowArchive(false);
              setActiveTab("chat");
            }
            if (targetId && (cur !== null || saved !== targetId)) visits.save(targetId);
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
          catalog.cancel();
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
        setSessions(catalog.update(session));
      }),
      client.onNotification("session/removed", ({ sessionId }) => {
        removedDuringStart.current?.add(sessionId);
        setSessions(catalog.remove(sessionId));
        applyPending(() => {
          setApprovals((prev) => prev.filter((a) => a.sessionId !== sessionId));
          setClarifications((prev) => prev.filter((c) => c.sessionId !== sessionId));
          setPlans((prev) => prev.filter((p) => p.sessionId !== sessionId));
        });
        setDeleteTarget((prev) => (prev?.id === sessionId ? null : prev));
        uploads.remove(sessionId);
        drafts.remove(sessionId);
        sends.remove(sessionId);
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
          viewingArchive.current = false;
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
      client.onNotification("session/markersUpdated", ({ sessionId, resync }) => {
        if (resync) timeline.rewound(sessionId);
      }),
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
          ancestor = catalog.current.find((s) => s.id === ancestor)?.parentSessionId;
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
        catalog.cancel();
        pendingChanges.current = null;
        timeline.disconnect();
      }
    };
  }, [
    creds,
    catalog,
    visits,
    drafts,
    sends,
    uploads,
    loadSessionDetail,
    readPermissions,
    refreshSwarm,
    resetClientState,
    timeline,
    historyAnchors,
    refreshPending,
  ]);

  const selectSession = async (sessionId: SessionId, fromArchive = false): Promise<void> => {
    setDrawerOpen(false);
    const archived = catalog.current.find((s) => s.id === sessionId)?.archivedAt !== undefined;
    if (archived && !fromArchive) return;
    viewingArchive.current = archived;
    if (!archived) visits.save(sessionId);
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

  const openRecovered = useEffectEvent((key: DraftKey, sessionId: SessionId) => {
    if (currentPlaceKey !== key || activeSessionRef.current !== null || sendingRef.current) return;
    const latest = drafts.read(key);
    if (latest.text || latest.attachments.length || latest.quotes.length || latest.conflict) return;
    void selectSession(sessionId);
  });
  const canCheckReceipt = activeSessionId === null || draft.revision !== null;
  useEffect(() => {
    const peer = clientRef.current;
    if (!peer || connState.phase !== "connected" || !canCheckReceipt || sendingRef.current) return;
    let cancelled = false;
    const captured = drafts.read(currentPlaceKey);
    void sends
      .recover(peer, currentPlaceKey, captured, (accepted) => {
        if (clientRef.current !== peer) return;
        drafts.sent(currentPlaceKey, captured);
        if (!cancelled && currentPlaceKey.startsWith("new:")) openRecovered(currentPlaceKey, accepted.sessionId);
      })
      .catch((error: unknown) => {
        if (cancelled || clientRef.current !== peer) return;
        setBannerError(
          error instanceof PreviousDraftAccepted || error instanceof SendInterrupted
            ? sendErrorText(error, tRef.current)
            : tRef.current("chat.sendUnconfirmed"),
        );
      });
    return () => {
      cancelled = true;
    };
  }, [currentPlaceKey, connState.phase, canCheckReceipt, drafts, sends]);

  const selectDraftProject = (projectId: string): void => {
    inNewDraftRef.current = true;
    setNewProjectId(projectId);
    visits.save(`new:${projectId}`);
  };

  const enterNewSessionDraft = (): void => {
    setDrawerOpen(false);
    setShowArchive(false);
    navSeqRef.current += 1;
    sendSeqRef.current += 1;
    sendTokenRef.current += 1;
    sendingRef.current = false;
    stoppingRef.current = false;
    const prev = activeSessionRef.current;
    const prevSummary = prev !== null ? catalog.current.find((s) => s.id === prev) : undefined;
    if (prevSummary !== undefined) {
      const matched = allModels.find((m) => m.model.id === prevSummary.modelId)?.model;
      if (matched !== undefined) {
        setNewModelId(matched.id);
        setNewProtocol(prevSummary.protocol);
        setNewReasoning(
          prevSummary.reasoning !== "off" && matched.reasoningLevels.includes(prevSummary.reasoning)
            ? prevSummary.reasoning
            : pickDefaultReasoning(matched.reasoningLevels),
        );
      }
    }
    viewingArchive.current = false;
    selectDraftProject(prevSummary ? (prevSummary.projectId ?? "") : newProjectId);
    const client = clientRef.current;
    if (prev !== null && client?.getSnapshot().phase === "connected") {
      void client.request("session/unsubscribe", { sessionId: prev }).catch(() => {});
    }
    subSeqRef.current += 1;
    swarmSeqRef.current += 1;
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

  const activeSession = sessions.find((s) => s.id === activeSessionId) ?? null;
  const reconcileArchive = useEffectEvent((summary: SessionSummary) => {
    if (summary.id !== activeSessionRef.current || !catalog.current.includes(summary)) return;
    if (summary.archivedAt === undefined) {
      if (viewingArchive.current) {
        viewingArchive.current = false;
        visits.save(summary.id);
        setShowArchive(false);
      }
      return;
    }
    // While reconnecting, the old list may have no other active session.
    // Wait for the merged list instead of turning that gap into a new draft.
    if (viewingArchive.current || catalog.syncing) return;
    const next = catalog.current.find((s) => s.archivedAt === undefined);
    if (next) void selectSession(next.id);
    else enterNewSessionDraft();
  });
  useEffect(() => {
    if (activeSession) reconcileArchive(activeSession);
  }, [activeSession]);

  const handleLogout = (): void => {
    clearStoredToken();
    resetClientState();
    setAuthErrorReason(null);
    setCreds(null);
  };

  const toggleLocale = (): void => setLocale((prev) => (prev === "zh-CN" ? "en-US" : "zh-CN"));
  const imageCacheRef = useRef<Map<string, string>>(new Map());
  const loadImageDataUrl = useCallback(async (resourceId: ResourceId): Promise<string | null> => {
    const client = clientRef.current;
    const sessionId = activeSessionRef.current;
    if (!client || !sessionId) return null;
    const cacheKey = `${sessionId}:${resourceId}`;
    const cached = imageCacheRef.current.get(cacheKey);
    if (cached !== undefined) return cached;
    try {
      const res = await client.request("resource/readImageDataUrl", { resourceId, sessionId });
      if (res.dataUrl.startsWith("data:image/")) {
        if (imageCacheRef.current.size >= 40) {
          const oldest = imageCacheRef.current.keys().next().value;
          if (oldest !== undefined) imageCacheRef.current.delete(oldest);
        }
        imageCacheRef.current.set(cacheKey, res.dataUrl);
        return res.dataUrl;
      }
      return null;
    } catch {
      return null;
    }
  }, []);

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
  const permits = (session: SessionSummary, action: SessionAction) =>
    actions?.[session.executor == null ? "native" : "external"].includes(action) === true;
  const activeCan = (action: SessionAction) =>
    activeSession === null ? activeSessionId === null : permits(activeSession, action);
  const externalReadOnly = activeSession?.executor != null && !activeCan("turn/start");
  const activeIsSubagent = activeSession?.kind === "subagent" || activeSession?.parentSessionId !== undefined;
  const modelChoice: SessionModelChoice | null = activeSession
    ? {
        modelId: activeSession.modelId,
        protocol: activeSession.protocol,
        reasoning: activeSession.reasoning,
      }
    : newModelId
      ? { modelId: newModelId as ModelId, protocol: newProtocol, reasoning: newReasoning }
      : null;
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
  const newProject = projects.find((p) => p.id === newProjectId);
  const query = search.trim().toLowerCase();

  const sessionApprovals = approvals.filter((a) => a.sessionId === activeSessionId);
  const sessionClarifications = clarifications.filter((c) => c.sessionId === activeSessionId);
  const sessionPlans = plans.filter((p) => p.sessionId === activeSessionId);
  const hasSwarmPlugin = connState.plugins.includes("swarm");

  const pendingCountFor = (sid: SessionId): number =>
    approvals.filter((a) => a.sessionId === sid).length +
    clarifications.filter((c) => c.sessionId === sid).length +
    plans.filter((p) => p.sessionId === sid).length;

  const handleRetryTurn = async (turnId: TurnId): Promise<void> => {
    const client = clientRef.current;
    const sessionId = activeSessionRef.current;
    if (!client || !sessionId || !connected || runningTurn !== null || !activeCan("turn/retry")) return;
    setBannerError(null);
    try {
      await client.request("turn/retry", { sessionId, turnId });
    } catch (error) {
      if (clientRef.current === client && activeSessionRef.current === sessionId) {
        setBannerError(sendErrorText(error, tRef.current));
      }
    }
  };

  const handleForkTurn = async (turnId: TurnId): Promise<void> => {
    const client = clientRef.current;
    const sessionId = activeSessionRef.current;
    if (!client || !sessionId || !connected || runningTurn !== null) return;
    setBannerError(null);
    try {
      const { session } = await client.request("session/fork", { sessionId, turnId, cut: "after" });
      if (clientRef.current !== client) return;
      setSessions(catalog.update(session));
      selectSession(session.id, false);
    } catch (error) {
      if (clientRef.current === client && activeSessionRef.current === sessionId) {
        setBannerError(sendErrorText(error, tRef.current));
      }
    }
  };

  const handleCompactSession = async (): Promise<void> => {
    const client = clientRef.current;
    const sessionId = activeSessionRef.current;
    if (!client || !sessionId || !connected || runningTurn !== null) return;
    setBannerError(null);
    try {
      await client.request("session/compact", { sessionId });
    } catch (error) {
      if (clientRef.current === client && activeSessionRef.current === sessionId) {
        setBannerError(sendErrorText(error, tRef.current));
      }
    }
  };

  const actOnQueue = async (item: QueuedMessage, method: "turn/queueRemove" | "turn/queuePromote") => {
    const client = clientRef.current;
    if (!client || item.sessionId !== activeSessionRef.current || queueBusy || !activeCan(method)) return;
    setQueueBusy(item.id);
    try {
      await client.request(method, {
        sessionId: item.sessionId,
        messageId: item.id,
        ...(method === "turn/queuePromote" && runningTurn === null ? { mode: "steer" } : {}),
      });
      const rev = auxiliary.current.queue;
      const result = await client.request("turn/queueList", { sessionId: item.sessionId });
      if (
        clientRef.current === client &&
        item.sessionId === activeSessionRef.current &&
        rev === auxiliary.current.queue
      )
        setQueued(result.messages);
    } catch (e) {
      if (clientRef.current === client && item.sessionId === activeSessionRef.current) {
        setBannerError(sendErrorText(e, tRef.current));
      }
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

    const command: SendCommand =
      targetInitial === null
        ? {
            method: "session/start",
            params: {
              projectId: newProjectId === "" ? null : (newProjectId as ProjectId),
              modelId: newModelId as ModelId,
              protocol: newProtocol,
              reasoning: newReasoning,
              mode: desiredPermMode,
              input,
            },
          }
        : capturedRunningTurn !== null && (mode === "steer" || mode === "queue")
          ? {
              method: "turn/enqueue",
              params: { sessionId: targetInitial, ...input, mode },
            }
          : { method: "turn/start", params: { sessionId: targetInitial, input } };
    const removed = targetInitial === null ? new Set<SessionId>() : null;
    removedDuringStart.current = removed;
    try {
      const accepted = await sends.send(client, sourcePlaceKey, captured, command, () => {
        if (clientRef.current === client) drafts.sent(sourcePlaceKey, captured);
      });
      if (clientRef.current !== client || sendSeqRef.current !== sendSeq || activeSessionRef.current !== targetInitial)
        return;
      if (targetInitial === null) {
        let session = accepted.session;
        if (!session && !catalog.current.some((s) => s.id === accepted.sessionId)) {
          const result = await client.request("session/list", {});
          if (clientRef.current !== client || sendSeqRef.current !== sendSeq || activeSessionRef.current !== null)
            return;
          session = result.sessions.find((s) => s.id === accepted.sessionId);
        }
        if (removed?.has(accepted.sessionId)) return;
        if (!catalog.current.some((s) => s.id === accepted.sessionId)) {
          if (!session) return;
          setSessions(catalog.update(session));
        }
        await selectSession(accepted.sessionId);
      }
      if (clientRef.current === client && activeSessionRef.current === accepted.sessionId) {
        requestFollow((value) => value + 1);
      }
    } catch (error) {
      if (clientRef.current === client && sendTokenRef.current === sendToken) {
        setBannerError(sendErrorText(error, tRef.current));
      }
    } finally {
      if (removedDuringStart.current === removed) removedDuringStart.current = null;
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
    const latest = catalog.current.find((s) => s.id === target.id);
    if (
      client === null ||
      deleteCheck !== "ready" ||
      target !== deleteTarget ||
      deleting ||
      !connected ||
      !latest ||
      !permits(latest, "session/delete")
    )
      return;
    setDeleteError(null);
    setDeleting(true);
    try {
      await client.request("session/delete", { sessionId: target.id });
      if (clientRef.current === client) setDeleteTarget((current) => (current === target ? null : current));
    } catch (error) {
      if (clientRef.current !== client) return;
      const code = businessCode(error);
      setDeleteCheck("failed");
      setDeleteError(
        code === "session.workspace_in_use"
          ? t("sidebar.workspaceOccupied")
          : code === "session.workspace_changed" ||
              code === "session.workspace_confirmation_required" ||
              code === "session.workspace_export_failed"
            ? t("sidebar.workspaceChanged")
            : error instanceof Error
              ? error.message
              : String(error),
      );
    } finally {
      if (clientRef.current === client) setDeleting(false);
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

  const selectModel = async (choice: SessionModelChoice) => {
    if (!activeSession) {
      setNewModelId(choice.modelId);
      setNewProtocol(choice.protocol);
      setNewReasoning(choice.reasoning);
      return;
    }
    const client = clientRef.current;
    if (!client || !activeCan("session/setModel")) throw new Error(t("conn.disconnected"));
    await client.request("session/setModel", { sessionId: activeSession.id, ...choice });
  };

  const selectPermission = async (next: PermissionMode) => {
    if (!activeSession) {
      setDraftPermMode(next);
      return;
    }
    const capturedId = activeSession.id;
    const client = clientRef.current;
    if (!client || !permissions?.allowedModes.includes(next) || next === permissions.mode) return;
    const seq = ++auxiliary.current.mode;
    const current = () =>
      clientRef.current === client && activeSessionRef.current === capturedId && seq === auxiliary.current.mode;
    setPermissions(undefined);
    try {
      const result = await client.request("permission/setMode", { sessionId: capturedId, mode: next });
      if (current()) setPermissions(result);
    } catch (error) {
      if (current()) readPermissions(client, capturedId);
      throw error;
    }
  };

  const updateMeta = async (sessionId: SessionId, patch: { pinned?: boolean; archived?: boolean }) => {
    const client = clientRef.current;
    if (!client) return;
    try {
      const before = catalog.current.find((s) => s.id === sessionId);
      const { session } = await client.request("session/updateMeta", { sessionId, ...patch });
      if (client === clientRef.current && before && catalog.current.includes(before)) {
        setSessions(catalog.update(session));
      }
    } catch (error) {
      if (client === clientRef.current) setBannerError(error instanceof Error ? error.message : String(error));
    }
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
          className="grid size-10 place-items-center rounded-lg text-muted hover:text-fg lg:hidden"
        >
          <X className="size-4" />
        </button>
      </div>

      <div className="flex flex-col gap-2 p-2.5">
        <div className="flex gap-2">
          <button
            type="button"
            disabled={!connected}
            onClick={enterNewSessionDraft}
            className="inline-flex min-h-11 flex-1 items-center justify-center gap-1.5 rounded-lg bg-accent px-3 py-2 text-sm font-medium text-accent-fg hover:opacity-90 disabled:opacity-40"
          >
            <Plus className="size-3.5" aria-hidden="true" />
            <span>{t("sidebar.newSession")}</span>
          </button>
          <button
            type="button"
            aria-pressed={showArchive}
            aria-label={t("sidebar.archived")}
            onClick={() => setShowArchive((v) => !v)}
            className="grid size-11 place-items-center rounded-lg border border-border hover:bg-surface-2 aria-pressed:bg-surface-2"
          >
            <Archive className="size-4" aria-hidden="true" />
          </button>
        </div>
        {showArchive && <h2 className="text-sm font-medium">{t("sidebar.archived")}</h2>}
        <div className="relative">
          <Search className="pointer-events-none absolute top-1/2 left-2.5 size-3.5 -translate-y-1/2 text-muted" />
          <input
            type="text"
            aria-label={t("sidebar.searchPlaceholder")}
            value={search}
            onChange={(e) => setSearch(e.target.value)}
            placeholder={t("sidebar.searchPlaceholder")}
            className="min-h-10 w-full rounded-lg border border-border bg-bg py-1.5 pr-2.5 pl-8 text-sm text-fg outline-none focus:border-accent"
          />
        </div>
      </div>

      <SessionNavigation
        key={showArchive ? "archive" : "recent"}
        sessions={sessions}
        activeSessionId={activeSessionId}
        query={query}
        showArchive={showArchive}
        t={t}
        pendingCountFor={pendingCountFor}
        selectSession={(id) => selectSession(id, showArchive)}
        permits={permits}
        connected={connected}
        updateMeta={updateMeta}
        onDelete={(session, trigger) => {
          deleteTrigger.current = trigger;
          setDeleteError(null);
          setDeleteCheck("checking");
          setDeleteTarget(session);
        }}
      />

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
              className="inline-flex min-h-10 items-center gap-1 rounded-full bg-surface-2/75 px-2.5 py-1 text-xs text-fg transition hover:bg-surface-2"
            >
              <Languages className="size-3 text-muted" aria-hidden="true" />
              <span>{locale === "zh-CN" ? "EN" : "中文"}</span>
            </button>
            <button
              type="button"
              onClick={toggleTheme}
              aria-label={theme === "dark" ? t("sidebar.themeLight") : t("sidebar.themeDark")}
              className="grid size-10 place-items-center rounded-full bg-surface-2/75 text-fg transition hover:bg-surface-2"
            >
              {theme === "dark" ? <Sun className="size-3.5" /> : <Moon className="size-3.5" />}
            </button>
          </div>
          <button
            type="button"
            onClick={handleLogout}
            aria-label={t("conn.logout")}
            className="inline-flex min-h-10 items-center gap-1 rounded-full bg-surface-2/75 px-2.5 py-1.5 text-xs text-muted transition hover:bg-danger-bg hover:text-danger"
          >
            <LogOut className="size-3" aria-hidden="true" />
          </button>
        </div>
      </div>
    </div>
  );

  return (
    <ArtifactSandboxContext.Provider value={artifactSandboxUrl}>
      <div className="sw-screen flex h-dvh w-full overflow-hidden bg-bg text-fg">
        <aside className="hidden w-64 shrink-0 border-r border-border lg:block">{sidebarContent}</aside>

        <main className="flex min-w-0 flex-1 flex-col overflow-y-auto">
          <header className="sw-safe-top flex shrink-0 flex-col gap-1.5 border-b border-border bg-surface px-3 pb-2 sm:flex-row sm:items-center sm:gap-3 sm:px-4">
            <div className="flex min-w-0 flex-1 items-center gap-2">
              <Sheet open={drawerOpen} onOpenChange={setDrawerOpen}>
                <SheetTrigger
                  aria-label={t("sidebar.menu")}
                  className="grid size-10 shrink-0 place-items-center rounded-xl text-fg hover:bg-surface-2 lg:hidden"
                >
                  <Menu className="size-5" aria-hidden="true" />
                </SheetTrigger>
                <SheetContent
                  side="left"
                  modal
                  initialFocus={drawerTitle}
                  className="top-0 w-80 max-w-[90vw] gap-0 border-r border-border bg-surface pl-[env(safe-area-inset-left)] text-fg"
                >
                  <SheetTitle ref={drawerTitle} tabIndex={-1} className="sr-only">
                    {t("sidebar.menu")}
                  </SheetTitle>
                  {sidebarContent}
                </SheetContent>
              </Sheet>
              <span className="min-w-0 flex-1 truncate text-sm font-medium text-fg">
                {activeSession
                  ? activeSession.title.trim() || t("sidebar.untitled")
                  : newProject
                    ? t("newSession.projectTitle", { project: newProject.name })
                    : t("sidebar.newSession")}
              </span>
              {activeSession && hasSwarmPlugin && (
                <div className="inline-flex shrink-0 rounded-full bg-surface-2 p-0.5">
                  {(["chat", "swarm"] as const).map((tab) => {
                    const Icon = tab === "chat" ? MessageSquare : Users;
                    return (
                      <button
                        type="button"
                        key={tab}
                        aria-pressed={activeTab === tab}
                        onClick={() => setActiveTab(tab)}
                        className="inline-flex min-h-9 items-center gap-1 rounded-full px-2.5 text-xs text-muted transition-colors aria-pressed:bg-surface aria-pressed:text-fg aria-pressed:shadow-xs"
                      >
                        <Icon className="size-3.5" aria-hidden="true" />
                        {t(tab === "chat" ? "chat.tabChat" : "chat.tabSwarm")}
                      </button>
                    );
                  })}
                </div>
              )}
            </div>
            {externalReadOnly ? (
              <span className="truncate text-xs text-muted">{t("chat.externalLabel")}</span>
            ) : (
              <SessionSettings
                key={activeSessionId ?? "draft"}
                t={t}
                models={allModels}
                selection={modelChoice}
                permission={effectiveMode}
                capabilities={activeSession ? permissions : defaults}
                disabled={!connected || sending}
                {...(!activeSession ? { project: { id: newProjectId, projects, onChange: selectDraftProject } } : {})}
                onModel={selectModel}
                onPermission={selectPermission}
                retryPermission={() => {
                  if (clientRef.current) readPermissions(clientRef.current, activeSessionId);
                }}
              />
            )}
          </header>

          {connected && !externalReadOnly && (activeSessionId === null ? defaults : permissions) === null ? (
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
              <span className="max-h-24 min-w-0 flex-1 overflow-y-auto [overflow-wrap:anywhere]">{bannerError}</span>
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
                  if (clientRef.current === client && activeSessionRef.current === capturedId) {
                    setBannerError(error instanceof Error ? error.message : String(error));
                  }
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
                  if (clientRef.current === client && activeSessionRef.current === capturedId) {
                    setBannerError(error instanceof Error ? error.message : String(error));
                  }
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
                  canRetryTurn={connected && runningTurn === null && activeCan("turn/retry")}
                  onRetryTurn={(tid) => void handleRetryTurn(tid)}
                  canForkTurn={connected && runningTurn === null && !externalReadOnly && activeCan("session/fork")}
                  onForkTurn={(tid) => void handleForkTurn(tid)}
                  canCompact={connected && runningTurn === null && !externalReadOnly && activeCan("session/compact")}
                  onCompact={() => void handleCompactSession()}
                  onLoadImage={loadImageDataUrl}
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
                <div className="sw-composer sw-safe-bottom max-h-[45dvh] shrink-0 overflow-y-auto bg-bg px-3 pt-1 sm:px-4">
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
                        className="mr-auto grid size-10 place-items-center rounded-full text-muted hover:bg-surface-2 hover:text-fg disabled:opacity-40"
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
                            className="min-h-10 rounded-full bg-surface-2 px-3 py-1.5 text-xs text-fg transition hover:opacity-90 disabled:opacity-40"
                          >
                            {t("chat.queue")}
                          </button>
                          <button
                            type="button"
                            disabled={sending || draftBlocked || !hasInput || !connected}
                            onClick={() => void handleSend("steer")}
                            className="min-h-10 rounded-full bg-surface-2 px-3 py-1.5 text-xs text-fg transition hover:opacity-90 disabled:opacity-40"
                          >
                            {t("chat.steer")}
                          </button>
                          <button
                            type="button"
                            disabled={!connected || stopping || !activeCan("turn/interrupt")}
                            onClick={() => void handleStop()}
                            className="inline-flex min-h-10 items-center gap-1 rounded-full bg-danger-bg px-3.5 py-1.5 text-xs text-danger transition hover:opacity-90 disabled:opacity-40"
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
                          className="inline-flex min-h-10 items-center gap-1.5 rounded-full bg-accent px-4 py-1.5 text-sm text-accent-fg shadow-xs transition hover:opacity-90 disabled:opacity-40"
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

        <Dialog
          open={deleteTarget !== null}
          onOpenChange={(open) => {
            if (!open && !deleting) setDeleteTarget(null);
          }}
        >
          <DialogContent
            initialFocus={deleteCancel}
            finalFocus={deleteTrigger}
            className="top-1/2 w-[calc(100%-1.5rem)] max-w-sm gap-3 rounded-2xl border border-border bg-surface p-5 text-fg"
          >
            <DialogTitle>{t("sidebar.deleteSession")}</DialogTitle>
            <DialogDescription className="break-words text-sm text-muted">
              {!connected
                ? t("conn.disconnected")
                : deleteCheck === "checking"
                  ? t("sidebar.checkingFiles")
                  : deleteCheck === "failed"
                    ? t("sidebar.checkAgain")
                    : deleteCheck === "ready"
                      ? t("sidebar.deleteConfirm", { title: deleteTarget?.title.trim() || t("sidebar.untitled") })
                      : t("sidebar.hasFiles", {
                          title: deleteTarget?.title.trim() || t("sidebar.untitled"),
                          files: deleteCheck.files.toLocaleString(locale),
                          directories: deleteCheck.directories.toLocaleString(locale),
                          bytes: deleteCheck.bytes.toLocaleString(locale),
                        })}
            </DialogDescription>
            {deleteError && (
              <p role="alert" className="break-words text-sm text-danger">
                {deleteError}
              </p>
            )}
            <div className="flex justify-end gap-2 text-sm">
              <button
                ref={deleteCancel}
                type="button"
                disabled={deleting}
                onClick={() => setDeleteTarget(null)}
                className="min-h-11 rounded-xl border border-border px-4 text-fg hover:bg-surface-2 disabled:opacity-50"
              >
                {t("sidebar.cancel")}
              </button>
              {connected && deleteCheck === "failed" && (
                <button
                  type="button"
                  className="min-h-11 rounded-xl border border-border px-4 text-fg hover:bg-surface-2"
                  onClick={() => {
                    setDeleteError(null);
                    // A fresh target reruns preflight and invalidates the previous request.
                    setDeleteTarget((current) => current && { ...current });
                  }}
                >
                  {t("chat.retry")}
                </button>
              )}
              {connected && deleteCheck === "ready" && (
                <button
                  type="button"
                  disabled={deleting}
                  onClick={() => {
                    if (deleteTarget) void handleDeleteSession(deleteTarget);
                  }}
                  className="min-h-11 rounded-xl bg-danger-solid px-4 text-white hover:opacity-90 disabled:opacity-50"
                >
                  {t("sidebar.confirmDelete")}
                </button>
              )}
            </div>
          </DialogContent>
        </Dialog>
      </div>
    </ArtifactSandboxContext.Provider>
  );
}
