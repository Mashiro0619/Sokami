// Settings page for `@sokami/desktop-skills`: manage Sokami-installed skills and explicitly import discovered external tool skills.

import type { Translate } from "@sokami/desktop-i18n";
import type {
  ExternalSkillCandidate,
  ExternalSkillRootInfo,
  ProjectSkillsTrustInfo,
  SkillDetail,
  SkillDiagnostic,
  SkillRootInfo,
  SkillSourceKind,
  SkillSummary,
} from "@sokami/host-skills/protocol";
import type { Source } from "@sokami/store";
import { Accordion, AccordionContent, AccordionItem, AccordionTrigger } from "@sokami/ui-desktop/components/accordion";
import { Alert, AlertAction, AlertDescription } from "@sokami/ui-desktop/components/alert";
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
import { toast } from "@sokami/ui-desktop/components/sonner";
import { Switch } from "@sokami/ui-desktop/components/switch";
import { Tabs, TabsList, TabsTrigger } from "@sokami/ui-desktop/components/tabs";
import { ToggleGroup, ToggleGroupItem } from "@sokami/ui-desktop/components/toggle-group";
import { Tooltip, TooltipContent, TooltipTrigger } from "@sokami/ui-desktop/components/tooltip";
import { SettingGroup } from "@sokami/ui-desktop/composed/setting-row";
import { cn } from "@sokami/ui-desktop/lib/utils";
import {
  AlertTriangle,
  ArrowRight,
  Check,
  ChevronDown,
  Download,
  Eye,
  FileArchive,
  FolderInput,
  FolderOpen,
  FolderPlus,
  Info,
  RefreshCw,
  Search,
  Sparkles,
  Trash2,
  Upload,
  X,
} from "lucide-react";
import { type DragEvent, useEffect, useRef, useState, useSyncExternalStore } from "react";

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
  readonly stateSource: Source<SkillsViewState>;
  readonly connectedSource: Source<boolean>;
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
  onGetSkill(name: string): Promise<SkillDetail>;
  onOpenFolder(path: string): void;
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
  stateSource,
  connectedSource,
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
}: SkillsSettingsProps) {
  const state = useSyncExternalStore(stateSource.subscribe, stateSource.getSnapshot);
  const connected = useSyncExternalStore(connectedSource.subscribe, connectedSource.getSnapshot);

  const [tab, setTab] = useState<"installed" | "discover">("installed");
  const [query, setQuery] = useState("");
  const [sourceFilter, setSourceFilter] = useState<string>("all");
  const [busyKey, setBusyKey] = useState<string | null>(null);
  const [importingAll, setImportingAll] = useState(false);
  const [importingLocal, setImportingLocal] = useState(false);
  const [pendingConflict, setPendingConflict] = useState<PendingLocalConflict | null>(null);
  const [draggingFiles, setDraggingFiles] = useState(false);
  const dragDepthRef = useRef(0);
  const [refreshing, setRefreshing] = useState(false);
  const [trustBusy, setTrustBusy] = useState(false);
  const [previewName, setPreviewName] = useState<string | null>(null);
  const [previewLoading, setPreviewLoading] = useState(false);
  const [previewDetail, setPreviewDetail] = useState<SkillDetail | null>(null);
  const previewGenRef = useRef(0);

  const handleOpenPreview = async (skill: SkillSummary): Promise<void> => {
    const gen = ++previewGenRef.current;
    setPreviewName(skill.name);
    setPreviewDetail(null);
    setPreviewLoading(true);
    try {
      const detail = await onGetSkill(skill.name);
      if (previewGenRef.current !== gen) return;
      setPreviewDetail(detail);
    } catch (error) {
      if (previewGenRef.current !== gen) return;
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
    setBusyKey(skill.key);
    try {
      await onToggleSkill(skill.key, checked);
    } catch {
      toast(t("skills.settings.toggleFailed"));
    } finally {
      setBusyKey(null);
    }
  };

  const handleRemove = async (skill: SkillSummary): Promise<void> => {
    setBusyKey(skill.key);
    try {
      await onRemoveSkill(skill.name);
      toast(t("skills.settings.removeDone", { name: skill.name }));
    } catch {
      toast(t("skills.settings.actionFailed"));
    } finally {
      setBusyKey(null);
    }
  };

  const handleImportOne = async (cand: ExternalSkillCandidate, overwrite: boolean): Promise<void> => {
    setBusyKey(cand.id);
    try {
      const res = await onImportSkills([cand.sourceBaseDir], overwrite);
      if (res.imported.length > 0) {
        toast(t("skills.settings.importDoneOne", { name: cand.name }));
      } else {
        toast(t("skills.settings.importSkipped", { name: cand.name }));
      }
    } catch {
      toast(t("skills.settings.actionFailed"));
    } finally {
      setBusyKey(null);
    }
  };

  const handleImportAllUnimported = async (): Promise<void> => {
    if (dedupedUnimportedDirs.length === 0) return;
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
      toast(t("skills.settings.actionFailed"));
    } finally {
      setImportingAll(false);
    }
  };

  const runLocalImport = async (paths: string[]): Promise<void> => {
    if (paths.length === 0) return;
    setImportingLocal(true);
    try {
      const res = await onImportLocalSkills(paths, false);
      if (res.skipped.length > 0) {
        setPendingConflict({ paths, imported: res.imported, skipped: res.skipped });
      } else if (res.imported.length === 1 && res.imported[0] !== undefined) {
        toast(t("skills.settings.importDoneOne", { name: res.imported[0] }));
      } else if (res.imported.length > 1) {
        toast(t("skills.settings.localImportDoneMany", { count: res.imported.length }));
      }
    } catch (error) {
      const reason = error instanceof Error && error.message.trim() !== "" ? error.message.trim() : null;
      toast(reason !== null ? t("skills.settings.localImportFailed", { reason }) : t("skills.settings.actionFailed"));
    } finally {
      setImportingLocal(false);
    }
  };

  const handleImportLocalFolder = async (): Promise<void> => {
    try {
      const picked = await onPickLocalSkillFolder();
      if (picked === null) return;
      await runLocalImport([picked]);
    } catch {
      toast(t("skills.settings.actionFailed"));
    }
  };

  const handleImportLocalFiles = async (): Promise<void> => {
    try {
      const picked = await onPickLocalSkillFiles();
      if (picked.length === 0) return;
      await runLocalImport(picked);
    } catch {
      toast(t("skills.settings.actionFailed"));
    }
  };

  const handleConfirmOverwrite = async (): Promise<void> => {
    if (pendingConflict === null) return;
    const conflict = pendingConflict;
    setImportingLocal(true);
    try {
      const res = await onImportLocalSkills(conflict.paths, true);
      setPendingConflict(null);
      if (res.imported.length === 1 && res.imported[0] !== undefined) {
        toast(t("skills.settings.localOverwriteDoneOne", { name: res.imported[0] }));
      } else {
        toast(t("skills.settings.localOverwriteDoneMany", { count: res.imported.length }));
      }
    } catch (error) {
      const reason = error instanceof Error && error.message.trim() !== "" ? error.message.trim() : null;
      toast(reason !== null ? t("skills.settings.localImportFailed", { reason }) : t("skills.settings.actionFailed"));
    } finally {
      setImportingLocal(false);
    }
  };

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
    setRefreshing(true);
    try {
      await onRefresh();
    } catch {
      toast(t("skills.settings.actionFailed"));
    } finally {
      setRefreshing(false);
    }
  };

  const handleAddDir = async (): Promise<void> => {
    try {
      await onAddExtraDir();
    } catch {
      toast(t("skills.settings.actionFailed"));
    }
  };

  const handleRemoveDir = async (dir: string): Promise<void> => {
    try {
      await onRemoveExtraDir(dir);
    } catch {
      toast(t("skills.settings.actionFailed"));
    }
  };

  const handleTrustToggle = async (): Promise<void> => {
    const trust = state.projectTrust;
    if (trust === null || trust.projectId === null) return;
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
      toast(t("skills.settings.actionFailed"));
    } finally {
      setTrustBusy(false);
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
            if (next === "installed" || next === "discover") setTab(next);
          }}
        >
          <TabsList aria-label={t("skills.settings.title")}>
            <TabsTrigger value="installed">
              {t("skills.settings.tabInstalled", { count: state.skills.length })}
            </TabsTrigger>
            <TabsTrigger value="discover">
              {t("skills.settings.tabDiscover", { count: state.externalCandidates.length })}
            </TabsTrigger>
          </TabsList>
        </Tabs>

        <div className="flex flex-wrap items-center gap-2">
          {tab === "installed" ? (
            <>
              {renderLocalImportMenu("default")}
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
          ) : dedupedUnimportedDirs.length > 0 ? (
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
            <RefreshCw className={cn("size-3.5", refreshing && "animate-spin")} />
            {t("skills.settings.refresh")}
          </Button>
        </div>
      </div>

      {/* Search bar using official InputGroup */}
      <InputGroup className="h-8">
        <InputGroupAddon align="inline-start" className="pr-0 text-muted-foreground">
          <Search className="size-3.5" />
        </InputGroupAddon>
        <InputGroupInput
          value={query}
          onChange={(e) => setQuery(e.target.value)}
          placeholder={t("skills.settings.searchPlaceholder")}
          aria-label={t("skills.settings.searchPlaceholder")}
          className="h-8 text-sm"
        />
        {query !== "" ? (
          <InputGroupAddon align="inline-end" className="pr-1">
            <InputGroupButton size="icon-xs" aria-label={t("skills.settings.clearSearch")} onClick={() => setQuery("")}>
              <X />
            </InputGroupButton>
          </InputGroupAddon>
        ) : null}
      </InputGroup>

      {/* TAB 1: Installed & Active Skills */}
      {tab === "installed" ? (
        <>
          {state.projectTrust !== null && state.projectTrust.projectId !== null ? (
            <Alert
              variant={state.projectTrust.trusted ? "default" : "warning"}
              className="has-data-[slot=alert-action]:pr-30"
            >
              <AlertTriangle aria-hidden="true" />
              <AlertDescription className="text-xs">
                {state.projectTrust.trusted
                  ? t("skills.settings.trustedBanner", { count: state.projectTrust.count })
                  : t("skills.settings.untrustedBanner", { count: state.projectTrust.count })}
              </AlertDescription>
              <AlertAction>
                <Button
                  type="button"
                  size="xs"
                  variant={state.projectTrust.trusted ? "outline" : "default"}
                  disabled={!connected || trustBusy}
                  onClick={() => void handleTrustToggle()}
                >
                  {state.projectTrust.trusted ? t("skills.settings.revokeTrust") : t("skills.settings.trustProject")}
                </Button>
              </AlertAction>
            </Alert>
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
                              <Tooltip>
                                <TooltipTrigger
                                  render={
                                    <Button
                                      type="button"
                                      variant="ghost"
                                      size="icon-xs"
                                      aria-label={t("skills.settings.previewSkill")}
                                      disabled={!connected}
                                      onClick={() => void handleOpenPreview(skill)}
                                    />
                                  }
                                >
                                  <Eye className="size-3.5 text-muted-foreground" />
                                </TooltipTrigger>
                                <TooltipContent>{t("skills.settings.previewSkill")}</TooltipContent>
                              </Tooltip>
                              <Tooltip>
                                <TooltipTrigger
                                  render={
                                    <Button
                                      type="button"
                                      variant="ghost"
                                      size="icon-xs"
                                      aria-label={t("skills.settings.openFolder")}
                                      onClick={() => onOpenFolder(skill.filePath)}
                                    />
                                  }
                                >
                                  <FolderOpen className="size-3.5 text-muted-foreground" />
                                </TooltipTrigger>
                                <TooltipContent>{t("skills.settings.openFolder")}</TooltipContent>
                              </Tooltip>
                              {skill.managed === true ? (
                                <Tooltip>
                                  <TooltipTrigger
                                    render={
                                      <Button
                                        type="button"
                                        variant="ghost"
                                        size="icon-xs"
                                        className="text-muted-foreground hover:text-destructive"
                                        aria-label={t("skills.settings.removeSkill")}
                                        disabled={!connected || busyKey === skill.key}
                                        onClick={() => void handleRemove(skill)}
                                      />
                                    }
                                  >
                                    <Trash2 className="size-3.5" />
                                  </TooltipTrigger>
                                  <TooltipContent>{t("skills.settings.removeSkill")}</TooltipContent>
                                </Tooltip>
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
                            <Tooltip>
                              <TooltipTrigger
                                render={
                                  <Button
                                    type="button"
                                    variant="ghost"
                                    size="icon-xs"
                                    aria-label={t("skills.settings.openFolder")}
                                    onClick={() => onOpenFolder(root.dir)}
                                  />
                                }
                              >
                                <FolderOpen className="size-3.5 text-muted-foreground" />
                              </TooltipTrigger>
                              <TooltipContent>{t("skills.settings.openFolder")}</TooltipContent>
                            </Tooltip>
                          ) : null}
                          {isExtra ? (
                            <Tooltip>
                              <TooltipTrigger
                                render={
                                  <Button
                                    type="button"
                                    variant="ghost"
                                    size="icon-xs"
                                    className="text-muted-foreground hover:text-destructive"
                                    disabled={!connected}
                                    aria-label={t("skills.settings.removeDir")}
                                    onClick={() => void handleRemoveDir(root.dir)}
                                  />
                                }
                              >
                                <Trash2 className="size-3.5" />
                              </TooltipTrigger>
                              <TooltipContent>{t("skills.settings.removeDir")}</TooltipContent>
                            </Tooltip>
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
      ) : (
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
                        <Tooltip>
                          <TooltipTrigger
                            render={
                              <Button
                                type="button"
                                variant="ghost"
                                size="icon-xs"
                                aria-label={t("skills.settings.openFolder")}
                                onClick={() => onOpenFolder(cand.filePath)}
                              />
                            }
                          >
                            <FolderOpen className="size-3.5 text-muted-foreground" />
                          </TooltipTrigger>
                          <TooltipContent>{t("skills.settings.openFolder")}</TooltipContent>
                        </Tooltip>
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
            <AlertDialogAction disabled={importingLocal} onClick={() => void handleConfirmOverwrite()}>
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
        <DialogContent className="flex max-h-[80vh] max-w-2xl flex-col gap-3">
          <DialogHeader>
            <DialogTitle className="font-mono text-base">/{previewName ?? ""}</DialogTitle>
            <DialogDescription className="truncate font-mono text-xs">
              {previewDetail !== null ? `${previewDetail.sourceLabel} · ${previewDetail.filePath}` : ""}
            </DialogDescription>
          </DialogHeader>
          {previewLoading ? (
            <p className="py-6 text-center text-xs text-muted-foreground">{t("skills.settings.previewLoading")}</p>
          ) : previewDetail !== null ? (
            <div className="flex min-h-0 flex-1 flex-col gap-3 overflow-y-auto pr-1">
              {previewDetail.allowedTools !== undefined && previewDetail.allowedTools.length > 0 ? (
                <p className="text-xs text-muted-foreground">
                  {t("skills.settings.previewAllowedTools", { tools: previewDetail.allowedTools.join(", ") })}
                </p>
              ) : null}
              <pre className="rounded-md border border-border bg-muted/40 p-3 font-mono text-xs leading-relaxed whitespace-pre-wrap break-words text-foreground">
                {previewDetail.body}
              </pre>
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
          ) : null}
          <DialogFooter>
            <Button type="button" variant="outline" size="sm" onClick={() => setPreviewName(null)}>
              {t("skills.settings.previewClose")}
            </Button>
          </DialogFooter>
        </DialogContent>
      </Dialog>
    </section>
  );
}
