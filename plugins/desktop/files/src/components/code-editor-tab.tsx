// CodeMirror 6 light editor panel tab (`files.editor`): explicit extensions, zero-remount CSS-var theming,
// Incremental document revisions, dirty-close modal guard, code selection quoting, external IDE jump, and lint squiggles.

import { defaultKeymap, history, historyKeymap, indentWithTab } from "@codemirror/commands";
import { bracketMatching, foldGutter, foldKeymap, indentOnInput, syntaxHighlighting } from "@codemirror/language";
import { type Diagnostic, lintGutter, setDiagnostics } from "@codemirror/lint";
import { highlightSelectionMatches, searchKeymap } from "@codemirror/search";
import { Compartment, EditorState, type Extension } from "@codemirror/state";
import {
  drawSelection,
  EditorView,
  highlightActiveLine,
  highlightActiveLineGutter,
  highlightSpecialChars,
  keymap,
  lineNumbers,
} from "@codemirror/view";
import { classHighlighter } from "@lezer/highlight";
import type { ProjectId, SessionId } from "@sokami/contracts";
import type { ConnectionState } from "@sokami/desktop-connection";
import type { Translate } from "@sokami/desktop-i18n";
import type { PanelTabComponentProps } from "@sokami/desktop-panel";
import type { WorkspaceReadFileResult, WorkspaceWriteFileResult } from "@sokami/host-workspace/protocol";
import type { Source } from "@sokami/store";
import { Alert, AlertDescription } from "@sokami/ui-desktop/components/alert";
import {
  AlertDialog,
  AlertDialogCancel,
  AlertDialogContent,
  AlertDialogDescription,
  AlertDialogFooter,
  AlertDialogHeader,
  AlertDialogTitle,
} from "@sokami/ui-desktop/components/alert-dialog";
import { Badge } from "@sokami/ui-desktop/components/badge";
import { Button } from "@sokami/ui-desktop/components/button";
import {
  Empty,
  EmptyContent,
  EmptyDescription,
  EmptyHeader,
  EmptyMedia,
  EmptyTitle,
} from "@sokami/ui-desktop/components/empty";
import { Skeleton } from "@sokami/ui-desktop/components/skeleton";
import { Spinner } from "@sokami/ui-desktop/components/spinner";
import { Textarea } from "@sokami/ui-desktop/components/textarea";
import { Tooltip, TooltipContent, TooltipTrigger } from "@sokami/ui-desktop/components/tooltip";
import { ConfirmDialog } from "@sokami/ui-desktop/composed/confirm-dialog";
import { IconActionButton } from "@sokami/ui-desktop/composed/icon-action-button";
import { useLasting } from "@sokami/ui-desktop/hooks/use-lasting";
import { prefersReducedMotion } from "@sokami/ui-desktop/lib/motion";
import { AlertTriangle, ExternalLink, FileCode2, MessageSquareQuote, RefreshCw, Save } from "lucide-react";
import { memo, useCallback, useEffect, useId, useMemo, useRef, useState, useSyncExternalStore } from "react";
import {
  fenceLanguageForPath,
  getCachedLanguageExtension,
  loadLanguageExtension,
  sokamiCodeMirrorTheme,
} from "../cm-languages.ts";
import { diagnosticMatchesPath, type FilesStore, fileChangeKey } from "../store.ts";
import { editorWorktree, type FileDiagnosticItem, workspaceScopeKey } from "../types.ts";

import type { DocumentWrite, SaveConflict, WorkingCopies, WorkingCopy } from "../working-copies.ts";

const noSubscribe = () => () => {};
const emptySnapshot = () => 0;

/** Stateless CodeMirror 6 extensions shared across all editor tabs so opening a tab skips rebuilding them. */
const STATIC_EDITOR_EXTENSIONS: readonly Extension[] = [
  lineNumbers(),
  highlightActiveLineGutter(),
  highlightSpecialChars(),
  history(),
  foldGutter(),
  indentOnInput(),
  bracketMatching(),
  highlightActiveLine(),
  highlightSelectionMatches(),
  lintGutter(),
  syntaxHighlighting(classHighlighter),
  sokamiCodeMirrorTheme,
  keymap.of([...defaultKeymap, ...historyKeymap, ...searchKeymap, ...foldKeymap, indentWithTab]),
];

export interface CodeEditorTabDeps {
  readonly store: FilesStore;
  readonly connectionSource: Source<ConnectionState>;
  readonly t: Translate;
  readFile(projectId: ProjectId | null, relPath: string, sessionId?: SessionId): Promise<WorkspaceReadFileResult>;
  readonly copies: WorkingCopies;
  writeFile(request: DocumentWrite): Promise<WorkspaceWriteFileResult>;
  saveAs(copy: WorkingCopy): Promise<void>;
  notifyReadError(reason: string): void;
  watchDir(
    projectId: ProjectId | null,
    relDir: string,
    sessionId: SessionId | undefined,
    report: (missed: number) => void,
  ): () => void;
  quoteSelection(input: {
    absPath: string;
    relPath: string;
    startLine: number;
    endLine: number;
    code: string;
    lang: string;
  }): void;
  openInIde(absPath: string, line: number, col: number): void;
  resolveDirtyClose(tabKey: string, allowClose: boolean): void;
  notifySaved(relPath: string): void;
  notifySaveError(error: unknown, saveAs?: boolean): void;
}

type LoadedFile =
  | { readonly status: "loading" }
  | { readonly status: "error"; readonly message: string }
  | { readonly status: "binary"; readonly path: string; readonly sizeBytes: number }
  | { readonly status: "too_large"; readonly path: string; readonly sizeBytes: number; readonly maxBytes: number }
  | {
      readonly status: "text";
      readonly path: string;
      readonly copy: WorkingCopy;
    };

function readParam(value: unknown): string {
  return typeof value === "string" ? value : "";
}

function parentDirOf(relPath: string): string {
  const clean = relPath.replaceAll("\\", "/").replace(/^\/+|\/+$/g, "");
  const slash = clean.lastIndexOf("/");
  return slash <= 0 ? "" : clean.slice(0, slash);
}

function mapDiagnosticsToCodeMirror(doc: EditorState["doc"], items: readonly FileDiagnosticItem[]): Diagnostic[] {
  const out: Diagnostic[] = [];
  for (const item of items) {
    if (doc.lines === 0) break;
    const startLineNum = Math.min(Math.max(1, item.line), doc.lines);
    const lineObj = doc.line(startLineNum);
    const fromOffset = Math.min(Math.max(0, (item.col ?? 1) - 1), lineObj.length);
    const from = lineObj.from + fromOffset;
    let to = lineObj.to;
    if (item.endLine !== undefined && item.endLine >= startLineNum) {
      const endLineObj = doc.line(Math.min(item.endLine, doc.lines));
      const endOffset =
        item.endCol !== undefined ? Math.min(Math.max(0, item.endCol - 1), endLineObj.length) : endLineObj.length;
      to = Math.max(from, endLineObj.from + endOffset);
    }
    if (to <= from && from < lineObj.to) to = from + 1;
    out.push({
      from,
      to: Math.max(from, to),
      severity: item.severity === "error" ? "error" : item.severity === "warning" ? "warning" : "info",
      message: item.code ? `[${item.code}] ${item.message}` : item.message,
      ...(item.source !== undefined ? { source: item.source } : {}),
    });
  }
  return out;
}

function CodeEditorTabView({
  tab,
  scope,
  active,
  updateTab,
  deps,
}: PanelTabComponentProps & { readonly deps: CodeEditorTabDeps }) {
  const { store, connectionSource, t } = deps;
  const state = useSyncExternalStore(active ? store.subscribe : noSubscribe, store.getSnapshot);
  const connection = useSyncExternalStore(
    active ? connectionSource.subscribe : noSubscribe,
    connectionSource.getSnapshot,
  );
  const connected = connection.state === "connected";

  const rawProjectId = readParam(tab.params.projectId);
  const projectId: ProjectId | null = rawProjectId !== "" ? (rawProjectId as ProjectId) : null;
  const rawSessionId = readParam(tab.params.sessionId);
  const worktreeId = editorWorktree(projectId, scope.scopeId);
  // Persisted tabs can originate in another session borrowing the same tree.
  const sessionId = worktreeId
    ? (scope.sessionId ?? undefined)
    : rawSessionId !== ""
      ? (rawSessionId as SessionId)
      : undefined;
  const relPath = readParam(tab.params.relPath);
  const tabKey = tab.key;
  const wsKey = workspaceScopeKey(projectId, sessionId);
  const externalRev = state.fileRevision[fileChangeKey(wsKey, relPath)] ?? 0;
  const jumpRequest = state.jumpByTabKey[tabKey];
  const pendingCloseForMe = state.pendingClose?.tabKey === tabKey ? state.pendingClose : null;
  const hasTarget =
    (worktreeId ? sessionId !== undefined : projectId !== null || sessionId !== undefined) && relPath !== "";
  const activeWorkspacePath =
    scope.projectId === projectId && (sessionId === undefined || scope.sessionId === sessionId)
      ? scope.workspacePath
      : null;

  const [loaded, setLoaded] = useState<LoadedFile>(() => {
    const copy = deps.copies.get(tabKey);
    return copy ? { status: "text", path: copy.path, copy } : { status: "loading" };
  });
  const copy = loaded.status === "text" ? loaded.copy : null;
  const copyGeneration = useSyncExternalStore(
    active && copy ? copy.subscribe : noSubscribe,
    copy?.snapshot ?? emptySnapshot,
  );
  const dirty = copy?.dirty ?? false;
  const saving = Boolean(copy?.saving);
  const savingSlow = useLasting(saving);
  const saveConflict = copy?.conflict ?? null;
  const [diskNotice, setDiskNotice] = useState<
    "changed" | "missing" | "binary" | "too_large" | "unreadable" | "moved" | null
  >(null);
  const [checkNonce, setCheckNonce] = useState(0);
  const [reloadConfirmOpen, setReloadConfirmOpen] = useState(false);
  const dirtyCloseCancelRef = useRef<HTMLButtonElement>(null);
  const [cursor, setCursor] = useState({ line: 1, col: 1, hasSelection: false });
  const [watchMissed, setWatchMissed] = useState(0);
  const [retryWatch, setRetryWatch] = useState(0);
  const [reloadNonce, setReloadNonce] = useState(0);
  const hostRef = useRef<HTMLDivElement>(null);
  const viewRef = useRef<EditorView | null>(null);
  const cachedState = useRef<{
    copy: WorkingCopy;
    state: EditorState;
    scrollTop: number;
    scrollLeft: number;
    langPath: string;
    langLoaded: boolean;
  } | null>(null);
  const langCompartmentRef = useRef(new Compartment());
  const hadDiagnosticsRef = useRef(false);
  const saveFnRef = useRef<() => Promise<boolean>>(async () => false);
  const lastReload = useRef(reloadNonce);
  const fieldId = useId();
  const current = useRef(copy);
  current.current = copy;
  const updateTabRef = useRef(updateTab);
  updateTabRef.current = updateTab;
  const reportedDirtyRef = useRef<boolean | null>(tab.dirty ?? null);

  useEffect(() => {
    if (!copy) return;
    if (reportedDirtyRef.current === dirty) return;
    reportedDirtyRef.current = dirty;
    updateTabRef.current({ dirty });
  }, [copy, dirty]);

  useEffect(
    () => () => {
      if (store.getSnapshot().pendingCloseQueue.some((item) => item.tabKey === tabKey)) {
        deps.resolveDirtyClose(tabKey, false);
      }
    },
    [store, deps, tabKey],
  );

  // Recovery can attach a saved working copy to a tab that was already restored by the panel.
  const hasDraft = tabKey in state.dirtyKeys;
  useEffect(() => {
    const restored = hasDraft ? deps.copies.get(tabKey) : undefined;
    if (restored && restored !== copy) setLoaded({ status: "text", path: restored.path, copy: restored });
  }, [hasDraft, copy, deps, tabKey]);

  // Read after a pending write. A notification can be our own write or a later external change.
  // biome-ignore lint/correctness/useExhaustiveDependencies: external revision and workspace changes invalidate the read.
  useEffect(() => {
    if (!active || connection.state !== "connected" || !hasTarget) return;
    let cancelled = false;
    const discard = lastReload.current !== reloadNonce;
    lastReload.current = reloadNonce;
    const before = current.current;
    const revision = before?.revision;
    const reload = async () => {
      if (before?.saving) await before.saving.catch(() => false);
      if (cancelled) return;
      const res = await deps.readFile(projectId, relPath, sessionId);
      if (cancelled) return;
      const existing = deps.copies.get(tabKey) ?? current.current;
      if (existing) {
        if (existing.saving || existing.path !== res.path || res.kind !== "text") {
          setDiskNotice(existing.path !== res.path ? "moved" : res.kind !== "text" ? res.kind : "changed");
          return;
        }
        const unchanged = existing.version.kind === "file" && existing.version.hash === res.hash;
        if (!discard && (unchanged || existing.dirty || existing.conflict)) {
          setDiskNotice(unchanged ? null : "changed");
          return;
        }
        if (existing !== before || existing.revision !== revision) {
          setDiskNotice(unchanged ? null : "changed");
          return;
        }
        if (discard) existing.discard();
      }
      setDiskNotice(null);
      if (res.kind === "missing") {
        setLoaded({ status: "error", message: t("files.editor.disk.missing") });
        return;
      }
      if (res.kind !== "text") {
        setLoaded(res.kind === "binary" ? { ...res, status: "binary" } : { ...res, status: "too_large" });
        return;
      }
      const next = deps.copies.open(
        tabKey,
        { projectId, relPath, ...(sessionId !== undefined ? { sessionId } : {}), ...(worktreeId && { worktreeId }) },
        res,
      );
      setLoaded({ status: "text", path: next.path, copy: next });
    };
    void reload().catch((error) => {
      if (cancelled) return;
      const message = error instanceof Error ? error.message : String(error);
      if (current.current) {
        setDiskNotice("unreadable");
        if (discard) deps.notifyReadError(message);
      } else setLoaded({ status: "error", message });
    });
    return () => {
      cancelled = true;
    };
  }, [
    active,
    connection,
    hasTarget,
    projectId,
    sessionId,
    relPath,
    tabKey,
    worktreeId,
    activeWorkspacePath,
    reloadNonce,
    checkNonce,
    t,
    externalRev,
    deps,
  ]);

  // biome-ignore lint/correctness/useExhaustiveDependencies: re-watch when the workspace root changes.
  useEffect(() => {
    if (!active || connection.state !== "connected" || !hasTarget) return;
    const dir = parentDirOf(relPath);
    return deps.watchDir(projectId, dir, sessionId, setWatchMissed);
  }, [active, connection, hasTarget, projectId, sessionId, relPath, activeWorkspacePath, deps, retryWatch]);

  const incompatible = diskNotice === "binary" || diskNotice === "too_large" || diskNotice === "moved";
  const handleSave = useCallback(
    async (confirmed?: SaveConflict): Promise<boolean> => {
      if (!copy || !connected || !hasTarget || copy.saving || incompatible) return false;
      if (!confirmed && diskNotice === "missing") {
        copy.prepareRecreation();
        return false;
      }
      if (!copy.dirty && !confirmed) return false;
      try {
        const clean = await copy.save(deps.writeFile, confirmed);
        if (clean) {
          setDiskNotice(null);
          deps.notifySaved(relPath);
        }
        return clean;
      } catch (error) {
        deps.notifySaveError(error);
        return false;
      }
    },
    [copy, connected, hasTarget, deps, relPath, diskNotice, incompatible],
  );
  saveFnRef.current = handleSave;

  const saveAs = () => {
    if (copy) void deps.saveAs(copy).catch((error) => deps.notifySaveError(error, true));
  };
  const isTextReady = copy !== null && active;
  useEffect(() => {
    if (!copy || !isTextReady || hostRef.current === null) return;
    const langCompartment = langCompartmentRef.current;

    const cached = cachedState.current;
    cachedState.current = null;
    const restore = cached?.copy === copy && cached.state.doc === copy.doc ? cached : null;
    const cachedLang = getCachedLanguageExtension(relPath);
    let langLoaded = restore ? restore.langPath === relPath && restore.langLoaded : cachedLang !== undefined;
    const editorState =
      restore?.state ??
      EditorState.create({
        doc: copy.doc,
        extensions: [
          ...STATIC_EDITOR_EXTENSIONS,
          drawSelection({ cursorBlinkRate: prefersReducedMotion() ? 0 : 1200 }),
          langCompartment.of(cachedLang ?? []),
          keymap.of([
            {
              key: "Mod-s",
              run: () => {
                void saveFnRef.current();
                return true;
              },
            },
          ]),
          EditorView.updateListener.of((update) => {
            if (update.docChanged) copy.edit(update.state.doc);
            if (update.selectionSet || update.docChanged) {
              const sel = update.state.selection.main;
              const lineObj = update.state.doc.lineAt(sel.head);
              setCursor({
                line: lineObj.number,
                col: sel.head - lineObj.from + 1,
                hasSelection: !sel.empty,
              });
            }
          }),
        ],
      });

    const view = new EditorView({
      state: editorState,
      parent: hostRef.current,
    });
    viewRef.current = view;
    hadDiagnosticsRef.current = false;
    if (restore) {
      view.scrollDOM.scrollTop = restore.scrollTop;
      view.scrollDOM.scrollLeft = restore.scrollLeft;
    }

    let cancelled = false;
    if (!langLoaded) {
      if (cachedLang !== undefined) {
        langLoaded = true;
        view.dispatch({ effects: langCompartment.reconfigure(cachedLang) });
      } else {
        void loadLanguageExtension(relPath).then((ext) => {
          if (cancelled || viewRef.current !== view) return;
          langLoaded = true;
          view.dispatch({ effects: langCompartment.reconfigure(ext) });
        });
      }
    }

    return () => {
      cancelled = true;
      cachedState.current = {
        copy,
        state: view.state,
        scrollTop: view.scrollDOM.scrollTop,
        scrollLeft: view.scrollDOM.scrollLeft,
        langPath: relPath,
        langLoaded,
      };
      view.destroy();
      viewRef.current = null;
    };
  }, [isTextReady, relPath, copy]);

  // A discard confirmed from another window must also update the still-mounted editor.
  // biome-ignore lint/correctness/useExhaustiveDependencies: only external working-copy changes trigger this synchronization.
  useEffect(() => {
    const view = viewRef.current;
    if (!view || !copy || view.state.doc.eq(copy.doc)) return;
    view.dispatch({ changes: { from: 0, to: view.state.doc.length, insert: copy.doc } });
  }, [copy, copyGeneration]);

  // Apply cursor jump requests (e.g. from Diagnostics Problems tab or file open with line/col).
  useEffect(() => {
    if (!isTextReady) return;
    const view = viewRef.current;
    if (view === null || jumpRequest === undefined) return;
    const doc = view.state.doc;
    if (doc.lines === 0) return;
    const lineObj = doc.line(Math.min(Math.max(1, jumpRequest.line), doc.lines));
    const offset = Math.min(Math.max(0, jumpRequest.col - 1), lineObj.length);
    const pos = lineObj.from + offset;
    view.dispatch({
      selection: { anchor: pos },
      effects: EditorView.scrollIntoView(pos, { y: "center" }),
    });
    view.focus();
    store.actions.clearJump(tabKey);
  }, [jumpRequest, isTextReady, store, tabKey]);

  const documentPath = copy?.path;
  const fileDiagnostics = useMemo(() => {
    const items = projectId === null ? undefined : state.diagnosticsByProject[projectId];
    return items?.filter((item) => diagnosticMatchesPath(item, relPath, documentPath, sessionId !== undefined)) ?? [];
  }, [state.diagnosticsByProject, projectId, sessionId, relPath, documentPath]);

  useEffect(() => {
    if (!isTextReady) return;
    const view = viewRef.current;
    if (view === null) return;
    if (fileDiagnostics.length === 0 && !hadDiagnosticsRef.current) return;
    const mapped = mapDiagnosticsToCodeMirror(view.state.doc, fileDiagnostics);
    hadDiagnosticsRef.current = mapped.length > 0;
    view.dispatch(setDiagnostics(view.state, mapped));
  }, [fileDiagnostics, isTextReady]);

  const handleQuoteSelection = (): void => {
    const view = viewRef.current;
    if (view === null || loaded.status !== "text") return;
    const sel = view.state.selection.main;
    const startLineObj = view.state.doc.lineAt(sel.from);
    const endPos =
      !sel.empty && sel.to > sel.from && view.state.doc.lineAt(sel.to).from === sel.to ? sel.to - 1 : sel.to;
    const endLineObj = view.state.doc.lineAt(endPos);
    const code = sel.empty ? startLineObj.text : view.state.sliceDoc(startLineObj.from, endLineObj.to);

    deps.quoteSelection({
      absPath: loaded.path,
      relPath,
      startLine: startLineObj.number,
      endLine: endLineObj.number,
      code,
      lang: fenceLanguageForPath(relPath),
    });
  };

  // The panel retains a keyed component for focus and editor history. Hidden tabs need no controls or dialogs.
  if (!active) return null;

  const absPath =
    loaded.status === "text" || loaded.status === "binary" || loaded.status === "too_large" ? loaded.path : null;

  return (
    <div data-slot="code-editor-tab" data-rel-path={relPath} className="flex size-full min-h-0 flex-col bg-background">
      {/* Header bar */}
      <div className="flex flex-wrap items-center gap-1.5 border-b border-border px-2.5 py-1.5 text-xs">
        <Tooltip>
          <TooltipTrigger render={<span className="min-w-0 flex-1 truncate font-mono text-xs font-medium" />}>
            {relPath}
          </TooltipTrigger>
          <TooltipContent className="font-mono">{relPath}</TooltipContent>
        </Tooltip>

        {loaded.status === "text" ? (
          <>
            <Badge variant="outline" className="font-mono text-muted-foreground">
              {loaded.copy.format.lineEnding === "crlf" ? "CRLF" : "LF"}
              {loaded.copy.format.bom ? " · BOM" : ""}
            </Badge>
            {dirty ? <Badge variant="secondary">{t("files.editor.unsaved")}</Badge> : null}
          </>
        ) : null}

        <div className="flex shrink-0 items-center gap-1">
          {loaded.status === "text" ? (
            <>
              <Tooltip>
                <TooltipTrigger
                  render={<Button type="button" variant="ghost" size="xs" onClick={handleQuoteSelection} />}
                >
                  <MessageSquareQuote className="size-3.5" />
                  <span>{t("files.editor.quoteSelection")}</span>
                </TooltipTrigger>
                <TooltipContent>{t("files.editor.quoteSelection")}</TooltipContent>
              </Tooltip>

              {dirty || diskNotice ? (
                <Button type="button" variant="ghost" size="xs" onClick={saveAs}>
                  {t("files.editor.saveAs")}
                </Button>
              ) : null}
              <Button
                type="button"
                variant={dirty ? "default" : "outline"}
                size="xs"
                disabled={!connected || saving || incompatible || (!dirty && diskNotice !== "missing")}
                onClick={() => void handleSave()}
              >
                {savingSlow ? <Spinner className="size-3" /> : <Save className="size-3" />}
                <span>
                  {saving
                    ? t("files.editor.saving")
                    : t(diskNotice === "missing" ? "files.conflict.recreate" : "files.editor.save")}
                </span>
              </Button>
            </>
          ) : null}

          {absPath !== null ? (
            <IconActionButton
              tooltip={t("files.editor.openInIde")}
              size="icon-xs"
              className="size-6 text-muted-foreground hover:text-foreground"
              onClick={() => deps.openInIde(absPath, cursor.line, cursor.col)}
            >
              <ExternalLink className="size-3.5" />
            </IconActionButton>
          ) : null}
        </div>
      </div>

      {/* External disk update notice while local buffer is dirty */}
      {connected && watchMissed > 0 && (
        <div role="status" className="flex items-center gap-1 px-2 text-xs text-warning">
          {t("files.editor.watchFailed")}
          <Button
            variant="ghost"
            size="xs"
            onClick={() => {
              setRetryWatch((n) => n + 1);
              setCheckNonce((n) => n + 1);
            }}
          >
            {t("files.tree.retry")}
          </Button>
        </div>
      )}
      {diskNotice ? (
        <Alert variant="warning" className="rounded-none border-x-0 border-t-0 py-1.5">
          <AlertTriangle aria-hidden="true" />
          <AlertDescription className="flex flex-wrap items-center justify-between gap-2 text-xs">
            <span className="min-w-0 break-words text-foreground">
              {t(`files.editor.disk.${diskNotice}`)}
              {copy?.mtimeMs !== undefined ? (
                <span className="ml-1 text-muted-foreground">
                  {t("files.editor.disk.baseTime", {
                    time: new Date(copy.mtimeMs).toLocaleString(document.documentElement.lang || undefined),
                  })}
                </span>
              ) : null}
            </span>
            <div className="flex shrink-0 items-center gap-1">
              <Button
                type="button"
                variant="outline"
                size="xs"
                onClick={() => {
                  if (diskNotice !== "changed") setCheckNonce((n) => n + 1);
                  else if (dirty) setReloadConfirmOpen(true);
                  else setReloadNonce((n) => n + 1);
                }}
              >
                <RefreshCw className="size-3" />
                <span>{t(diskNotice === "changed" ? "files.editor.reload" : "files.tree.retry")}</span>
              </Button>
              {diskNotice === "changed" ? (
                <Button type="button" variant="ghost" size="xs" onClick={() => setDiskNotice(null)}>
                  {t("files.editor.ignore")}
                </Button>
              ) : null}
            </div>
          </AlertDescription>
        </Alert>
      ) : null}

      {/* Editor body */}
      <div className="relative min-h-0 flex-1 overflow-hidden">
        {loaded.status === "loading" ? (
          <output
            className="flex size-full flex-col gap-2.5 p-5"
            aria-busy="true"
            aria-label={t("files.editor.loading")}
          >
            <Skeleton className="h-4 w-2/5" />
            <Skeleton className="h-4 w-3/4" />
            <Skeleton className="h-4 w-3/5" />
            <Skeleton className="h-4 w-4/5" />
            <Skeleton className="h-4 w-1/2" />
            <Skeleton className="h-4 w-2/3" />
          </output>
        ) : loaded.status === "error" ? (
          <div className="flex size-full items-center justify-center p-6">
            <Empty>
              <EmptyHeader>
                <EmptyTitle>{t("files.editor.loadFailed")}</EmptyTitle>
                <EmptyDescription className="max-w-sm truncate font-mono">{loaded.message}</EmptyDescription>
              </EmptyHeader>
              <EmptyContent>
                <Button type="button" variant="outline" size="sm" onClick={() => setReloadNonce((n) => n + 1)}>
                  {t("files.tree.retry")}
                </Button>
              </EmptyContent>
            </Empty>
          </div>
        ) : loaded.status === "binary" ? (
          <div className="flex size-full items-center justify-center p-6">
            <Empty>
              <EmptyMedia variant="icon">
                <FileCode2 className="size-4" />
              </EmptyMedia>
              <EmptyHeader>
                <EmptyTitle>{t("files.editor.binaryTitle")}</EmptyTitle>
                <EmptyDescription>{t("files.editor.binaryDesc")}</EmptyDescription>
              </EmptyHeader>
              <EmptyContent>
                <Button type="button" variant="outline" size="sm" onClick={() => deps.openInIde(loaded.path, 1, 1)}>
                  <ExternalLink className="size-3.5" />
                  <span>{t("files.editor.openInIde")}</span>
                </Button>
              </EmptyContent>
            </Empty>
          </div>
        ) : loaded.status === "too_large" ? (
          <div className="flex size-full items-center justify-center p-6">
            <Empty>
              <EmptyMedia variant="icon">
                <AlertTriangle className="size-4" />
              </EmptyMedia>
              <EmptyHeader>
                <EmptyTitle>{t("files.editor.tooLargeTitle")}</EmptyTitle>
                <EmptyDescription>
                  {t("files.editor.tooLargeDesc", { maxMb: Math.round(loaded.maxBytes / (1024 * 1024)) })}
                </EmptyDescription>
              </EmptyHeader>
              <EmptyContent>
                <Button type="button" variant="outline" size="sm" onClick={() => deps.openInIde(loaded.path, 1, 1)}>
                  <ExternalLink className="size-3.5" />
                  <span>{t("files.editor.openInIde")}</span>
                </Button>
              </EmptyContent>
            </Empty>
          </div>
        ) : (
          <div ref={hostRef} className="size-full overflow-hidden" />
        )}
      </div>

      {/* Compact status footer */}
      {loaded.status === "text" ? (
        <div className="flex items-center justify-between border-t border-border/70 bg-muted/20 px-3 py-1 font-mono text-xs text-muted-foreground">
          <span>{t("files.editor.lineCol", { line: cursor.line, col: cursor.col })}</span>
          <span>
            {fileDiagnostics.length > 0 ? t("files.editor.diagnosticsCount", { count: fileDiagnostics.length }) : ""}
          </span>
        </div>
      ) : null}

      {saveConflict && copy && active ? (
        <AlertDialog
          open
          onOpenChange={(open) => {
            if (!open && !saving) copy.dismissConflict();
          }}
        >
          <AlertDialogContent className="max-h-[90dvh] overflow-y-auto sm:max-w-4xl">
            <AlertDialogHeader>
              <AlertDialogTitle>{t("files.conflict.title")}</AlertDialogTitle>
              <AlertDialogDescription>
                {t(
                  saveConflict.diskVersion.kind === "missing" ? "files.conflict.deleted" : "files.conflict.description",
                  { path: relPath },
                )}
              </AlertDialogDescription>
            </AlertDialogHeader>
            <div className="grid gap-2 sm:grid-cols-3">
              <label htmlFor={`${fieldId}-original`} className="min-w-0 space-y-1 text-xs">
                {t("files.conflict.original")}
                <Textarea
                  id={`${fieldId}-original`}
                  className="h-56 resize-none font-mono text-xs"
                  readOnly
                  value={copy.saved.toString()}
                />
              </label>
              <label htmlFor={`${fieldId}-disk`} className="min-w-0 space-y-1 text-xs">
                {t("files.conflict.disk")}
                <Textarea
                  id={`${fieldId}-disk`}
                  className="h-56 resize-none font-mono text-xs"
                  readOnly
                  value={saveConflict.diskContent}
                  placeholder={saveConflict.diskVersion.kind === "missing" ? t("files.conflict.absent") : ""}
                />
              </label>
              <label htmlFor={`${fieldId}-local`} className="min-w-0 space-y-1 text-xs">
                {t("files.conflict.local")}
                <Textarea
                  id={`${fieldId}-local`}
                  onChange={(event) => copy.merge(event.currentTarget.value)}
                  className="h-56 resize-none font-mono text-xs"
                  spellCheck={false}
                  disabled={saving}
                  defaultValue={copy.doc.toString()}
                />
              </label>
            </div>
            <AlertDialogFooter className="sm:flex-wrap">
              <AlertDialogCancel disabled={saving}>{t("files.conflict.cancel")}</AlertDialogCancel>
              <Button type="button" variant="outline" disabled={saving} onClick={saveAs}>
                {t("files.editor.saveAs")}
              </Button>
              {saveConflict.diskVersion.kind === "file" ? (
                <Button
                  type="button"
                  variant="outline"
                  disabled={saving}
                  onClick={() => {
                    copy.dismissConflict();
                    setReloadNonce((n) => n + 1);
                  }}
                >
                  {t("files.conflict.reload")}
                </Button>
              ) : null}
              <Button
                variant="destructive"
                disabled={saving || !connected || incompatible}
                onClick={() => void handleSave(saveConflict)}
              >
                {savingSlow ? <Spinner className="size-3.5" /> : null}
                {t(
                  saveConflict.diskVersion.kind === "missing" ? "files.conflict.recreate" : "files.conflict.overwrite",
                )}
              </Button>
            </AlertDialogFooter>
          </AlertDialogContent>
        </AlertDialog>
      ) : null}

      {/* Dirty Reload Confirmation Dialog */}
      <ConfirmDialog
        open={reloadConfirmOpen}
        onOpenChange={setReloadConfirmOpen}
        title={t("files.reloadDirty.title")}
        description={t("files.reloadDirty.description", { path: relPath })}
        cancelLabel={t("files.reloadDirty.cancel")}
        confirmLabel={t("files.reloadDirty.confirm")}
        confirmVariant="destructive"
        className="sm:max-w-md"
        onConfirm={() => {
          setDiskNotice(null);
          setReloadNonce((n) => n + 1);
        }}
      />

      {/* Dirty Tab Close Confirmation Dialog */}
      <AlertDialog
        open={pendingCloseForMe !== null}
        onOpenChange={(open) => {
          if (!open && !saving && pendingCloseForMe !== null) {
            deps.resolveDirtyClose(tabKey, false);
          }
        }}
      >
        <AlertDialogContent initialFocus={dirtyCloseCancelRef} className="sm:max-w-md">
          <AlertDialogHeader>
            <AlertDialogTitle>{t("files.dirtyClose.title")}</AlertDialogTitle>
            <AlertDialogDescription>{t("files.dirtyClose.description", { path: relPath })}</AlertDialogDescription>
          </AlertDialogHeader>
          <AlertDialogFooter className="sm:flex-wrap">
            <AlertDialogCancel
              ref={dirtyCloseCancelRef}
              disabled={saving}
              onClick={() => deps.resolveDirtyClose(tabKey, false)}
            >
              {t("files.dirtyClose.cancel")}
            </AlertDialogCancel>
            <Button
              type="button"
              variant="destructive"
              disabled={saving}
              onClick={() => {
                if (!copy?.discard()) return;
                deps.resolveDirtyClose(tabKey, true);
              }}
            >
              {t("files.dirtyClose.discard")}
            </Button>
            <Button
              disabled={saving || !connected}
              onClick={() => {
                void handleSave().then((ok) => {
                  deps.resolveDirtyClose(tabKey, ok);
                });
              }}
            >
              {savingSlow ? <Spinner className="size-3.5" /> : null}
              <span>{t("files.dirtyClose.saveAndClose")}</span>
            </Button>
          </AlertDialogFooter>
        </AlertDialogContent>
      </AlertDialog>
    </div>
  );
}

// Panel callbacks are recreated on every tab change. Inactive editors receive fresh props when activated.
export const CodeEditorTab = memo(
  CodeEditorTabView,
  (before, after) => !before.active && !after.active && before.tab.key === after.tab.key && before.deps === after.deps,
);
