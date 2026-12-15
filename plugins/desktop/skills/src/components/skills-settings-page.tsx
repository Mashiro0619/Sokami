// Settings page for `@sokami/desktop-skills`: manage Sokami-installed skills and explicitly import discovered external tool skills.

import type { Translate } from "@sokami/desktop-i18n";
import type { SourceHook } from "@sokami/desktop-slots";
import type {
  ExternalSkillCandidate,
  ExternalSkillRootInfo,
  ProjectSkillsTrustInfo,
  RegistrySkillHit,
  ResolvedRemoteSkill,
  SkillDetail,
  SkillDiagnostic,
  SkillRootInfo,
  SkillSourceKind,
  SkillSummary,
} from "@sokami/host-skills/protocol";
import { Accordion, AccordionContent, AccordionItem, AccordionTrigger } from "@sokami/ui-desktop/components/accordion";
import { Alert, AlertDescription } from "@sokami/ui-desktop/components/alert";
import {
  AlertDialog,
  AlertDialogAction,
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
  CodeBlock,
  CodeBlockActions,
  CodeBlockContent,
  CodeBlockCopyButton,
} from "@sokami/ui-desktop/components/code-block";
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogTitle,
} from "@sokami/ui-desktop/components/dialog";
import {
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuItem,
  DropdownMenuTrigger,
} from "@sokami/ui-desktop/components/dropdown-menu";
import {
  Empty,
  EmptyContent,
  EmptyDescription,
  EmptyHeader,
  EmptyMedia,
  EmptyTitle,
} from "@sokami/ui-desktop/components/empty";
import {
  InputGroup,
  InputGroupAddon,
  InputGroupButton,
  InputGroupInput,
} from "@sokami/ui-desktop/components/input-group";
import { ScrollArea } from "@sokami/ui-desktop/components/scroll-area";
import { toast } from "@sokami/ui-desktop/components/sonner";
import { Switch } from "@sokami/ui-desktop/components/switch";
import { Tabs, TabsList, TabsTrigger } from "@sokami/ui-desktop/components/tabs";
import { ToggleGroup, ToggleGroupItem } from "@sokami/ui-desktop/components/toggle-group";
import { Tooltip, TooltipContent, TooltipTrigger } from "@sokami/ui-desktop/components/tooltip";
import { ConfirmDialog } from "@sokami/ui-desktop/composed/confirm-dialog";
import { IconActionButton } from "@sokami/ui-desktop/composed/icon-action-button";
import { RowError } from "@sokami/ui-desktop/composed/row-error";
import { SettingGroup } from "@sokami/ui-desktop/composed/setting-row";
import { TrustBanner } from "@sokami/ui-desktop/composed/trust-banner";
import { useLasting } from "@sokami/ui-desktop/hooks/use-lasting";
import { cn } from "@sokami/ui-desktop/lib/utils";
import {
  AlertTriangle,
  ArrowRight,
  Check,
  ChevronDown,
  Download,
  ExternalLink,
  Eye,
  FileArchive,
  FolderInput,
  FolderOpen,
  FolderPlus,
  Globe,
  Info,
  RefreshCw,
  Search,
  Sparkles,
  Trash2,
  Upload,
  X,
} from "lucide-react";
import { type DragEvent, useEffect, useRef, useState } from "react";

export interface SkillsViewState {
  readonly loading: boolean;
  readonly skills: readonly SkillSummary[];
  readonly diagnostics: readonly SkillDiagnostic[];
  readonly roots: readonly SkillRootInfo[];
  readonly extraDirs: readonly string[];
  readonly projectTrust: ProjectSkillsTrustInfo | null;
  readonly externalCandidates: readonly ExternalSkillCandidate[];
  readonly externalRoots: readonly ExternalSkillRootInfo[];
}

export interface SkillsSettingsProps {
  readonly t: Translate;
  readonly useState: SourceHook<SkillsViewState>;
  readonly useConnected: SourceHook<boolean>;
  onReload(): Promise<void>;
  onRefresh(): Promise<void>;
  onToggleSkill(skillKey: string, enabled: boolean): Promise<void>;
  onImportSkills(sourceDirs: string[], overwrite?: boolean): Promise<{ imported: string[]; skipped: string[] }>;
  onPickLocalSkillFolder(): Promise<string | null>;
  onPickLocalSkillFiles(): Promise<string[]>;
  onResolveDroppedPath(file: File): string;
  onImportLocalSkills(paths: string[], overwrite?: boolean): Promise<{ imported: string[]; skipped: string[] }>;
  onRemoveSkill(name: string): Promise<void>;
  onAddExtraDir(): Promise<void>;
  onRemoveExtraDir(dir: string): Promise<void>;
  onTrustProject(projectId: NonNullable<ProjectSkillsTrustInfo["projectId"]>, digest: string): Promise<void>;
  onRevokeProjectTrust(projectId: NonNullable<ProjectSkillsTrustInfo["projectId"]>): Promise<void>;
  onGetSkill(name: string, key?: string): Promise<SkillDetail>;
  onOpenFolder(path: string): void;
  onSearchRegistry(query: string): Promise<RegistrySkillHit[]>;
  onResolveRemote(source: string): Promise<{ source: string; url: string; skills: ResolvedRemoteSkill[] }>;
  onInstallRemote(
    source: string,
    overwrite?: boolean,
  ): Promise<{ imported: string[]; skipped: string[]; failed: Array<{ name: string; reason: string }> }>;
  onOpenExternal(url: string): void;
}

interface PendingLocalConflict {
  readonly paths: string[];
  readonly imported: string[];
  readonly skipped: string[];
}

const SOURCE_GROUPS: Array<{
  id: string;
  kinds: readonly SkillSourceKind[];
  labelKey:
    | "skills.settings.sourceProject"
    | "skills.settings.sourceUser"
    | "skills.settings.sourceExtra"
    | "skills.settings.sourcePlugin";
}> = [
  { id: "project", kinds: ["project"], labelKey: "skills.settings.sourceProject" },
  { id: "user", kinds: ["user"], labelKey: "skills.settings.sourceUser" },
  { id: "extra", kinds: ["extra"], labelKey: "skills.settings.sourceExtra" },
  { id: "plugin", kinds: ["plugin", "bundled"], labelKey: "skills.settings.sourcePlugin" },
];

export function SkillsSettingsPage({
  t,
  useState: useSkillsState,
  useConnected,
  onReload,
  onRefresh,
  onToggleSkill,
  onImportSkills,
  onPickLocalSkillFolder,
  onPickLocalSkillFiles,
  onResolveDroppedPath,
  onImportLocalSkills,
  onRemoveSkill,
  onAddExtraDir,
  onRemoveExtraDir,
  onTrustProject,
  onRevokeProjectTrust,
  onGetSkill,
  onOpenFolder,
  onSearchRegistry,
  onResolveRemote,
  onInstallRemote,
  onOpenExternal,
}: SkillsSettingsProps) {
  const state = useSkillsState();
  const connected = useConnected();

  const [tab, setTab] = useState<"installed" | "discover" | "registry">("installed");
  const [registryQuery, setRegistryQuery] = useState("");
  const [registryHits, setRegistryHits] = useState<readonly RegistrySkillHit[]>([]);
  const [registrySearched, setRegistrySearched] = useState(false);
  const [registryLoading, setRegistryLoading] = useState(false);
  const [registryResolvingSource, setRegistryResolvingSource] = useState<string | null>(null);
  const [registryInstallingSource, setRegistryInstallingSource] = useState<string | null>(null);
  const [pendingRemotePreview, setPendingRemotePreview] = useState<{
    readonly source: string;
    readonly url: string;
    readonly overwrite: boolean;
    readonly skills: readonly ResolvedRemoteSkill[];
  } | null>(null);
  const [query, setQuery] = useState("");
  const [sourceFilter, setSourceFilter] = useState<string>("all");
  const [busyKey, setBusyKey] = useState<string | null>(null);
  const [importingAll, setImportingAll] = useState(false);
  const [importingLocal, setImportingLocal] = useState(false);
  const [pendingConflict, setPendingConflict] = useState<PendingLocalConflict | null>(null);
  const [draggingFiles, setDraggingFiles] = useState(false);
  const dragDepthRef = useRef(0);
  const [refreshing, setRefreshing] = useState(false);
  const refreshingSlow = useLasting(refreshing);
  const [actionError, setActionError] = useState<string | null>(null);
  const [trustBusy, setTrustBusy] = useState(false);
  const [previewName, setPreviewName] = useState<string | null>(null);
  const [previewLoading, setPreviewLoading] = useState(false);
  const [previewDetail, setPreviewDetail] = useState<SkillDetail | null>(null);
  const [removeSkillTarget, setRemoveSkillTarget] = useState<SkillSummary | null>(null);
  const [removeDirTarget, setRemoveDirTarget] = useState<string | null>(null);
  const previewGenRef = useRef(0);

  const handleOpenPreview = async (skill: SkillSummary): Promise<void> => {
    const gen = ++previewGenRef.current;
    setPreviewName(skill.name);
    setPreviewDetail(null);
    setPreviewLoading(true);
    try {
      const detail = await onGetSkill(skill.name, skill.key);
      if (previewGenRef.current !== gen) return;
      setPreviewDetail(detail);
    } catch (error) {
      if (previewGenRef.current !== gen) return;
      if (!connected) {
        setPreviewName(null);
        return;
      }
      toast.error(
        t("skills.settings.previewFailed", {
          message: error instanceof Error ? error.message : String(error),
        }),
      );
      setPreviewName(null);
    } finally {
      if (previewGenRef.current === gen) setPreviewLoading(false);
    }
  };

  useEffect(() => {
    if (connected) void onReload();
  }, [connected, onReload]);

  const q = query.trim().toLowerCase();
  const filteredSkills =
    q === ""
      ? state.skills
      : state.skills.filter(
          (skill) =>
            skill.name.toLowerCase().includes(q) ||
            skill.description.toLowerCase().includes(q) ||
            skill.sourceLabel.toLowerCase().includes(q),
        );

  const activeExternalRoots = state.externalRoots.filter((r) => r.exists && r.skillCount > 0);
  const effectiveSourceFilter =
    sourceFilter === "all" || activeExternalRoots.some((r) => r.id === sourceFilter) ? sourceFilter : "all";

  const filteredCandidates = state.externalCandidates.filter((cand) => {
    if (effectiveSourceFilter !== "all" && !cand.origins.some((o) => o.rootId === effectiveSourceFilter)) {
      return false;
    }
    if (q === "") return true;
    return (
      cand.name.toLowerCase().includes(q) ||
      cand.description.toLowerCase().includes(q) ||
      cand.origins.some((o) => o.sourceLabel.toLowerCase().includes(q))
    );
  });

  const unimportedCandidates = filteredCandidates.filter((c) => c.importStatus === "not_imported");
  const dedupedUnimportedDirs = (() => {
    const seenNames = new Set<string>();
    const dirs: string[] = [];
    for (const cand of unimportedCandidates) {
      if (seenNames.has(cand.name)) continue;
      seenNames.add(cand.name);
      dirs.push(cand.sourceBaseDir);
    }
    return dirs;
  })();

  const handleToggle = async (skill: SkillSummary, checked: boolean): Promise<void> => {
    setActionError(null);
    setBusyKey(skill.key);
    try {
      await onToggleSkill(skill.key, checked);
    } catch {
      setActionError(t("skills.settings.toggleFailed"));
    } finally {
      setBusyKey(null);
    }
  };

  const handleRemove = async (skill: SkillSummary): Promise<void> => {
    setActionError(null);
    setBusyKey(skill.key);
    try {
      await onRemoveSkill(skill.name);
      toast(t("skills.settings.removeDone", { name: skill.name }));
    } catch {
      setActionError(t("skills.settings.actionFailed"));
    } finally {
      setBusyKey(null);
    }
  };

  const handleImportOne = async (cand: ExternalSkillCandidate, overwrite: boolean): Promise<void> => {
    setActionError(null);
    setBusyKey(cand.id);
    try {
      const res = await onImportSkills([cand.sourceBaseDir], overwrite);
      if (res.imported.length > 0) {
        toast(t("skills.settings.importDoneOne", { name: cand.name }));
      } else {
        toast(t("skills.settings.importSkipped", { name: cand.name }));
      }
    } catch {
      setActionError(t("skills.settings.actionFailed"));
    } finally {
      setBusyKey(null);
    }
  };

  const handleImportAllUnimported = async (): Promise<void> => {
    if (dedupedUnimportedDirs.length === 0) return;
    setActionError(null);
    const CHUNK_SIZE = 64;
    setImportingAll(true);
    let totalImported = 0;
    let totalSkipped = 0;
    try {
      for (let i = 0; i < dedupedUnimportedDirs.length; i += CHUNK_SIZE) {
        const chunk = dedupedUnimportedDirs.slice(i, i + CHUNK_SIZE);
        const res = await onImportSkills(chunk, false);
        totalImported += res.imported.length;
        totalSkipped += res.skipped.length;
      }
      toast(t("skills.settings.importBatchDone", { imported: totalImported, skipped: totalSkipped }));
    } catch {
      if (totalImported > 0) void onReload();
      setActionError(t("skills.settings.actionFailed"));
    } finally {
      setImportingAll(false);
    }
  };

  const runLocalImport = async (paths: string[], overwrite = false): Promise<void> => {
    if (paths.length === 0) return;
    setActionError(null);
    setImportingLocal(true);
    try {
      const res = await onImportLocalSkills(paths, overwrite);
      if (overwrite) {
        setPendingConflict(null);
        toast(
          res.imported.length === 1 && res.imported[0] !== undefined
            ? t("skills.settings.localOverwriteDoneOne", { name: res.imported[0] })
            : t("skills.settings.localOverwriteDoneMany", { count: res.imported.length }),
        );
      } else if (res.skipped.length > 0) {
        setPendingConflict({ paths, imported: res.imported, skipped: res.skipped });
      } else if (res.imported.length === 1 && res.imported[0] !== undefined) {
        toast(t("skills.settings.importDoneOne", { name: res.imported[0] }));
      } else if (res.imported.length > 1) {
        toast(t("skills.settings.localImportDoneMany", { count: res.imported.length }));
      }
    } catch (error) {
      const reason = error instanceof Error && error.message.trim() !== "" ? error.message.trim() : null;
      setActionError(
        reason !== null ? t("skills.settings.localImportFailed", { reason }) : t("skills.settings.actionFailed"),
      );
    } finally {
      setImportingLocal(false);
    }
  };

  const pickAndImportLocal = async (pick: () => Promise<string[]>): Promise<void> => {
    setActionError(null);
    try {
      const picked = await pick();
      if (picked.length > 0) await runLocalImport(picked);
    } catch {
      setActionError(t("skills.settings.actionFailed"));
    }
  };

  const handleImportLocalFolder = (): Promise<void> =>
    pickAndImportLocal(async () => {
      const picked = await onPickLocalSkillFolder();
      return picked === null ? [] : [picked];
    });

  const handleImportLocalFiles = (): Promise<void> => pickAndImportLocal(onPickLocalSkillFiles);

  const handleConfirmOverwrite = (): Promise<void> =>
    pendingConflict === null ? Promise.resolve() : runLocalImport(pendingConflict.paths, true);

  const handleDragEnter = (event: DragEvent<HTMLDivElement>): void => {
    if (tab !== "installed" || !connected || !event.dataTransfer.types.includes("Files")) return;
    event.preventDefault();
    dragDepthRef.current += 1;
    setDraggingFiles(true);
  };

  const handleDragOver = (event: DragEvent<HTMLDivElement>): void => {
    if (tab !== "installed" || !connected || !event.dataTransfer.types.includes("Files")) return;
    event.preventDefault();
    event.dataTransfer.dropEffect = "copy";
  };

  const handleDragLeave = (event: DragEvent<HTMLDivElement>): void => {
    if (!event.dataTransfer.types.includes("Files")) return;
    event.preventDefault();
    dragDepthRef.current = Math.max(0, dragDepthRef.current - 1);
    if (dragDepthRef.current === 0) setDraggingFiles(false);
  };

  const handleDrop = (event: DragEvent<HTMLDivElement>): void => {
    if (tab !== "installed" || !connected) return;
    event.preventDefault();
    dragDepthRef.current = 0;
    setDraggingFiles(false);
    const paths: string[] = [];
    for (const file of Array.from(event.dataTransfer.files)) {
      const resolved = onResolveDroppedPath(file).trim();
      if (resolved !== "") paths.push(resolved);
    }
    if (paths.length === 0) return;
    void runLocalImport(paths);
  };

  const renderLocalImportMenu = (variant: "default" | "outline" = "default") => (
    <DropdownMenu>
      <DropdownMenuTrigger
        render={<Button type="button" variant={variant} size="sm" disabled={!connected || importingLocal} />}
      >
        <Upload className="size-3.5" />
        <span>{t("skills.settings.importLocal")}</span>
        <ChevronDown className="size-3 opacity-75" />
      </DropdownMenuTrigger>
      <DropdownMenuContent align="end" className="w-64">
        <DropdownMenuItem onClick={() => void handleImportLocalFolder()} className="items-start py-2">
          <FolderInput className="mt-0.5 size-4 text-muted-foreground" />
          <div className="min-w-0 flex-1">
            <div className="text-sm font-medium">{t("skills.settings.importLocalFolder")}</div>
            <div className="text-xs text-muted-foreground">{t("skills.settings.importLocalFolderHint")}</div>
          </div>
        </DropdownMenuItem>
        <DropdownMenuItem onClick={() => void handleImportLocalFiles()} className="items-start py-2">
          <FileArchive className="mt-0.5 size-4 text-muted-foreground" />
          <div className="min-w-0 flex-1">
            <div className="text-sm font-medium">{t("skills.settings.importLocalFiles")}</div>
            <div className="text-xs text-muted-foreground">{t("skills.settings.importLocalFilesHint")}</div>
          </div>
        </DropdownMenuItem>
      </DropdownMenuContent>
    </DropdownMenu>
  );

  const handleRefresh = async (): Promise<void> => {
    setActionError(null);
    setRefreshing(true);
    try {
      await onRefresh();
    } catch {
      setActionError(t("skills.settings.actionFailed"));
    } finally {
      setRefreshing(false);
    }
  };

  const handleAddDir = async (): Promise<void> => {
    setActionError(null);
    try {
      await onAddExtraDir();
    } catch {
      setActionError(t("skills.settings.actionFailed"));
    }
  };

  const handleRemoveDir = async (dir: string): Promise<void> => {
    setActionError(null);
    try {
      await onRemoveExtraDir(dir);
    } catch {
      setActionError(t("skills.settings.actionFailed"));
    }
  };

  const handleTrustToggle = async (): Promise<void> => {
    const trust = state.projectTrust;
    if (trust === null || trust.projectId === null) return;
    setActionError(null);
    setTrustBusy(true);
    try {
      if (trust.trusted) {
        await onRevokeProjectTrust(trust.projectId);
        toast(t("skills.settings.revokeDone"));
      } else {
        await onTrustProject(trust.projectId, trust.digest);
        toast(t("skills.settings.trustDone"));
      }
    } catch {
      setActionError(t("skills.settings.actionFailed"));
    } finally {
      setTrustBusy(false);
    }
  };

  const handleSearchRegistry = async (): Promise<void> => {
    const trimmed = registryQuery.trim();
    if (trimmed === "") return;
    setActionError(null);
    setRegistryLoading(true);
    try {
      const hits = await onSearchRegistry(trimmed);
      setRegistryHits(hits);
      setRegistrySearched(true);
    } catch (error) {
      setActionError(
        t("skills.settings.registrySearchFailed", {
          reason: error instanceof Error ? error.message : String(error),
        }),
      );
    } finally {
      setRegistryLoading(false);
    }
  };

  const handleRequestRemoteInstall = async (source: string, overwrite = false): Promise<void> => {
    setActionError(null);
    setRegistryResolvingSource(source);
    try {
      const resolved = await onResolveRemote(source);
      setPendingRemotePreview({
        source: resolved.source,
        url: resolved.url,
        overwrite,
        skills: resolved.skills,
      });
    } catch (error) {
      setActionError(
        t("skills.settings.registryInstallFailed", {
          reason: error instanceof Error ? error.message : String(error),
        }),
      );
    } finally {
      setRegistryResolvingSource(null);
    }
  };

  const handleConfirmRemoteInstall = async (): Promise<void> => {
    if (pendingRemotePreview === null) return;
    const { source, overwrite } = pendingRemotePreview;
    setPendingRemotePreview(null);
    setActionError(null);
    setRegistryInstallingSource(source);
    try {
      const res = await onInstallRemote(source, overwrite);
      if (res.imported.length > 0) {
        toast.success(t("skills.settings.registryInstallDone", { names: res.imported.join(", ") }));
      } else if (res.skipped.length > 0) {
        toast(t("skills.settings.registryInstallSkipped", { names: res.skipped.join(", ") }));
      } else if (res.failed.length > 0) {
        const first = res.failed[0];
        setActionError(t("skills.settings.registryInstallFailed", { reason: first?.reason ?? "unknown" }));
      }
    } catch (error) {
      setActionError(
        t("skills.settings.registryInstallFailed", {
          reason: error instanceof Error ? error.message : String(error),
        }),
      );
    } finally {
      setRegistryInstallingSource(null);
    }
  };

  return (
    <section
      aria-label={t("skills.settings.title")}
      className={cn(
        "flex flex-col gap-5 rounded-xl transition-colors",
        draggingFiles && "ring-2 ring-primary/50 ring-offset-4 ring-offset-background",
      )}
      onDragEnter={handleDragEnter}
      onDragOver={handleDragOver}
      onDragLeave={handleDragLeave}
      onDrop={handleDrop}
    >
      <p className="text-sm text-muted-foreground">{t("skills.settings.subtitle")}</p>

      {draggingFiles ? (
        <Alert className="border-primary/40 bg-primary/5">
          <Upload aria-hidden="true" className="text-primary" />
          <AlertDescription className="text-xs font-medium text-foreground">
            {t("skills.settings.dropHint")}
          </AlertDescription>
        </Alert>
      ) : null}

      {/* Top segmented tab bar & actions */}
      <div className="flex flex-wrap items-center justify-between gap-2">
        <Tabs
          value={tab}
          onValueChange={(next) => {
            if (next === "installed" || next === "discover" || next === "registry") setTab(next);
          }}
        >
          <TabsList aria-label={t("skills.settings.title")}>
            <TabsTrigger value="installed">
              {t("skills.settings.tabInstalled", { count: state.skills.length })}
            </TabsTrigger>
            <TabsTrigger value="discover">
              {t("skills.settings.tabDiscover", { count: state.externalCandidates.length })}
            </TabsTrigger>
            <TabsTrigger value="registry">{t("skills.settings.tabRegistry")}</TabsTrigger>
          </TabsList>
        </Tabs>

        <div className="flex flex-wrap items-center gap-2">
          {tab === "installed" ? (
            <>
              {renderLocalImportMenu(state.skills.length === 0 ? "outline" : "default")}
              <Tooltip>
                <TooltipTrigger
                  render={
                    <Button
                      type="button"
                      variant="outline"
                      size="sm"
                      disabled={!connected}
                      onClick={() => void handleAddDir()}
                    />
                  }
                >
                  <FolderPlus className="size-3.5" />
                  {t("skills.settings.addDir")}
                </TooltipTrigger>
                <TooltipContent className="max-w-xs">{t("skills.settings.addDirTooltip")}</TooltipContent>
              </Tooltip>
            </>
          ) : tab === "discover" && dedupedUnimportedDirs.length > 0 ? (
            <Button
              type="button"
              size="sm"
              disabled={!connected || importingAll}
              onClick={() => void handleImportAllUnimported()}
            >
              <Download className="size-3.5" />
              {t("skills.settings.importAll", { count: dedupedUnimportedDirs.length })}
            </Button>
          ) : null}
          <Button
            type="button"
            variant="outline"
            size="sm"
            disabled={!connected || refreshing}
            onClick={() => void handleRefresh()}
          >
            <RefreshCw className={cn("size-3.5", refreshingSlow && "animate-spin")} />
            {t("skills.settings.refresh")}
          </Button>
        </div>
      </div>

      {actionError !== null ? <RowError>{actionError}</RowError> : null}

      {/* Search bar using official InputGroup (hidden on online registry tab which has its own query form) */}
      {tab !== "registry" ? (
        <InputGroup className="h-8">
          <InputGroupAddon align="inline-start" className="pr-0 text-muted-foreground">
            <Search className="size-3.5" />
          </InputGroupAddon>
          <InputGroupInput
            value={query}
            onChange={(e) => setQuery(e.target.value)}
            onKeyDown={(e) => {
              if (e.nativeEvent.isComposing || e.keyCode === 229) return;
              if (e.key === "Escape" && query !== "") {
                e.preventDefault();
                e.stopPropagation();
                setQuery("");
              }
            }}
            placeholder={t("skills.settings.searchPlaceholder")}
            aria-label={t("skills.settings.searchPlaceholder")}
            className="h-8 text-sm"
          />
          {query !== "" ? (
            <InputGroupAddon align="inline-end" className="pr-1">
              <InputGroupButton
                size="icon-xs"
                aria-label={t("skills.settings.clearSearch")}
                onClick={() => setQuery("")}
              >
                <X />
              </InputGroupButton>
            </InputGroupAddon>
          ) : null}
        </InputGroup>
      ) : null}

      {/* TAB 1: Installed & Active Skills */}
      {tab === "installed" ? (
        <>
          {state.projectTrust !== null && state.projectTrust.projectId !== null ? (
            <TrustBanner
              trusted={state.projectTrust.trusted}
              message={
                state.projectTrust.trusted
                  ? t("skills.settings.trustedBanner", { count: state.projectTrust.count })
                  : t("skills.settings.untrustedBanner", { count: state.projectTrust.count })
              }
              digest={state.projectTrust.digest}
              actionLabel={
                state.projectTrust.trusted ? t("skills.settings.revokeTrust") : t("skills.settings.trustProject")
              }
              actionDisabled={!connected}
              busy={trustBusy}
              onAction={() => void handleTrustToggle()}
            />
          ) : null}

          {state.diagnostics.length > 0 ? (
            <Alert variant="destructive">
              <AlertTriangle aria-hidden="true" />
              <AlertDescription className="flex flex-col gap-1">
                <span className="font-medium">
                  {t("skills.settings.diagnosticsTitle", { count: state.diagnostics.length })}
                </span>
                {state.diagnostics.slice(0, 8).map((diag) => (
                  <div key={`${diag.filePath}:${diag.message}`} className="font-mono text-xs opacity-90">
                    {diag.filePath}: {diag.message}
                  </div>
                ))}
              </AlertDescription>
            </Alert>
          ) : null}

          {state.skills.length === 0 ? (
            <Empty className="border border-dashed bg-card/40">
              <EmptyHeader>
                <EmptyMedia variant="icon">
                  <Sparkles />
                </EmptyMedia>
                <EmptyTitle>{t("skills.settings.emptyTitle")}</EmptyTitle>
                <EmptyDescription>{t("skills.settings.empty")}</EmptyDescription>
              </EmptyHeader>
              <EmptyContent className="flex flex-row flex-wrap items-center justify-center gap-2">
                {renderLocalImportMenu("default")}
                {state.externalCandidates.length > 0 ? (
                  <Button type="button" size="sm" variant="secondary" onClick={() => setTab("discover")}>
                    <span>{t("skills.settings.emptyDiscoverCta", { count: state.externalCandidates.length })}</span>
                    <ArrowRight className="size-3.5" />
                  </Button>
                ) : null}
              </EmptyContent>
            </Empty>
          ) : filteredSkills.length === 0 ? (
            <Empty className="border border-dashed">
              <EmptyHeader>
                <EmptyDescription>{t("skills.settings.noMatch")}</EmptyDescription>
              </EmptyHeader>
            </Empty>
          ) : (
            <div className="flex flex-col gap-5">
              {SOURCE_GROUPS.map((group) => {
                const list = filteredSkills.filter((skill) => group.kinds.includes(skill.source));
                if (list.length === 0) return null;
                return (
                  <SettingGroup
                    key={group.id}
                    title={t("skills.settings.groupTitle", { label: t(group.labelKey), count: list.length })}
                  >
                    <div className="divide-y divide-border">
                      {list.map((skill) => {
                        const inactive = skill.trusted === false || skill.shadowedBy !== undefined;
                        return (
                          <div
                            key={skill.key}
                            className={cn(
                              "flex items-center gap-4 px-4 py-3 transition-opacity",
                              inactive && "opacity-75",
                            )}
                          >
                            <div className="min-w-0 flex-1">
                              <div className="flex flex-wrap items-center gap-1.5">
                                <span className="font-mono text-sm font-medium text-foreground">/{skill.name}</span>
                                <Badge variant="outline" className="font-mono">
                                  {skill.sourceLabel}
                                </Badge>
                                {skill.disableModelInvocation ? (
                                  <Badge variant="secondary">{t("skills.settings.manualOnly")}</Badge>
                                ) : null}
                                {skill.trusted === false ? (
                                  <Badge variant="destructive">{t("skills.settings.untrustedBadge")}</Badge>
                                ) : null}
                                {skill.shadowedBy !== undefined ? (
                                  <Badge variant="warning">
                                    {t("skills.settings.shadowed", { by: skill.shadowedBy })}
                                  </Badge>
                                ) : null}
                              </div>
                              <Tooltip disabled={skill.description === ""}>
                                <TooltipTrigger
                                  render={
                                    <p className="mt-1 line-clamp-2 text-xs leading-relaxed text-muted-foreground" />
                                  }
                                >
                                  {skill.shortDescription ?? skill.description}
                                </TooltipTrigger>
                                <TooltipContent className="max-w-sm">{skill.description}</TooltipContent>
                              </Tooltip>
                            </div>
                            <div className="flex shrink-0 items-center gap-1.5">
                              <IconActionButton
                                tooltip={t("skills.settings.previewSkill")}
                                size="icon-xs"
                                disabled={!connected}
                                onClick={() => void handleOpenPreview(skill)}
                              >
                                <Eye className="size-3.5 text-muted-foreground" />
                              </IconActionButton>
                              <IconActionButton
                                tooltip={t("skills.settings.openFolder")}
                                size="icon-xs"
                                onClick={() => onOpenFolder(skill.filePath)}
                              >
                                <FolderOpen className="size-3.5 text-muted-foreground" />
                              </IconActionButton>
                              {skill.managed === true ? (
                                <IconActionButton
                                  tooltip={t("skills.settings.removeSkill")}
                                  size="icon-xs"
                                  className="text-muted-foreground hover:text-destructive"
                                  disabled={!connected || busyKey === skill.key}
                                  onClick={() => setRemoveSkillTarget(skill)}
                                >
                                  <Trash2 className="size-3.5" />
                                </IconActionButton>
                              ) : null}
                              <Switch
                                aria-label={skill.name}
                                checked={skill.trusted === false ? false : skill.enabled}
                                disabled={!connected || skill.trusted === false || busyKey === skill.key}
                                onCheckedChange={(checked) => void handleToggle(skill, checked)}
                              />
                            </div>
                          </div>
                        );
                      })}
                    </div>
                  </SettingGroup>
                );
              })}
            </div>
          )}

          {/* Collapsible Active Scan Roots */}
          {state.roots.length > 0 ? (
            <SettingGroup>
              <Accordion>
                <AccordionItem value="scan-roots">
                  <AccordionTrigger className="items-center gap-3 rounded-none px-4 py-3 hover:bg-muted/40 hover:no-underline">
                    <div className="min-w-0 flex-1">
                      <div className="text-sm font-medium text-foreground">{t("skills.settings.rootsTitle")}</div>
                      <div className="mt-0.5 text-xs font-normal text-muted-foreground">
                        {t("skills.settings.rootsHint", { count: state.roots.length })}
                      </div>
                    </div>
                  </AccordionTrigger>
                  <AccordionContent className="divide-y divide-border border-t border-border pb-0">
                    {state.roots.map((root) => {
                      const isExtra = root.source === "extra";
                      return (
                        <div key={`${root.source}:${root.dir}`} className="flex items-center gap-2.5 px-4 py-2 text-xs">
                          <span
                            className={
                              root.exists
                                ? "size-1.5 shrink-0 rounded-full bg-success"
                                : "size-1.5 shrink-0 rounded-full bg-muted-foreground/40"
                            }
                          />
                          <Tooltip>
                            <TooltipTrigger
                              render={<span className="min-w-0 flex-1 truncate font-mono text-muted-foreground" />}
                            >
                              {root.dir}
                            </TooltipTrigger>
                            <TooltipContent className="max-w-md font-mono break-all">{root.dir}</TooltipContent>
                          </Tooltip>
                          <Badge variant="outline" className="shrink-0">
                            {root.label}
                          </Badge>
                          {root.exists ? (
                            <IconActionButton
                              tooltip={t("skills.settings.openFolder")}
                              size="icon-xs"
                              onClick={() => onOpenFolder(root.dir)}
                            >
                              <FolderOpen className="size-3.5 text-muted-foreground" />
                            </IconActionButton>
                          ) : null}
                          {isExtra ? (
                            <IconActionButton
                              tooltip={t("skills.settings.removeDir")}
                              size="icon-xs"
                              className="text-muted-foreground hover:text-destructive"
                              disabled={!connected}
                              onClick={() => setRemoveDirTarget(root.dir)}
                            >
                              <Trash2 className="size-3.5" />
                            </IconActionButton>
                          ) : null}
                        </div>
                      );
                    })}
                  </AccordionContent>
                </AccordionItem>
              </Accordion>
            </SettingGroup>
          ) : null}
        </>
      ) : tab === "discover" ? (
        /* TAB 2: Discover External Tool Skills (Read-only, Opt-in Import) */
        <div className="flex flex-col gap-4">
          <Alert>
            <Info aria-hidden="true" className="text-muted-foreground" />
            <AlertDescription className="text-xs leading-relaxed">{t("skills.settings.discoverHint")}</AlertDescription>
          </Alert>

          {activeExternalRoots.length > 1 ? (
            <div className="flex flex-wrap items-center gap-1.5">
              <ToggleGroup
                variant="outline"
                size="sm"
                spacing={0}
                value={[effectiveSourceFilter]}
                onValueChange={(value) => {
                  const next = value[0];
                  if (next !== undefined) setSourceFilter(next);
                }}
              >
                <ToggleGroupItem value="all">
                  {t("skills.settings.filterAllSources", { count: state.externalCandidates.length })}
                </ToggleGroupItem>
                {activeExternalRoots.map((root) => (
                  <ToggleGroupItem key={root.id} value={root.id} className="font-mono text-xs">
                    {t("skills.settings.sourceChip", {
                      label: root.label.replace(/^~\//, "").replace(/\/skills$/, ""),
                      count: root.skillCount,
                    })}
                  </ToggleGroupItem>
                ))}
              </ToggleGroup>
            </div>
          ) : null}

          {state.externalCandidates.length === 0 ? (
            <Empty className="border border-dashed">
              <EmptyHeader>
                <EmptyDescription>{t("skills.settings.discoverEmpty")}</EmptyDescription>
              </EmptyHeader>
            </Empty>
          ) : filteredCandidates.length === 0 ? (
            <Empty className="border border-dashed">
              <EmptyHeader>
                <EmptyDescription>{t("skills.settings.noMatch")}</EmptyDescription>
              </EmptyHeader>
            </Empty>
          ) : (
            <SettingGroup title={t("skills.settings.discoverListTitle", { count: filteredCandidates.length })}>
              <div className="divide-y divide-border">
                {filteredCandidates.map((cand) => {
                  const isBusy = busyKey === cand.id || importingAll;
                  return (
                    <div key={cand.id} className="flex items-center gap-4 px-4 py-3">
                      <div className="min-w-0 flex-1">
                        <div className="flex flex-wrap items-center gap-1.5">
                          <span className="font-mono text-sm font-medium text-foreground">/{cand.name}</span>
                          {cand.origins.map((origin) => (
                            <Badge key={origin.rootId} variant="outline" className="font-mono">
                              {origin.sourceLabel}
                            </Badge>
                          ))}
                          {cand.companionFileCount > 0 ? (
                            <Badge variant="secondary">
                              {t("skills.settings.companionCount", { count: cand.companionFileCount })}
                            </Badge>
                          ) : null}
                        </div>
                        <Tooltip disabled={cand.description === ""}>
                          <TooltipTrigger
                            render={<p className="mt-1 line-clamp-2 text-xs leading-relaxed text-muted-foreground" />}
                          >
                            {cand.shortDescription ?? cand.description}
                          </TooltipTrigger>
                          <TooltipContent className="max-w-sm">{cand.description}</TooltipContent>
                        </Tooltip>
                      </div>

                      <div className="flex shrink-0 items-center gap-1.5">
                        <IconActionButton
                          tooltip={t("skills.settings.openFolder")}
                          size="icon-xs"
                          onClick={() => onOpenFolder(cand.filePath)}
                        >
                          <FolderOpen className="size-3.5 text-muted-foreground" />
                        </IconActionButton>
                        {cand.importStatus === "imported" ? (
                          <Badge variant="success">
                            <Check className="size-3" />
                            {t("skills.settings.statusImported")}
                          </Badge>
                        ) : cand.importStatus === "update_available" ? (
                          <Button
                            type="button"
                            size="xs"
                            variant="outline"
                            disabled={!connected || isBusy}
                            onClick={() => void handleImportOne(cand, true)}
                          >
                            <Download className="size-3" />
                            {t("skills.settings.reimportUpdate")}
                          </Button>
                        ) : (
                          <Button
                            type="button"
                            size="xs"
                            disabled={!connected || isBusy}
                            onClick={() => void handleImportOne(cand, false)}
                          >
                            <Download className="size-3" />
                            {t("skills.settings.importAction")}
                          </Button>
                        )}
                      </div>
                    </div>
                  );
                })}
              </div>
            </SettingGroup>
          )}
        </div>
      ) : (
        /* TAB 3: Online Registry (`skills.sh`) */
        <div className="flex flex-col gap-4">
          <Alert>
            <Globe aria-hidden="true" className="text-muted-foreground" />
            <AlertDescription className="text-xs leading-relaxed">{t("skills.settings.registryHint")}</AlertDescription>
          </Alert>
          <form
            className="flex flex-wrap items-center gap-2"
            onSubmit={(e) => {
              e.preventDefault();
              void handleSearchRegistry();
            }}
          >
            <InputGroup className="h-8 min-w-60 flex-1">
              <InputGroupAddon align="inline-start" className="pr-0 text-muted-foreground">
                <Globe className="size-3.5" aria-hidden="true" />
              </InputGroupAddon>
              <InputGroupInput
                value={registryQuery}
                onChange={(e) => setRegistryQuery(e.target.value)}
                placeholder={t("skills.settings.registryPlaceholder")}
                aria-label={t("skills.settings.registryPlaceholder")}
                disabled={!connected}
                className="h-8 text-sm"
              />
              {registryQuery !== "" ? (
                <InputGroupAddon align="inline-end" className="pr-1">
                  <InputGroupButton
                    type="button"
                    size="icon-xs"
                    aria-label={t("skills.settings.clearSearch")}
                    onClick={() => {
                      setRegistryQuery("");
                      setRegistryHits([]);
                      setRegistrySearched(false);
                    }}
                  >
                    <X className="size-3" />
                  </InputGroupButton>
                </InputGroupAddon>
              ) : null}
            </InputGroup>
            <Button type="submit" size="sm" disabled={!connected || registryLoading || registryQuery.trim() === ""}>
              <Search className="size-3.5" aria-hidden="true" />
              {registryLoading ? t("skills.settings.registrySearching") : t("skills.settings.registrySearchAction")}
            </Button>
            {registryQuery.includes("/") ? (
              <Button
                type="button"
                size="sm"
                variant="outline"
                disabled={!connected || registryInstallingSource !== null || registryResolvingSource !== null}
                onClick={() => void handleRequestRemoteInstall(registryQuery.trim())}
              >
                <Download className="size-3.5" aria-hidden="true" />
                {registryResolvingSource === registryQuery.trim()
                  ? t("skills.settings.registryResolving")
                  : t("skills.settings.registryDirectInstall")}
              </Button>
            ) : null}
          </form>

          {registryHits.length === 0 ? (
            <Empty>
              <EmptyHeader>
                <EmptyMedia variant="icon">
                  <Globe className="size-5" />
                </EmptyMedia>
                <EmptyTitle>
                  {registrySearched ? t("skills.settings.registryNoResults") : t("skills.settings.tabRegistry")}
                </EmptyTitle>
                <EmptyDescription>{t("skills.settings.registryEmpty")}</EmptyDescription>
              </EmptyHeader>
            </Empty>
          ) : (
            <SettingGroup title={`${t("skills.settings.tabRegistry")} (${registryHits.length})`}>
              <div className="flex flex-col divide-y divide-border">
                {registryHits.map((hit) => {
                  const isResolving = registryResolvingSource === hit.source;
                  const isInstalling = registryInstallingSource === hit.source;
                  const alreadyInstalled = state.skills.some((s) => s.name === hit.name && s.managed === true);
                  return (
                    <div key={hit.source} className="flex items-center justify-between gap-3 py-2.5">
                      <div className="min-w-0 flex-1">
                        <div className="flex flex-wrap items-center gap-1.5">
                          <span className="truncate font-mono text-sm font-medium">/{hit.name}</span>
                          {hit.installs !== undefined ? (
                            <Badge variant="secondary" className="text-xs font-normal">
                              {t("skills.settings.registryInstalls", { count: hit.installs })}
                            </Badge>
                          ) : null}
                          {alreadyInstalled ? (
                            <Badge variant="outline" className="text-xs font-normal">
                              {t("skills.settings.statusImported")}
                            </Badge>
                          ) : null}
                        </div>
                        <p className="truncate font-mono text-xs text-muted-foreground">{hit.source}</p>
                      </div>
                      <div className="flex shrink-0 items-center gap-1.5">
                        {hit.url !== undefined ? (
                          <IconActionButton
                            tooltip={t("skills.settings.registryOpenUrl")}
                            size="icon-xs"
                            onClick={() => onOpenExternal(hit.url as string)}
                          >
                            <ExternalLink className="size-3.5" aria-hidden="true" />
                          </IconActionButton>
                        ) : null}
                        <Button
                          type="button"
                          size="xs"
                          variant={alreadyInstalled ? "outline" : "default"}
                          disabled={!connected || registryInstallingSource !== null || registryResolvingSource !== null}
                          onClick={() => void handleRequestRemoteInstall(hit.source, alreadyInstalled)}
                        >
                          <Download className="size-3" aria-hidden="true" />
                          {isResolving
                            ? t("skills.settings.registryResolving")
                            : isInstalling
                              ? t("skills.settings.registryInstalling")
                              : alreadyInstalled
                                ? t("skills.settings.reimportUpdate")
                                : t("skills.settings.registryInstallAction")}
                        </Button>
                      </div>
                    </div>
                  );
                })}
              </div>
            </SettingGroup>
          )}
        </div>
      )}

      <AlertDialog
        open={pendingConflict !== null}
        onOpenChange={(open) => {
          if (!open && !importingLocal) setPendingConflict(null);
        }}
      >
        <AlertDialogContent>
          <AlertDialogHeader>
            <AlertDialogTitle>{t("skills.settings.conflictTitle")}</AlertDialogTitle>
            <AlertDialogDescription>
              {pendingConflict !== null
                ? pendingConflict.imported.length > 0
                  ? t("skills.settings.conflictDescriptionPartial", {
                      imported: pendingConflict.imported.length,
                      skipped: pendingConflict.skipped.length,
                    })
                  : t("skills.settings.conflictDescriptionAll", { count: pendingConflict.skipped.length })
                : null}
            </AlertDialogDescription>
          </AlertDialogHeader>
          {pendingConflict !== null ? (
            <div className="flex max-h-36 flex-wrap gap-1.5 overflow-y-auto">
              {pendingConflict.skipped.map((skillName) => (
                <Badge key={skillName} variant="outline" className="font-mono">
                  /{skillName}
                </Badge>
              ))}
            </div>
          ) : null}
          <AlertDialogFooter>
            <AlertDialogCancel disabled={importingLocal}>{t("skills.settings.conflictKeep")}</AlertDialogCancel>
            <AlertDialogAction
              variant="destructive"
              disabled={importingLocal}
              onClick={() => void handleConfirmOverwrite()}
            >
              {t("skills.settings.conflictOverwrite")}
            </AlertDialogAction>
          </AlertDialogFooter>
        </AlertDialogContent>
      </AlertDialog>

      <Dialog
        open={previewName !== null}
        onOpenChange={(open) => {
          if (!open) {
            previewGenRef.current += 1;
            setPreviewName(null);
            setPreviewDetail(null);
            setPreviewLoading(false);
          }
        }}
      >
        <DialogContent
          showCloseButton
          closeLabel={t("skills.settings.previewClose")}
          className="flex max-h-[80vh] flex-col gap-3 overflow-hidden sm:max-w-2xl"
        >
          <DialogHeader className="shrink-0 pr-8">
            <DialogTitle className="font-mono text-base">/{previewName ?? ""}</DialogTitle>
            <DialogDescription className="truncate font-mono text-xs">
              {previewDetail !== null ? `${previewDetail.sourceLabel} · ${previewDetail.filePath}` : ""}
            </DialogDescription>
          </DialogHeader>
          {previewLoading ? (
            <p className="py-6 text-center text-xs text-muted-foreground">{t("skills.settings.previewLoading")}</p>
          ) : previewDetail !== null ? (
            <ScrollArea className="min-h-0 flex-1">
              <div className="flex flex-col gap-3 pr-2">
                {previewDetail.allowedTools !== undefined && previewDetail.allowedTools.length > 0 ? (
                  <p className="text-xs text-muted-foreground">
                    {t("skills.settings.previewAllowedTools", { tools: previewDetail.allowedTools.join(", ") })}
                  </p>
                ) : null}
                <CodeBlock size="sm">
                  <CodeBlockActions>
                    <CodeBlockCopyButton
                      value={previewDetail.body}
                      copyLabel={t("skills.settings.copyBody")}
                      copiedLabel={t("skills.settings.copied")}
                    />
                  </CodeBlockActions>
                  <CodeBlockContent wrap className="leading-relaxed">
                    {previewDetail.body}
                  </CodeBlockContent>
                </CodeBlock>
                {previewDetail.files.length > 0 ? (
                  <div className="flex flex-col gap-1.5">
                    <span className="text-xs font-medium text-muted-foreground">
                      {t("skills.settings.previewCompanions", { count: previewDetail.files.length })}
                    </span>
                    <div className="flex flex-wrap gap-1.5">
                      {previewDetail.files.map((rel) => (
                        <Badge key={rel} variant="outline" className="font-mono text-xs">
                          {rel}
                        </Badge>
                      ))}
                    </div>
                  </div>
                ) : null}
              </div>
            </ScrollArea>
          ) : null}
          <DialogFooter className="shrink-0">
            <Button type="button" variant="outline" size="sm" onClick={() => setPreviewName(null)}>
              {t("skills.settings.previewClose")}
            </Button>
          </DialogFooter>
        </DialogContent>
      </Dialog>
      <ConfirmDialog
        open={removeSkillTarget !== null}
        onOpenChange={(open) => {
          if (!open) setRemoveSkillTarget(null);
        }}
        title={t("skills.settings.removeSkillConfirmTitle")}
        description={t("skills.settings.removeSkillConfirmBody", { name: removeSkillTarget?.name ?? "" })}
        cancelLabel={t("skills.settings.confirmCancel")}
        confirmLabel={t("skills.settings.removeSkill")}
        confirmVariant="destructive"
        onConfirm={() => {
          if (removeSkillTarget === null) return;
          return handleRemove(removeSkillTarget);
        }}
      />

      <ConfirmDialog
        open={pendingRemotePreview !== null}
        onOpenChange={(open) => {
          if (!open) setPendingRemotePreview(null);
        }}
        title={t("skills.settings.registryConfirmTitle")}
        description={t("skills.settings.registryConfirmDesc", {
          url: pendingRemotePreview?.url ?? "",
          count: pendingRemotePreview?.skills.length ?? 0,
        })}
        cancelLabel={t("skills.settings.confirmCancel")}
        confirmLabel={t("skills.settings.registryConfirmButton")}
        onConfirm={handleConfirmRemoteInstall}
      >
        {pendingRemotePreview !== null && pendingRemotePreview.skills.length > 0 ? (
          <div className="flex max-h-48 flex-col gap-1.5 overflow-y-auto text-xs">
            {pendingRemotePreview.skills.map((skill) => (
              <div key={skill.name} className="rounded-md border border-border/70 px-2.5 py-1.5">
                <div className="font-mono font-medium">/{skill.name}</div>
                {skill.description !== "" ? (
                  <p className="line-clamp-2 text-muted-foreground">{skill.description}</p>
                ) : null}
              </div>
            ))}
          </div>
        ) : null}
      </ConfirmDialog>

      <ConfirmDialog
        open={removeDirTarget !== null}
        onOpenChange={(open) => {
          if (!open) setRemoveDirTarget(null);
        }}
        title={t("skills.settings.removeDirConfirmTitle")}
        description={t("skills.settings.removeDirConfirmBody", { dir: removeDirTarget ?? "" })}
        cancelLabel={t("skills.settings.confirmCancel")}
        confirmLabel={t("skills.settings.removeDir")}
        confirmVariant="destructive"
        onConfirm={() => {
          if (removeDirTarget === null) return;
          return handleRemoveDir(removeDirTarget);
        }}
      />
    </section>
  );
}
