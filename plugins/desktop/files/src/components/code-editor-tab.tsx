// CodeMirror 6 light editor panel tab (`files.editor`): explicit extensions, zero-remount CSS-var theming,
// baseHash optimistic save lock, dirty-close modal guard, code selection quoting, external IDE jump, and lint squiggles.

import { defaultKeymap, history, historyKeymap, indentWithTab } from "@codemirror/commands";
import { bracketMatching, foldGutter, foldKeymap, indentOnInput, syntaxHighlighting } from "@codemirror/language";
import { type Diagnostic, lintGutter, setDiagnostics } from "@codemirror/lint";
import { highlightSelectionMatches, searchKeymap } from "@codemirror/search";
import { Compartment, EditorState } from "@codemirror/state";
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
import type { ProjectId } from "@sokami/contracts";
import type { ConnectionState } from "@sokami/desktop-connection";
import type { Translate } from "@sokami/desktop-i18n";
import type { PanelTabComponentProps } from "@sokami/desktop-panel";
import type { WorkspaceReadFileResult, WorkspaceWriteFileResult } from "@sokami/host-workspace/protocol";
import type { Source } from "@sokami/store";
import { Alert, AlertDescription } from "@sokami/ui-desktop/components/alert";
import {
  AlertDialog,
  AlertDialogAction,
  AlertDialogCancel,
  AlertDialogContent,
  AlertDialogDescription,
  AlertDialogFooter,
  AlertDialogHeader,
  AlertDialogMedia,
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
import { Tooltip, TooltipContent, TooltipTrigger } from "@sokami/ui-desktop/components/tooltip";
import { AlertTriangle, ExternalLink, FileCode2, MessageSquareQuote, RefreshCw, Save } from "lucide-react";
import { useCallback, useEffect, useMemo, useRef, useState, useSyncExternalStore } from "react";
import { fenceLanguageForPath, loadLanguageExtension, sokamiCodeMirrorTheme } from "../cm-languages.ts";
import { type FilesStore, fileChangeKey } from "../store.ts";
import type { FileDiagnosticItem } from "../types.ts";

export interface CodeEditorTabDeps {
  readonly store: FilesStore;
  readonly connectionSource: Source<ConnectionState>;
  readonly t: Translate;
  readFile(projectId: ProjectId, relPath: string): Promise<WorkspaceReadFileResult>;
  writeFile(
    projectId: ProjectId,
    relPath: string,
    content: string,
    baseHash?: string,
    force?: boolean,
  ): Promise<WorkspaceWriteFileResult>;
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
  notifySaveError(reason: string): void;
}

type LoadedFile =
  | { readonly status: "loading" }
  | { readonly status: "error"; readonly message: string }
  | { readonly status: "binary"; readonly path: string; readonly sizeBytes: number }
  | { readonly status: "too_large"; readonly path: string; readonly sizeBytes: number; readonly maxBytes: number }
  | {
      readonly status: "text";
      readonly path: string;
      readonly text: string;
      readonly hash: string;
      readonly lineEnding: "crlf" | "lf";
      readonly bom: boolean;
    };

interface SaveConflictState {
  readonly diskHash: string;
  readonly diskContent: string;
}

function readParam(value: unknown): string {
  return typeof value === "string" ? value : "";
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

export function CodeEditorTab({ tab, updateTab, deps }: PanelTabComponentProps & { readonly deps: CodeEditorTabDeps }) {
  const { store, connectionSource, t } = deps;
  const state = useSyncExternalStore(store.subscribe, store.getSnapshot);
  const connection = useSyncExternalStore(connectionSource.subscribe, connectionSource.getSnapshot);
  const connected = connection.state === "connected";

  const projectId = readParam(tab.params.projectId) as ProjectId;
  const relPath = readParam(tab.params.relPath);
  const tabKey = tab.key;
  const externalRev = state.fileRevision[fileChangeKey(projectId, relPath)] ?? 0;
  const jumpRequest = state.jumpByTabKey[tabKey];
  const pendingCloseForMe = state.pendingClose?.tabKey === tabKey ? state.pendingClose : null;

  const [loaded, setLoaded] = useState<LoadedFile>({ status: "loading" });
  const [dirty, setDirty] = useState(false);
  const [saving, setSaving] = useState(false);
  const [diskChangedNotice, setDiskChangedNotice] = useState(false);
  const [saveConflict, setSaveConflict] = useState<SaveConflictState | null>(null);
  const [cursor, setCursor] = useState({ line: 1, col: 1, hasSelection: false });
  const [reloadNonce, setReloadNonce] = useState(0);

  const hostRef = useRef<HTMLDivElement>(null);
  const viewRef = useRef<EditorView | null>(null);
  const langCompartmentRef = useRef(new Compartment());
  const savedTextRef = useRef("");
  const baseHashRef = useRef<string | undefined>(undefined);
  const dirtyRef = useRef(false);
  const savingRef = useRef(false);
  const loadSeqRef = useRef(0);
  const lastExternalRevRef = useRef(externalRev);
  const ignoreNextChangeRef = useRef(false);
  const saveFnRef = useRef<(force?: boolean) => Promise<boolean>>(async () => false);
  const updateTabRef = useRef(updateTab);
  updateTabRef.current = updateTab;

  const setDirtyFlag = useCallback(
    (next: boolean) => {
      if (dirtyRef.current === next) return;
      dirtyRef.current = next;
      setDirty(next);
      store.actions.setDirty(tabKey, next);
      updateTabRef.current({ dirty: next });
    },
    [store, tabKey],
  );
  const setDirtyFlagRef = useRef(setDirtyFlag);
  setDirtyFlagRef.current = setDirtyFlag;

  // Clean up dirty state if this tab unmounts.
  useEffect(() => {
    return () => {
      store.actions.setDirty(tabKey, false);
    };
  }, [store, tabKey]);

  const loadFromDisk = useCallback(async () => {
    if (!projectId || !relPath) return;
    const seq = ++loadSeqRef.current;
    setLoaded({ status: "loading" });
    setDiskChangedNotice(false);
    setSaveConflict(null);
    try {
      const res = await deps.readFile(projectId, relPath);
      if (seq !== loadSeqRef.current) return;
      if (res.kind === "binary") {
        setLoaded({ status: "binary", path: res.path, sizeBytes: res.sizeBytes });
        setDirtyFlag(false);
        return;
      }
      if (res.kind === "too_large") {
        setLoaded({ status: "too_large", path: res.path, sizeBytes: res.sizeBytes, maxBytes: res.maxBytes });
        setDirtyFlag(false);
        return;
      }
      savedTextRef.current = res.text;
      baseHashRef.current = res.hash;
      setDirtyFlag(false);
      setLoaded({
        status: "text",
        path: res.path,
        text: res.text,
        hash: res.hash,
        lineEnding: res.lineEnding,
        bom: res.bom,
      });
      // Update existing CM6 editor document in place if already mounted.
      const view = viewRef.current;
      if (view !== null && view.state.doc.toString() !== res.text) {
        view.dispatch({
          changes: { from: 0, to: view.state.doc.length, insert: res.text },
        });
      }
    } catch (error) {
      if (seq !== loadSeqRef.current) return;
      const message = error instanceof Error ? error.message : String(error);
      setLoaded({ status: "error", message });
    }
  }, [projectId, relPath, deps, setDirtyFlag]);

  // Initial load & manual reload.
  // biome-ignore lint/correctness/useExhaustiveDependencies: reloadNonce explicitly triggers re-read.
  useEffect(() => {
    if (connected) void loadFromDisk();
  }, [connected, projectId, relPath, reloadNonce, loadFromDisk]);

  // React to external `workspace/changed` updates for this file!
  useEffect(() => {
    if (externalRev === lastExternalRevRef.current) return;
    lastExternalRevRef.current = externalRev;
    if (ignoreNextChangeRef.current) {
      ignoreNextChangeRef.current = false;
      return;
    }
    if (loaded.status !== "text") return;
    if (dirtyRef.current) {
      setDiskChangedNotice(true);
      return;
    }
    // Clean buffer: silently reload if hash actually changed.
    const seq = ++loadSeqRef.current;
    void deps
      .readFile(projectId, relPath)
      .then((res) => {
        if (seq !== loadSeqRef.current) return;
        if (res.kind !== "text" || res.hash === baseHashRef.current || dirtyRef.current) return;
        savedTextRef.current = res.text;
        baseHashRef.current = res.hash;
        setLoaded({
          status: "text",
          path: res.path,
          text: res.text,
          hash: res.hash,
          lineEnding: res.lineEnding,
          bom: res.bom,
        });
        const view = viewRef.current;
        if (view !== null && view.state.doc.toString() !== res.text) {
          view.dispatch({ changes: { from: 0, to: view.state.doc.length, insert: res.text } });
        }
      })
      .catch(() => {});
  }, [externalRev, loaded.status, projectId, relPath, deps]);

  const handleSave = useCallback(
    async (force = false): Promise<boolean> => {
      const view = viewRef.current;
      if (view === null || !connected || savingRef.current) return false;
      const content = view.state.doc.toString();
      savingRef.current = true;
      setSaving(true);
      try {
        ignoreNextChangeRef.current = true;
        const result = await deps.writeFile(projectId, relPath, content, baseHashRef.current, force);
        if (!result.ok) {
          ignoreNextChangeRef.current = false;
          setSaveConflict({ diskHash: result.diskHash, diskContent: result.diskContent });
          return false;
        }
        savedTextRef.current = content;
        baseHashRef.current = result.hash;
        setSaveConflict(null);
        setDiskChangedNotice(false);
        setDirtyFlag(false);
        deps.notifySaved(relPath);
        return true;
      } catch (error) {
        ignoreNextChangeRef.current = false;
        const reason = error instanceof Error ? error.message : String(error);
        deps.notifySaveError(reason);
        return false;
      } finally {
        savingRef.current = false;
        setSaving(false);
      }
    },
    [connected, deps, projectId, relPath, setDirtyFlag],
  );

  saveFnRef.current = handleSave;

  // Mount CodeMirror 6 ONCE when `loaded.status === "text"` becomes ready.
  const isTextReady = loaded.status === "text";
  useEffect(() => {
    if (!isTextReady || hostRef.current === null) return;
    const langCompartment = langCompartmentRef.current;

    const editorState = EditorState.create({
      doc: savedTextRef.current,
      extensions: [
        lineNumbers(),
        highlightActiveLineGutter(),
        highlightSpecialChars(),
        history(),
        foldGutter(),
        drawSelection(),
        indentOnInput(),
        bracketMatching(),
        highlightActiveLine(),
        highlightSelectionMatches(),
        lintGutter(),
        syntaxHighlighting(classHighlighter),
        sokamiCodeMirrorTheme,
        langCompartment.of([]),
        keymap.of([
          {
            key: "Mod-s",
            run: () => {
              void saveFnRef.current(false);
              return true;
            },
          },
          ...defaultKeymap,
          ...historyKeymap,
          ...searchKeymap,
          ...foldKeymap,
          indentWithTab,
        ]),
        EditorView.updateListener.of((update) => {
          if (update.docChanged) {
            setDirtyFlagRef.current(update.state.doc.toString() !== savedTextRef.current);
          }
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

    let cancelled = false;
    void loadLanguageExtension(relPath).then((ext) => {
      if (cancelled || viewRef.current !== view) return;
      view.dispatch({ effects: langCompartment.reconfigure(ext) });
    });

    return () => {
      cancelled = true;
      view.destroy();
      viewRef.current = null;
    };
  }, [isTextReady, relPath]);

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

  // Sync diagnostic markers pushed by `desktop-diagnostics` into CodeMirror `@codemirror/lint`!
  const fileDiagnostics = useMemo(() => {
    const all = state.diagnosticsByProject[projectId];
    if (all === undefined || all.length === 0) return [];
    const targetRel = relPath.replaceAll("\\", "/").toLowerCase();
    return all.filter((item) => {
      const candidate = (item.relPath ?? item.filePath).replaceAll("\\", "/").toLowerCase();
      return candidate === targetRel || candidate.endsWith(`/${targetRel}`);
    });
  }, [state.diagnosticsByProject, projectId, relPath]);

  useEffect(() => {
    if (!isTextReady) return;
    const view = viewRef.current;
    if (view === null) return;
    const mapped = mapDiagnosticsToCodeMirror(view.state.doc, fileDiagnostics);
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

  const applyDiskReload = (diskContent: string, diskHash: string): void => {
    savedTextRef.current = diskContent;
    baseHashRef.current = diskHash;
    setSaveConflict(null);
    setDiskChangedNotice(false);
    setDirtyFlag(false);
    const view = viewRef.current;
    if (view !== null) {
      view.dispatch({ changes: { from: 0, to: view.state.doc.length, insert: diskContent } });
    }
  };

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
              {loaded.lineEnding === "crlf" ? "CRLF" : "LF"}
              {loaded.bom ? " · BOM" : ""}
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

              <Button
                type="button"
                variant={dirty ? "default" : "outline"}
                size="xs"
                disabled={!connected || saving || !dirty}
                onClick={() => void handleSave(false)}
              >
                {saving ? <Spinner className="size-3" /> : <Save className="size-3" />}
                <span>{saving ? t("files.editor.saving") : t("files.editor.save")}</span>
              </Button>
            </>
          ) : null}

          {absPath !== null ? (
            <Tooltip>
              <TooltipTrigger
                render={
                  <Button
                    type="button"
                    variant="ghost"
                    size="icon-xs"
                    className="size-6 text-muted-foreground hover:text-foreground"
                    aria-label={t("files.editor.openInIde")}
                    onClick={() => deps.openInIde(absPath, cursor.line, cursor.col)}
                  />
                }
              >
                <ExternalLink className="size-3.5" />
              </TooltipTrigger>
              <TooltipContent>{t("files.editor.openInIde")}</TooltipContent>
            </Tooltip>
          ) : null}
        </div>
      </div>

      {/* External disk update notice while local buffer is dirty */}
      {diskChangedNotice ? (
        <Alert variant="warning" className="rounded-none border-x-0 border-t-0 py-1.5">
          <AlertTriangle aria-hidden="true" />
          <AlertDescription className="flex flex-wrap items-center justify-between gap-2 text-xs">
            <span className="text-foreground">{t("files.editor.diskChangedBanner")}</span>
            <div className="flex shrink-0 items-center gap-1">
              <Button type="button" variant="outline" size="xs" onClick={() => setReloadNonce((n) => n + 1)}>
                <RefreshCw className="size-3" />
                <span>{t("files.editor.reload")}</span>
              </Button>
              <Button type="button" variant="ghost" size="xs" onClick={() => setDiskChangedNotice(false)}>
                {t("files.editor.ignore")}
              </Button>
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

      {/* baseHash Save Conflict Dialog */}
      <AlertDialog
        open={saveConflict !== null}
        onOpenChange={(open) => {
          if (!open && !saving) setSaveConflict(null);
        }}
      >
        <AlertDialogContent className="sm:max-w-md">
          <AlertDialogHeader>
            <AlertDialogMedia className="bg-warning/15 text-warning">
              <AlertTriangle />
            </AlertDialogMedia>
            <AlertDialogTitle>{t("files.conflict.title")}</AlertDialogTitle>
            <AlertDialogDescription>{t("files.conflict.description", { path: relPath })}</AlertDialogDescription>
          </AlertDialogHeader>
          <AlertDialogFooter className="sm:flex-wrap">
            <AlertDialogCancel disabled={saving}>{t("files.conflict.cancel")}</AlertDialogCancel>
            <Button
              type="button"
              variant="outline"
              disabled={saving}
              onClick={() => {
                if (saveConflict !== null) applyDiskReload(saveConflict.diskContent, saveConflict.diskHash);
              }}
            >
              {t("files.conflict.reload")}
            </Button>
            <AlertDialogAction variant="destructive" disabled={saving} onClick={() => void handleSave(true)}>
              {saving ? <Spinner className="size-3.5" /> : null}
              <span>{t("files.conflict.overwrite")}</span>
            </AlertDialogAction>
          </AlertDialogFooter>
        </AlertDialogContent>
      </AlertDialog>

      {/* Dirty Tab Close Confirmation Dialog */}
      <AlertDialog
        open={pendingCloseForMe !== null}
        onOpenChange={(open) => {
          if (!open && pendingCloseForMe !== null) {
            deps.resolveDirtyClose(tabKey, false);
          }
        }}
      >
        <AlertDialogContent className="sm:max-w-md">
          <AlertDialogHeader>
            <AlertDialogTitle>{t("files.dirtyClose.title")}</AlertDialogTitle>
            <AlertDialogDescription>{t("files.dirtyClose.description", { path: relPath })}</AlertDialogDescription>
          </AlertDialogHeader>
          <AlertDialogFooter className="sm:flex-wrap">
            <AlertDialogCancel onClick={() => deps.resolveDirtyClose(tabKey, false)}>
              {t("files.dirtyClose.cancel")}
            </AlertDialogCancel>
            <Button
              type="button"
              variant="destructive"
              onClick={() => {
                setDirtyFlag(false);
                deps.resolveDirtyClose(tabKey, true);
              }}
            >
              {t("files.dirtyClose.discard")}
            </Button>
            <AlertDialogAction
              disabled={saving}
              onClick={() => {
                void handleSave(false).then((ok) => {
                  deps.resolveDirtyClose(tabKey, ok);
                });
              }}
            >
              {saving ? <Spinner className="size-3.5" /> : null}
              <span>{t("files.dirtyClose.saveAndClose")}</span>
            </AlertDialogAction>
          </AlertDialogFooter>
        </AlertDialogContent>
      </AlertDialog>
    </div>
  );
}
