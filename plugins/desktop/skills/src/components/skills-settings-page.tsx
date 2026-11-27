// Settings page for `@sokami/desktop-skills`: manage Sokami-installed skills and explicitly import discovered external tool skills.

import type { Translate } from "@sokami/desktop-i18n";
import type {
  ExternalSkillCandidate,
  ExternalSkillRootInfo,
  ProjectSkillsTrustInfo,
  SkillDiagnostic,
  SkillRootInfo,
  SkillSourceKind,
  SkillSummary,
} from "@sokami/host-skills/protocol";
import type { Source } from "@sokami/store";
import { Alert, AlertDescription } from "@sokami/ui-desktop/components/alert";
import { Badge } from "@sokami/ui-desktop/components/badge";
import { Button } from "@sokami/ui-desktop/components/button";
import { Collapsible, CollapsibleContent, CollapsibleTrigger } from "@sokami/ui-desktop/components/collapsible";
import {
  InputGroup,
  InputGroupAddon,
  InputGroupButton,
  InputGroupInput,
} from "@sokami/ui-desktop/components/input-group";
import { toast } from "@sokami/ui-desktop/components/sonner";
import { Switch } from "@sokami/ui-desktop/components/switch";
import { ToggleGroup, ToggleGroupItem } from "@sokami/ui-desktop/components/toggle-group";
import { SettingGroup } from "@sokami/ui-desktop/composed/setting-row";
import { cn } from "@sokami/ui-desktop/lib/utils";
import {
  AlertTriangle,
  ArrowRight,
  Check,
  ChevronRight,
  Download,
  FolderOpen,
  FolderPlus,
  RefreshCw,
  Search,
  Sparkles,
  Trash2,
  X,
} from "lucide-react";
import { useEffect, useState, useSyncExternalStore } from "react";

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
  onRemoveSkill(name: string): Promise<void>;
  onAddExtraDir(): Promise<void>;
  onRemoveExtraDir(dir: string): Promise<void>;
  onTrustProject(projectId: NonNullable<ProjectSkillsTrustInfo["projectId"]>, digest: string): Promise<void>;
  onRevokeProjectTrust(projectId: NonNullable<ProjectSkillsTrustInfo["projectId"]>): Promise<void>;
  onOpenFolder(path: string): void;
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
  onRemoveSkill,
  onAddExtraDir,
  onRemoveExtraDir,
  onTrustProject,
  onRevokeProjectTrust,
  onOpenFolder,
}: SkillsSettingsProps) {
  const state = useSyncExternalStore(stateSource.subscribe, stateSource.getSnapshot);
  const connected = useSyncExternalStore(connectedSource.subscribe, connectedSource.getSnapshot);

  const [tab, setTab] = useState<"installed" | "discover">("installed");
  const [query, setQuery] = useState("");
  const [sourceFilter, setSourceFilter] = useState<string>("all");
  const [busyKey, setBusyKey] = useState<string | null>(null);
  const [importingAll, setImportingAll] = useState(false);
  const [refreshing, setRefreshing] = useState(false);
  const [trustBusy, setTrustBusy] = useState(false);
  const [rootsOpen, setRootsOpen] = useState(false);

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
    <div className="flex flex-col gap-5">
      <p className="text-sm text-muted-foreground">{t("skills.settings.subtitle")}</p>

      {/* Top segmented tab bar & actions */}
      <div className="flex flex-wrap items-center justify-between gap-2">
        <ToggleGroup
          variant="outline"
          spacing={0}
          aria-label={t("skills.settings.title")}
          value={[tab]}
          onValueChange={(value) => {
            const next = value[0];
            if (next === "installed" || next === "discover") setTab(next);
          }}
        >
          <ToggleGroupItem value="installed">
            {t("skills.settings.tabInstalled", { count: state.skills.length })}
          </ToggleGroupItem>
          <ToggleGroupItem value="discover">
            {t("skills.settings.tabDiscover", { count: state.externalCandidates.length })}
          </ToggleGroupItem>
        </ToggleGroup>

        <div className="flex items-center gap-2">
          {tab === "installed" ? (
            <Button type="button" variant="outline" size="sm" disabled={!connected} onClick={() => void handleAddDir()}>
              <FolderPlus className="size-3.5" />
              {t("skills.settings.addDir")}
            </Button>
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
            <Alert variant={state.projectTrust.trusted ? "default" : "destructive"}>
              <AlertTriangle className="size-4" />
              <AlertDescription className="flex flex-wrap items-center justify-between gap-2">
                <span className="text-xs">
                  {state.projectTrust.trusted
                    ? t("skills.settings.trustedBanner", { count: state.projectTrust.count })
                    : t("skills.settings.untrustedBanner", { count: state.projectTrust.count })}
                </span>
                <Button
                  type="button"
                  size="xs"
                  variant={state.projectTrust.trusted ? "outline" : "default"}
                  disabled={!connected || trustBusy}
                  onClick={() => void handleTrustToggle()}
                >
                  {state.projectTrust.trusted ? t("skills.settings.revokeTrust") : t("skills.settings.trustProject")}
                </Button>
              </AlertDescription>
            </Alert>
          ) : null}

          {state.diagnostics.length > 0 ? (
            <Alert variant="destructive">
              <AlertTriangle className="size-4" />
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
            <div className="flex flex-col items-center gap-3 rounded-xl border border-dashed border-border bg-card/40 px-6 py-10 text-center">
              <Sparkles className="size-6 text-muted-foreground/70" />
              <div className="flex max-w-md flex-col gap-1">
                <p className="text-sm font-medium text-foreground">{t("skills.settings.emptyTitle")}</p>
                <p className="text-xs leading-relaxed text-muted-foreground">{t("skills.settings.empty")}</p>
              </div>
              {state.externalCandidates.length > 0 ? (
                <Button type="button" size="sm" variant="secondary" onClick={() => setTab("discover")}>
                  <span>{t("skills.settings.emptyDiscoverCta", { count: state.externalCandidates.length })}</span>
                  <ArrowRight className="size-3.5" />
                </Button>
              ) : null}
            </div>
          ) : filteredSkills.length === 0 ? (
            <div className="rounded-xl border border-dashed border-border px-4 py-8 text-center text-sm text-muted-foreground">
              {t("skills.settings.noMatch")}
            </div>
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
                                <Badge variant="outline" className="font-mono text-[10px]">
                                  {skill.sourceLabel}
                                </Badge>
                                {skill.disableModelInvocation ? (
                                  <Badge variant="secondary" className="text-[10px]">
                                    {t("skills.settings.manualOnly")}
                                  </Badge>
                                ) : null}
                                {skill.trusted === false ? (
                                  <Badge variant="destructive" className="text-[10px]">
                                    {t("skills.settings.untrustedBadge")}
                                  </Badge>
                                ) : null}
                                {skill.shadowedBy !== undefined ? (
                                  <Badge variant="secondary" className="text-[10px] text-warning">
                                    {t("skills.settings.shadowed", { by: skill.shadowedBy })}
                                  </Badge>
                                ) : null}
                              </div>
                              <p
                                className="mt-1 line-clamp-2 text-xs leading-relaxed text-muted-foreground"
                                title={skill.description}
                              >
                                {skill.shortDescription ?? skill.description}
                              </p>
                            </div>
                            <div className="flex shrink-0 items-center gap-1.5">
                              <Button
                                type="button"
                                variant="ghost"
                                size="icon-xs"
                                title={t("skills.settings.openFolder")}
                                aria-label={t("skills.settings.openFolder")}
                                onClick={() => onOpenFolder(skill.filePath)}
                              >
                                <FolderOpen className="size-3.5 text-muted-foreground" />
                              </Button>
                              {skill.managed === true ? (
                                <Button
                                  type="button"
                                  variant="ghost"
                                  size="icon-xs"
                                  title={t("skills.settings.removeSkill")}
                                  aria-label={t("skills.settings.removeSkill")}
                                  disabled={!connected || busyKey === skill.key}
                                  onClick={() => void handleRemove(skill)}
                                >
                                  <Trash2 className="size-3.5 text-muted-foreground hover:text-destructive" />
                                </Button>
                              ) : null}
                              <Switch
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
              <Collapsible open={rootsOpen} onOpenChange={setRootsOpen}>
                <CollapsibleTrigger
                  render={
                    <button
                      type="button"
                      className="flex w-full items-center justify-between gap-3 px-4 py-3 text-left transition-colors outline-none hover:bg-muted/40 focus-visible:ring-2 focus-visible:ring-ring/50"
                    />
                  }
                >
                  <div className="min-w-0 flex-1">
                    <div className="text-sm font-medium text-foreground">{t("skills.settings.rootsTitle")}</div>
                    <div className="mt-0.5 text-xs text-muted-foreground">
                      {t("skills.settings.rootsHint", { count: state.roots.length })}
                    </div>
                  </div>
                  <ChevronRight
                    aria-hidden="true"
                    className={cn(
                      "size-4 shrink-0 text-muted-foreground transition-transform duration-150",
                      rootsOpen && "rotate-90",
                    )}
                  />
                </CollapsibleTrigger>
                <CollapsibleContent className="divide-y divide-border border-t border-border">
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
                        <span className="min-w-0 flex-1 truncate font-mono text-muted-foreground" title={root.dir}>
                          {root.dir}
                        </span>
                        <Badge variant="outline" className="shrink-0 text-[10px]">
                          {root.label}
                        </Badge>
                        {root.exists ? (
                          <Button
                            type="button"
                            variant="ghost"
                            size="icon-xs"
                            aria-label={t("skills.settings.openFolder")}
                            onClick={() => onOpenFolder(root.dir)}
                          >
                            <FolderOpen className="size-3.5 text-muted-foreground" />
                          </Button>
                        ) : null}
                        {isExtra ? (
                          <Button
                            type="button"
                            variant="ghost"
                            size="icon-xs"
                            disabled={!connected}
                            aria-label={t("skills.settings.removeDir")}
                            onClick={() => void handleRemoveDir(root.dir)}
                          >
                            <Trash2 className="size-3.5 text-muted-foreground" />
                          </Button>
                        ) : null}
                      </div>
                    );
                  })}
                </CollapsibleContent>
              </Collapsible>
            </SettingGroup>
          ) : null}
        </>
      ) : (
        /* TAB 2: Discover External Tool Skills (Read-only, Opt-in Import) */
        <div className="flex flex-col gap-4">
          <div className="rounded-lg border border-border bg-muted/30 px-3.5 py-2.5 text-xs leading-relaxed text-muted-foreground">
            {t("skills.settings.discoverHint")}
          </div>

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
            <div className="rounded-xl border border-dashed border-border px-6 py-10 text-center text-sm text-muted-foreground">
              {t("skills.settings.discoverEmpty")}
            </div>
          ) : filteredCandidates.length === 0 ? (
            <div className="rounded-xl border border-dashed border-border px-4 py-8 text-center text-sm text-muted-foreground">
              {t("skills.settings.noMatch")}
            </div>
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
                            <Badge key={origin.rootId} variant="outline" className="font-mono text-[10px]">
                              {origin.sourceLabel}
                            </Badge>
                          ))}
                          {cand.companionFileCount > 0 ? (
                            <Badge variant="secondary" className="text-[10px]">
                              {t("skills.settings.companionCount", { count: cand.companionFileCount })}
                            </Badge>
                          ) : null}
                        </div>
                        <p
                          className="mt-1 line-clamp-2 text-xs leading-relaxed text-muted-foreground"
                          title={cand.description}
                        >
                          {cand.shortDescription ?? cand.description}
                        </p>
                      </div>

                      <div className="flex shrink-0 items-center gap-1.5">
                        <Button
                          type="button"
                          variant="ghost"
                          size="icon-xs"
                          title={t("skills.settings.openFolder")}
                          aria-label={t("skills.settings.openFolder")}
                          onClick={() => onOpenFolder(cand.filePath)}
                        >
                          <FolderOpen className="size-3.5 text-muted-foreground" />
                        </Button>
                        {cand.importStatus === "imported" ? (
                          <Badge variant="secondary" className="h-6 gap-1 px-2 text-xs text-success">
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
    </div>
  );
}
