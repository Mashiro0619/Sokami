// Settings page for `@sokami/desktop-plugin-manager`: safe-mode & restart banners, bundled extensions,
// installed plugin cards with live dual-side HMR reload, build-script approvals, update/revert, and scaffold modal.

import type { Translate } from "@sokami/desktop-i18n";
import type { SourceHook } from "@sokami/desktop-slots";
import type {
  BundledPluginInfo,
  PluginInspectResult,
  PluginInstallSource,
  PluginPermission,
  PluginScaffoldTarget,
  PluginScaffoldTemplate,
  PluginSummary,
} from "@sokami/host-plugin-manager/protocol";
import { Alert, AlertAction, AlertDescription, AlertTitle } from "@sokami/ui-desktop/components/alert";
import { Badge } from "@sokami/ui-desktop/components/badge";
import { Button } from "@sokami/ui-desktop/components/button";
import { Checkbox } from "@sokami/ui-desktop/components/checkbox";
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
  DropdownMenuSeparator,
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
import { Input } from "@sokami/ui-desktop/components/input";
import {
  InputGroup,
  InputGroupAddon,
  InputGroupButton,
  InputGroupInput,
} from "@sokami/ui-desktop/components/input-group";
import { Label } from "@sokami/ui-desktop/components/label";
import { RadioGroup, RadioGroupItem } from "@sokami/ui-desktop/components/radio-group";
import { toast } from "@sokami/ui-desktop/components/sonner";
import { Spinner } from "@sokami/ui-desktop/components/spinner";
import { Switch } from "@sokami/ui-desktop/components/switch";
import { Tooltip, TooltipContent, TooltipTrigger } from "@sokami/ui-desktop/components/tooltip";
import { ConfirmDialog } from "@sokami/ui-desktop/composed/confirm-dialog";
import { Details } from "@sokami/ui-desktop/composed/details";
import { RowError } from "@sokami/ui-desktop/composed/row-error";
import { SettingGroup, SettingRow } from "@sokami/ui-desktop/composed/setting-row";
import {
  ArrowDownToLine,
  FileCode2,
  FolderOpen,
  MoreHorizontal,
  Plus,
  Puzzle,
  RefreshCw,
  RotateCcw,
  Search,
  Settings2,
  ShieldAlert,
  ShieldCheck,
  Sparkles,
  Trash2,
  Undo2,
  X,
} from "lucide-react";
import { useId, useMemo, useState } from "react";
import {
  filterInstalledPlugins,
  type PluginManagerViewState,
  permissionLabelKey,
  safeModeReasonKey,
  sourceLabelKey,
  stateBadgeTone,
  stateLabelKey,
} from "../state.ts";
import { InstallPluginDialog } from "./install-dialog.tsx";

export interface UpdatePromptState {
  readonly plugin: PluginSummary;
  readonly latestVersion?: string;
  readonly latestCommit?: string;
  readonly addedPermissions: readonly PluginPermission[];
}

export interface PluginsSettingsPageProps {
  readonly t: Translate;
  readonly useView: SourceHook<PluginManagerViewState>;
  readonly useConnected: SourceHook<boolean>;
  readonly onRefresh: () => Promise<void>;
  readonly onPickFolder: (title: string) => Promise<string | null>;
  readonly onPickArchive: (title: string, filterLabel: string) => Promise<string | null>;
  readonly onOpenPluginsDir: () => Promise<void>;
  readonly onShowInFolder: (path: string) => Promise<void>;
  readonly onSyncTypes: () => Promise<void>;
  readonly onRelaunch: (options?: { readonly safeMode?: boolean }) => Promise<void>;
  readonly onOpenExtensionPage: (pageKey: string) => void;
  readonly hasExtensionPage: (pageKey: string) => boolean;
  readonly onInspect: (source: PluginInstallSource) => Promise<PluginInspectResult>;
  readonly onInstall: (params: {
    readonly source: PluginInstallSource;
    readonly acceptRisk?: boolean;
    readonly overwrite?: boolean;
    readonly jobId: string;
  }) => Promise<{
    readonly plugin: PluginSummary;
    readonly pendingBuilds: readonly string[];
    readonly restartRequired: boolean;
  }>;
  readonly onCancelInstall: (jobId: string) => Promise<void>;
  readonly onInstallBundled: (
    bundledId: string,
  ) => Promise<{ readonly plugin: PluginSummary; readonly restartRequired: boolean }>;
  readonly onReload: (id: string) => Promise<{ readonly plugin: PluginSummary; readonly restartRequired: boolean }>;
  readonly onSetEnabled: (
    id: string,
    enabled: boolean,
  ) => Promise<{ readonly plugin: PluginSummary; readonly restartRequired: boolean }>;
  readonly onCheckUpdate: (id: string) => Promise<{
    readonly hasUpdate: boolean;
    readonly latestVersion?: string;
    readonly latestCommit?: string;
    readonly addedPermissions: readonly PluginPermission[];
    readonly notes?: string;
  }>;
  readonly onUpdate: (id: string) => Promise<{
    readonly plugin: PluginSummary;
    readonly pendingBuilds: readonly string[];
    readonly restartRequired: boolean;
  }>;
  readonly onRevert: (id: string) => Promise<{ readonly plugin: PluginSummary; readonly restartRequired: boolean }>;
  readonly onUninstall: (
    id: string,
    deleteData: boolean,
  ) => Promise<{ readonly deferred: boolean; readonly restartRequired: boolean }>;
  readonly onCancelUninstall: (id: string) => Promise<void>;
  readonly onSetExemption: (id: string, exempt: boolean) => Promise<void>;
  readonly onApproveBuilds: (
    id: string,
    packages: readonly string[],
  ) => Promise<{ readonly plugin: PluginSummary; readonly pendingBuilds: readonly string[] }>;
  readonly onScaffold: (params: {
    readonly id: string;
    readonly displayName: string;
    readonly description?: string;
    readonly target: PluginScaffoldTarget;
    readonly template?: PluginScaffoldTemplate;
    readonly linkAndLoad: boolean;
  }) => Promise<void>;
}

function bundledExtensionCopy(
  id: string,
  fallbackName: string,
  fallbackDescription: string | undefined,
  t: PluginsSettingsPageProps["t"],
): { readonly name: string; readonly description: string | undefined } {
  if (id === "acp") {
    return { name: t("plugin-manager.bundled.acp.name"), description: t("plugin-manager.bundled.acp.description") };
  }
  if (id === "channels") {
    return {
      name: t("plugin-manager.bundled.channels.name"),
      description: t("plugin-manager.bundled.channels.description"),
    };
  }
  if (id === "schedules") {
    return {
      name: t("plugin-manager.bundled.schedules.name"),
      description: t("plugin-manager.bundled.schedules.description"),
    };
  }
  return { name: fallbackName, description: fallbackDescription };
}

export function PluginsSettingsPage({
  t,
  useView,
  useConnected,
  onRefresh,
  onPickFolder,
  onPickArchive,
  onOpenPluginsDir,
  onShowInFolder,
  onSyncTypes,
  onRelaunch,
  onOpenExtensionPage,
  hasExtensionPage,
  onInspect,
  onInstall,
  onCancelInstall,
  onInstallBundled,
  onReload,
  onSetEnabled,
  onCheckUpdate,
  onUpdate,
  onRevert,
  onUninstall,
  onCancelUninstall,
  onSetExemption,
  onApproveBuilds,
  onScaffold,
}: PluginsSettingsPageProps) {
  const view = useView();
  const connected = useConnected();

  const [query, setQuery] = useState("");
  const [busyIds, setBusyIds] = useState<ReadonlySet<string>>(() => new Set());
  const [installOpen, setInstallOpen] = useState(false);
  const buildIdPrefix = useId();
  const scaffTargetLabelId = useId();
  const scaffTemplateLabelId = useId();

  const [uninstallTarget, setUninstallTarget] = useState<PluginSummary | null>(null);
  const [deleteData, setDeleteData] = useState(false);

  const [updatePrompt, setUpdatePrompt] = useState<UpdatePromptState | null>(null);
  const [buildsTarget, setBuildsTarget] = useState<PluginSummary | null>(null);
  const [selectedBuilds, setSelectedBuilds] = useState<Set<string>>(new Set());
  const [exemptTarget, setExemptTarget] = useState<PluginSummary | null>(null);

  const [scaffoldOpen, setScaffoldOpen] = useState(false);
  const [scaffId, setScaffId] = useState("");
  const [scaffName, setScaffName] = useState("");
  const [scaffDesc, setScaffDesc] = useState("");
  const [scaffTarget, setScaffTarget] = useState<PluginScaffoldTarget>("both");
  const [scaffTemplate, setScaffTemplate] = useState<PluginScaffoldTemplate>("basic");
  const [scaffLink, setScaffLink] = useState(true);
  const [scaffBusy, setScaffBusy] = useState(false);
  const [scaffError, setScaffError] = useState<string | null>(null);

  const filtered = useMemo(() => filterInstalledPlugins(view.plugins, query), [view.plugins, query]);

  const openBuildsDialog = (plugin: PluginSummary): void => {
    setBuildsTarget(plugin);
    setSelectedBuilds(new Set(plugin.pendingBuilds));
  };

  const runPluginAction = async (id: string, task: () => Promise<void>): Promise<void> => {
    setBusyIds((prev) => {
      const next = new Set(prev);
      next.add(id);
      return next;
    });
    try {
      await task();
    } catch (error) {
      toast.error(error instanceof Error ? error.message : String(error));
    } finally {
      setBusyIds((prev) => {
        if (!prev.has(id)) return prev;
        const next = new Set(prev);
        next.delete(id);
        return next;
      });
    }
  };

  const pluginById = useMemo(() => new Map(view.plugins.map((p) => [p.id, p])), [view.plugins]);

  const handleInstallBundled = (item: BundledPluginInfo): void => {
    void runPluginAction(`bundled:${item.id}`, async () => {
      const res = await onInstallBundled(item.id);
      const copy = bundledExtensionCopy(res.plugin.id, res.plugin.displayName, res.plugin.description, t);
      toast.success(t("plugin-manager.toast.installed", { name: copy.name, version: res.plugin.version }));
    });
  };

  const handleSubmitScaffold = async (): Promise<void> => {
    if (scaffBusy) return;
    setScaffBusy(true);
    setScaffError(null);
    try {
      const desc = scaffDesc.trim();
      await onScaffold({
        id: scaffId.trim(),
        displayName: scaffName.trim(),
        ...(desc !== "" ? { description: desc } : {}),
        target: scaffTarget,
        template: scaffTemplate,
        linkAndLoad: scaffLink,
      });
      toast.success(t("plugin-manager.toast.scaffolded", { id: scaffId.trim() }));
      setScaffoldOpen(false);
      setScaffId("");
      setScaffName("");
      setScaffDesc("");
      setScaffTarget("both");
      setScaffTemplate("basic");
      setScaffLink(true);
    } catch (error) {
      setScaffError(error instanceof Error ? error.message : String(error));
    } finally {
      setScaffBusy(false);
    }
  };

  return (
    <div className="flex flex-col gap-5">
      <div className="flex flex-wrap items-center justify-between gap-2">
        <p className="text-xs text-muted-foreground">{t("plugin-manager.settings.subtitle")}</p>
        <div className="flex flex-wrap items-center gap-1.5">
          <Button size="sm" disabled={!connected} onClick={() => setInstallOpen(true)}>
            <Plus className="size-3.5" aria-hidden="true" />
            {t("plugin-manager.action.install")}
          </Button>
          <Button size="sm" variant="outline" disabled={!connected} onClick={() => setScaffoldOpen(true)}>
            <Sparkles className="size-3.5" aria-hidden="true" />
            {t("plugin-manager.action.scaffold")}
          </Button>
          <Tooltip>
            <TooltipTrigger
              render={
                <Button
                  size="sm"
                  variant="outline"
                  disabled={!connected}
                  onClick={() => {
                    void onSyncTypes().then(
                      () => toast.success(t("plugin-manager.toast.typesSynced")),
                      (err: unknown) => toast.error(err instanceof Error ? err.message : String(err)),
                    );
                  }}
                >
                  <FileCode2 className="size-3.5" aria-hidden="true" />
                  {t("plugin-manager.action.syncTypes")}
                </Button>
              }
            />
            <TooltipContent>{t("plugin-manager.action.syncTypes")}</TooltipContent>
          </Tooltip>
          <Tooltip>
            <TooltipTrigger
              render={
                <Button
                  size="icon-sm"
                  variant="outline"
                  aria-label={t("plugin-manager.action.openDir")}
                  onClick={() => {
                    void onOpenPluginsDir().catch((err: unknown) =>
                      toast.error(err instanceof Error ? err.message : String(err)),
                    );
                  }}
                >
                  <FolderOpen className="size-3.5" aria-hidden="true" />
                </Button>
              }
            />
            <TooltipContent>{t("plugin-manager.action.openDir")}</TooltipContent>
          </Tooltip>
          <Tooltip>
            <TooltipTrigger
              render={
                <Button
                  size="icon-sm"
                  variant="outline"
                  aria-label={t("plugin-manager.action.refresh")}
                  disabled={!connected || view.loading}
                  onClick={() => void onRefresh()}
                >
                  <RefreshCw className="size-3.5" aria-hidden="true" />
                </Button>
              }
            />
            <TooltipContent>{t("plugin-manager.action.refresh")}</TooltipContent>
          </Tooltip>
        </div>
      </div>

      {view.safeMode ? (
        <Alert variant="warning" role="alert" className="pr-36">
          <ShieldAlert aria-hidden="true" />
          <AlertTitle>{t("plugin-manager.banner.safeModeTitle")}</AlertTitle>
          <AlertDescription>{t(safeModeReasonKey(view.safeModeReason))}</AlertDescription>
          <AlertAction>
            <Button
              size="xs"
              variant="outline"
              onClick={() => {
                void onRelaunch({ safeMode: false }).catch((err: unknown) =>
                  toast.error(err instanceof Error ? err.message : String(err)),
                );
              }}
            >
              <RotateCcw className="size-3" aria-hidden="true" />
              {t("plugin-manager.action.restoreAndRestart")}
            </Button>
          </AlertAction>
        </Alert>
      ) : null}

      {view.pendingRestart ? (
        <Alert variant="warning" role="status" className="pr-28">
          <RotateCcw aria-hidden="true" />
          <AlertTitle>{t("plugin-manager.banner.restartTitle")}</AlertTitle>
          <AlertDescription>
            {t("plugin-manager.banner.restartDesc", { ids: view.pendingRestartIds.join(", ") })}
          </AlertDescription>
          <AlertAction>
            <Button
              size="xs"
              variant="outline"
              onClick={() => {
                void onRelaunch().catch((err: unknown) =>
                  toast.error(err instanceof Error ? err.message : String(err)),
                );
              }}
            >
              {t("plugin-manager.action.restartNow")}
            </Button>
          </AlertAction>
        </Alert>
      ) : null}

      {view.loadError !== null ? <RowError>{view.loadError}</RowError> : null}

      {view.bundled.length > 0 ? (
        <SettingGroup title={t("plugin-manager.group.bundled")}>
          {view.bundled.map((item) => {
            const isBusy = busyIds.has(`bundled:${item.id}`);
            const installedSummary = pluginById.get(item.id);
            const pageKey = `ext.${item.id}`;
            const canOpenConfig =
              item.installed &&
              !view.safeMode &&
              installedSummary?.enabled === true &&
              installedSummary.desktopLoaded &&
              hasExtensionPage(pageKey);
            const copy = bundledExtensionCopy(item.id, item.displayName, item.description, t);
            return (
              <SettingRow
                key={item.id}
                title={
                  <div className="flex flex-wrap items-center gap-2">
                    <span className="font-medium text-foreground">{copy.name}</span>
                    <Badge variant="outline" className="font-mono text-xs">
                      v{item.version}
                    </Badge>
                    {item.installed && item.installedVersion !== undefined ? (
                      <Badge variant="secondary" className="text-xs">
                        {t("plugin-manager.badge.installed", { version: item.installedVersion })}
                      </Badge>
                    ) : null}
                  </div>
                }
                description={
                  <div className="flex flex-col gap-1.5">
                    {copy.description !== undefined ? <span>{copy.description}</span> : null}
                    {item.permissions.length > 0 ? (
                      <div className="flex flex-wrap gap-1">
                        {item.permissions.map((perm) => (
                          <Badge key={perm} variant="outline" className="text-xs font-normal">
                            {t(permissionLabelKey(perm))}
                          </Badge>
                        ))}
                      </div>
                    ) : null}
                  </div>
                }
              >
                <div className="flex items-center gap-1.5">
                  {item.installed && !item.updateAvailable ? (
                    <Button
                      size="xs"
                      variant="outline"
                      disabled={!canOpenConfig}
                      onClick={() => onOpenExtensionPage(pageKey)}
                    >
                      <Settings2 className="size-3" aria-hidden="true" />
                      {t("plugin-manager.action.openBundledSettings")}
                    </Button>
                  ) : (
                    <Button
                      size="xs"
                      variant={item.updateAvailable ? "outline" : "default"}
                      disabled={!connected || isBusy}
                      onClick={() => handleInstallBundled(item)}
                    >
                      {isBusy ? (
                        <Spinner className="size-3" />
                      ) : (
                        <ArrowDownToLine className="size-3" aria-hidden="true" />
                      )}
                      {item.updateAvailable
                        ? t("plugin-manager.action.upgradeBundled", { version: item.version })
                        : t("plugin-manager.action.installBundled")}
                    </Button>
                  )}
                </div>
              </SettingRow>
            );
          })}
        </SettingGroup>
      ) : null}

      <section className="flex flex-col gap-2">
        <div className="flex flex-wrap items-center justify-between gap-2 px-1">
          <h2 className="text-xs font-medium text-muted-foreground">
            {t("plugin-manager.group.installed")} ({view.plugins.length})
          </h2>
          {view.plugins.length > 0 ? (
            <InputGroup surface="background" className="h-7 w-60 max-w-full">
              <InputGroupAddon align="inline-start" className="pr-0 text-muted-foreground">
                <Search className="size-3" aria-hidden="true" />
              </InputGroupAddon>
              <InputGroupInput
                value={query}
                placeholder={t("plugin-manager.search.placeholder")}
                aria-label={t("plugin-manager.search.placeholder")}
                spellCheck={false}
                className="text-xs"
                onChange={(e) => setQuery(e.target.value)}
              />
              {query !== "" ? (
                <InputGroupAddon align="inline-end" className="pr-1">
                  <InputGroupButton
                    size="icon-xs"
                    aria-label={t("plugin-manager.search.clear")}
                    onClick={() => setQuery("")}
                  >
                    <X className="size-3" aria-hidden="true" />
                  </InputGroupButton>
                </InputGroupAddon>
              ) : null}
            </InputGroup>
          ) : null}
        </div>

        {view.loading && view.plugins.length === 0 ? (
          <div className="flex items-center justify-center rounded-xl border border-border py-12">
            <Spinner className="size-5" />
          </div>
        ) : view.plugins.length === 0 ? (
          <Empty className="rounded-xl border border-border py-10">
            <EmptyHeader>
              <EmptyMedia variant="icon">
                <Puzzle className="size-5" aria-hidden="true" />
              </EmptyMedia>
              <EmptyTitle>{t("plugin-manager.empty.title")}</EmptyTitle>
              <EmptyDescription>{t("plugin-manager.empty.description")}</EmptyDescription>
            </EmptyHeader>
            <EmptyContent>
              <div className="flex flex-wrap gap-2">
                <Button size="sm" disabled={!connected} onClick={() => setInstallOpen(true)}>
                  <Plus className="size-3.5" aria-hidden="true" />
                  {t("plugin-manager.action.install")}
                </Button>
                <Button size="sm" variant="outline" disabled={!connected} onClick={() => setScaffoldOpen(true)}>
                  <Sparkles className="size-3.5" aria-hidden="true" />
                  {t("plugin-manager.action.scaffold")}
                </Button>
              </div>
            </EmptyContent>
          </Empty>
        ) : filtered.length === 0 ? (
          <Empty className="rounded-xl border border-border py-8">
            <EmptyHeader>
              <EmptyTitle>{t("plugin-manager.empty.noMatchTitle")}</EmptyTitle>
              <EmptyDescription>{t("plugin-manager.empty.noMatchDesc")}</EmptyDescription>
            </EmptyHeader>
            <EmptyContent>
              <Button size="sm" variant="outline" onClick={() => setQuery("")}>
                {t("plugin-manager.search.clear")}
              </Button>
            </EmptyContent>
          </Empty>
        ) : (
          <SettingGroup>
            {filtered.map((plugin) => {
              const isBusy = busyIds.has(plugin.id) || plugin.pendingDeployment !== undefined;
              const errorLines: { readonly key: string; readonly text: string }[] = [];
              if (plugin.error !== undefined) {
                errorLines.push({ key: "host", text: t("plugin-manager.meta.hostError", { message: plugin.error }) });
              }
              if (plugin.desktopError !== undefined) {
                errorLines.push({
                  key: "desktop",
                  text: t("plugin-manager.meta.desktopError", { message: plugin.desktopError }),
                });
              }
              if (
                errorLines.length === 0 &&
                !plugin.compatible &&
                !plugin.compatibilityExempt &&
                plugin.compatibilityReason !== undefined
              ) {
                errorLines.push({ key: "compat", text: plugin.compatibilityReason });
              }

              const pluginCopy =
                plugin.isBundledOfficial || plugin.source.kind === "bundled"
                  ? bundledExtensionCopy(plugin.id, plugin.displayName, plugin.description, t)
                  : { name: plugin.displayName, description: plugin.description };

              return (
                <SettingRow
                  key={plugin.id}
                  title={
                    <div className="flex items-start gap-2.5">
                      {plugin.iconDataUrl !== undefined ? (
                        <img
                          src={plugin.iconDataUrl}
                          alt={pluginCopy.name}
                          className="mt-0.5 size-8 shrink-0 rounded-md border border-border object-contain"
                        />
                      ) : (
                        <div className="mt-0.5 flex size-8 shrink-0 items-center justify-center rounded-md border border-border bg-muted/50 text-muted-foreground">
                          <Puzzle className="size-4" aria-hidden="true" />
                        </div>
                      )}
                      <div className="flex min-w-0 flex-col gap-1">
                        <div className="flex flex-wrap items-center gap-1.5">
                          <span className="font-medium text-foreground">{pluginCopy.name}</span>
                          <Badge variant="outline" className="font-mono text-xs">
                            v{plugin.version}
                          </Badge>
                          <Badge variant={stateBadgeTone(plugin.state)} className="text-xs">
                            {t(stateLabelKey(plugin.state))}
                          </Badge>
                          <Badge variant="outline" className="text-xs font-normal text-muted-foreground">
                            {t(sourceLabelKey(plugin.source.kind))}
                          </Badge>
                          {plugin.hasNativeAddon ? (
                            <Badge variant="destructive" className="text-xs font-normal">
                              {t("plugin-manager.badge.nativeAddon")}
                            </Badge>
                          ) : null}
                          {plugin.compatibilityExempt ? (
                            <Badge variant="outline" className="text-xs font-normal">
                              {t("plugin-manager.badge.exempt")}
                            </Badge>
                          ) : null}
                        </div>
                        <div className="flex flex-wrap items-center gap-2 text-xs text-muted-foreground">
                          <span className="font-mono">{plugin.id}</span>
                          {plugin.hostRev !== undefined || plugin.desktopRev !== undefined ? (
                            <span className="font-mono">
                              {t("plugin-manager.meta.revs", {
                                hostRev: String(plugin.hostRev ?? "-"),
                                desktopRev: String(plugin.desktopRev ?? "-"),
                              })}
                            </span>
                          ) : null}
                          {plugin.pendingDeployment ? (
                            <span>{t("plugin-manager.meta.confirming", { ...plugin.pendingDeployment })}</span>
                          ) : plugin.desktopDeployment !== undefined ? (
                            <span>
                              {plugin.desktopWindows === 0
                                ? t("plugin-manager.meta.noWindows")
                                : t("plugin-manager.meta.mounted", {
                                    deployment: plugin.desktopDeployment,
                                    confirmed: plugin.desktopConfirmed,
                                    windows: plugin.desktopWindows,
                                  })}
                            </span>
                          ) : null}
                          {plugin.source.kind === "git" ? (
                            <span className="font-mono">
                              {t("plugin-manager.meta.gitCommit", { sha: plugin.source.commit.slice(0, 8) })}
                            </span>
                          ) : null}
                          {plugin.previousVersion !== undefined ? (
                            <span>{t("plugin-manager.meta.previousVersion", { version: plugin.previousVersion })}</span>
                          ) : null}
                        </div>
                        {pluginCopy.description !== undefined ? (
                          <p className="text-xs text-muted-foreground">{pluginCopy.description}</p>
                        ) : null}
                        {plugin.permissions.length > 0 ? (
                          <div className="flex flex-wrap gap-1 pt-0.5">
                            {plugin.permissions.map((perm) => (
                              <Badge key={perm} variant="outline" className="text-xs font-normal text-muted-foreground">
                                {t(permissionLabelKey(perm))}
                              </Badge>
                            ))}
                          </div>
                        ) : null}
                      </div>
                    </div>
                  }
                  below={
                    plugin.pendingBuilds.length > 0 || errorLines.length > 0 ? (
                      <div className="flex flex-col gap-2 pt-1">
                        {plugin.pendingBuilds.length > 0 ? (
                          <div className="flex flex-wrap items-center justify-between gap-2 rounded-md border border-border bg-muted/40 px-3 py-2 text-xs">
                            <span className="text-foreground">
                              {t("plugin-manager.meta.pendingBuilds", { packages: plugin.pendingBuilds.join(", ") })}
                            </span>
                            <Button size="xs" variant="outline" onClick={() => openBuildsDialog(plugin)}>
                              <ShieldCheck className="size-3" aria-hidden="true" />
                              {t("plugin-manager.action.approveBuilds")}
                            </Button>
                          </div>
                        ) : null}
                        {errorLines.map((line) => (
                          <RowError key={line.key}>{line.text}</RowError>
                        ))}
                        {plugin.errorDetails !== undefined ? <Details text={plugin.errorDetails} /> : null}
                      </div>
                    ) : null
                  }
                >
                  <div className="flex items-center gap-2">
                    <Tooltip>
                      <TooltipTrigger
                        render={
                          <Button
                            size="icon-xs"
                            variant="outline"
                            aria-label={t("plugin-manager.meta.reloadAria", { name: plugin.displayName })}
                            disabled={
                              !connected ||
                              isBusy ||
                              view.safeMode ||
                              !plugin.enabled ||
                              plugin.pendingBuilds.length > 0 ||
                              plugin.state === "pending_uninstall"
                            }
                            onClick={() => {
                              void runPluginAction(plugin.id, async () => {
                                const res = await onReload(plugin.id);
                                if (res.restartRequired) {
                                  toast.warning(t("plugin-manager.toast.reloadRestart", { name: plugin.displayName }));
                                } else {
                                  toast.success(t("plugin-manager.toast.reloaded", { name: plugin.displayName }));
                                }
                              });
                            }}
                          >
                            {isBusy ? (
                              <Spinner className="size-3" />
                            ) : (
                              <RefreshCw className="size-3" aria-hidden="true" />
                            )}
                          </Button>
                        }
                      />
                      <TooltipContent>{t("plugin-manager.action.reload")}</TooltipContent>
                    </Tooltip>

                    <Switch
                      checked={plugin.enabled}
                      disabled={!connected || isBusy || plugin.state === "pending_uninstall"}
                      aria-label={t("plugin-manager.meta.switchAria", { name: plugin.displayName })}
                      onCheckedChange={(checked) => {
                        void runPluginAction(plugin.id, async () => {
                          await onSetEnabled(plugin.id, checked);
                        });
                      }}
                    />

                    <DropdownMenu>
                      <DropdownMenuTrigger
                        render={
                          <Button
                            size="icon-xs"
                            variant="ghost"
                            aria-label={t("plugin-manager.meta.moreAria", { name: plugin.displayName })}
                            disabled={isBusy}
                          >
                            <MoreHorizontal className="size-4" aria-hidden="true" />
                          </Button>
                        }
                      />
                      <DropdownMenuContent align="end">
                        {plugin.source.kind !== "link" ? (
                          <DropdownMenuItem
                            disabled={!connected}
                            onClick={() => {
                              void runPluginAction(plugin.id, async () => {
                                const info = await onCheckUpdate(plugin.id);
                                if (!info.hasUpdate) {
                                  toast(info.notes ?? t("plugin-manager.toast.noUpdate", { name: plugin.displayName }));
                                  return;
                                }
                                setUpdatePrompt({
                                  plugin,
                                  ...(info.latestVersion !== undefined ? { latestVersion: info.latestVersion } : {}),
                                  ...(info.latestCommit !== undefined ? { latestCommit: info.latestCommit } : {}),
                                  addedPermissions: info.addedPermissions,
                                });
                              });
                            }}
                          >
                            <ArrowDownToLine className="size-3.5" aria-hidden="true" />
                            {t("plugin-manager.action.checkUpdate")}
                          </DropdownMenuItem>
                        ) : null}

                        {plugin.previousVersion !== undefined ? (
                          <DropdownMenuItem
                            disabled={!connected}
                            onClick={() => {
                              void runPluginAction(plugin.id, async () => {
                                const res = await onRevert(plugin.id);
                                toast.success(
                                  t("plugin-manager.toast.reverted", {
                                    name: res.plugin.displayName,
                                    version: res.plugin.version,
                                  }),
                                );
                              });
                            }}
                          >
                            <Undo2 className="size-3.5" aria-hidden="true" />
                            {t("plugin-manager.action.revert")}
                          </DropdownMenuItem>
                        ) : null}

                        {!plugin.compatible && !plugin.compatibilityExempt ? (
                          <DropdownMenuItem disabled={!connected} onClick={() => setExemptTarget(plugin)}>
                            <ShieldAlert className="size-3.5" aria-hidden="true" />
                            {t("plugin-manager.action.exempt")}
                          </DropdownMenuItem>
                        ) : null}

                        {plugin.compatibilityExempt ? (
                          <DropdownMenuItem
                            disabled={!connected}
                            onClick={() => {
                              void runPluginAction(plugin.id, async () => {
                                await onSetExemption(plugin.id, false);
                              });
                            }}
                          >
                            <ShieldCheck className="size-3.5" aria-hidden="true" />
                            {t("plugin-manager.action.revokeExempt")}
                          </DropdownMenuItem>
                        ) : null}

                        <DropdownMenuItem
                          onClick={() => {
                            void onShowInFolder(plugin.realDir).catch((err: unknown) =>
                              toast.error(err instanceof Error ? err.message : String(err)),
                            );
                          }}
                        >
                          <FolderOpen className="size-3.5" aria-hidden="true" />
                          {t("plugin-manager.action.showInFolder")}
                        </DropdownMenuItem>

                        <DropdownMenuSeparator />

                        {plugin.state === "pending_uninstall" ? (
                          <DropdownMenuItem
                            disabled={!connected}
                            onClick={() => {
                              void runPluginAction(plugin.id, async () => {
                                await onCancelUninstall(plugin.id);
                              });
                            }}
                          >
                            <Undo2 className="size-3.5" aria-hidden="true" />
                            {t("plugin-manager.action.cancelUninstall")}
                          </DropdownMenuItem>
                        ) : (
                          <DropdownMenuItem
                            variant="destructive"
                            disabled={!connected}
                            onClick={() => {
                              setDeleteData(false);
                              setUninstallTarget(plugin);
                            }}
                          >
                            <Trash2 className="size-3.5" aria-hidden="true" />
                            {t("plugin-manager.action.uninstall")}
                          </DropdownMenuItem>
                        )}
                      </DropdownMenuContent>
                    </DropdownMenu>
                  </div>
                </SettingRow>
              );
            })}
          </SettingGroup>
        )}
      </section>

      <InstallPluginDialog
        open={installOpen}
        t={t}
        jobs={view.jobs}
        onOpenChange={setInstallOpen}
        onPickFolder={onPickFolder}
        onPickArchive={onPickArchive}
        onInspect={onInspect}
        onInstall={async (params) => {
          const res = await onInstall(params);
          if (res.pendingBuilds.length > 0) {
            toast.warning(
              t("plugin-manager.toast.buildsPending", {
                name: res.plugin.displayName,
                count: res.pendingBuilds.length,
              }),
            );
          } else {
            toast.success(
              t("plugin-manager.toast.installed", { name: res.plugin.displayName, version: res.plugin.version }),
            );
          }
          return res;
        }}
        onCancelInstall={onCancelInstall}
        onPendingBuilds={openBuildsDialog}
      />

      {/* Scaffold new TS/TSX plugin */}
      <Dialog
        open={scaffoldOpen}
        onOpenChange={(next, eventDetails) => {
          if (!next && scaffBusy) {
            eventDetails.cancel();
            return;
          }
          if (!next) setScaffError(null);
          setScaffoldOpen(next);
        }}
      >
        <DialogContent data-sokami-modal="plugin-scaffold" className="sm:max-w-md">
          <DialogHeader>
            <DialogTitle>{t("plugin-manager.scaffold.title")}</DialogTitle>
            <DialogDescription>{t("plugin-manager.scaffold.description")}</DialogDescription>
          </DialogHeader>
          <div className="flex flex-col gap-3">
            <div className="flex flex-col gap-1.5">
              <Label htmlFor="pm-scaff-id">{t("plugin-manager.scaffold.idLabel")}</Label>
              <Input
                id="pm-scaff-id"
                value={scaffId}
                onChange={(e) => setScaffId(e.target.value)}
                placeholder={t("plugin-manager.scaffold.idPlaceholder")}
                spellCheck={false}
                className="font-mono text-xs"
              />
              <p className="text-xs text-muted-foreground">{t("plugin-manager.scaffold.idHint")}</p>
            </div>
            <div className="flex flex-col gap-1.5">
              <Label htmlFor="pm-scaff-name">{t("plugin-manager.scaffold.nameLabel")}</Label>
              <Input
                id="pm-scaff-name"
                value={scaffName}
                onChange={(e) => setScaffName(e.target.value)}
                placeholder={t("plugin-manager.scaffold.namePlaceholder")}
              />
            </div>
            <div className="flex flex-col gap-1.5">
              <Label htmlFor="pm-scaff-desc">{t("plugin-manager.scaffold.descLabel")}</Label>
              <Input
                id="pm-scaff-desc"
                value={scaffDesc}
                onChange={(e) => setScaffDesc(e.target.value)}
                placeholder={t("plugin-manager.scaffold.descPlaceholder")}
              />
            </div>
            <div className="flex flex-col gap-1.5">
              <Label id={scaffTargetLabelId}>{t("plugin-manager.scaffold.targetLabel")}</Label>
              <RadioGroup
                aria-labelledby={scaffTargetLabelId}
                value={scaffTarget}
                onValueChange={(value) => {
                  if (value === "both" || value === "host" || value === "desktop") setScaffTarget(value);
                }}
                className="flex flex-wrap gap-4"
              >
                <div className="flex items-center gap-1.5 text-xs">
                  <RadioGroupItem id="pm-scaff-both" value="both" />
                  <Label htmlFor="pm-scaff-both" className="cursor-pointer font-normal text-xs">
                    {t("plugin-manager.scaffold.targetBoth")}
                  </Label>
                </div>
                <div className="flex items-center gap-1.5 text-xs">
                  <RadioGroupItem id="pm-scaff-host" value="host" />
                  <Label htmlFor="pm-scaff-host" className="cursor-pointer font-normal text-xs">
                    {t("plugin-manager.scaffold.targetHost")}
                  </Label>
                </div>
                <div className="flex items-center gap-1.5 text-xs">
                  <RadioGroupItem id="pm-scaff-desktop" value="desktop" />
                  <Label htmlFor="pm-scaff-desktop" className="cursor-pointer font-normal text-xs">
                    {t("plugin-manager.scaffold.targetDesktop")}
                  </Label>
                </div>
              </RadioGroup>
            </div>
            <div className="flex flex-col gap-1.5">
              <Label id={scaffTemplateLabelId}>{t("plugin-manager.scaffold.templateLabel")}</Label>
              <RadioGroup
                aria-labelledby={scaffTemplateLabelId}
                value={scaffTemplate}
                onValueChange={(value) => {
                  if (value === "basic" || value === "tool" || value === "panel") setScaffTemplate(value);
                }}
                className="flex flex-wrap gap-4"
              >
                <div className="flex items-center gap-1.5 text-xs">
                  <RadioGroupItem id="pm-scaff-tpl-basic" value="basic" />
                  <Label htmlFor="pm-scaff-tpl-basic" className="cursor-pointer font-normal text-xs">
                    {t("plugin-manager.scaffold.templateBasic")}
                  </Label>
                </div>
                <div className="flex items-center gap-1.5 text-xs">
                  <RadioGroupItem id="pm-scaff-tpl-tool" value="tool" />
                  <Label htmlFor="pm-scaff-tpl-tool" className="cursor-pointer font-normal text-xs">
                    {t("plugin-manager.scaffold.templateTool")}
                  </Label>
                </div>
                <div className="flex items-center gap-1.5 text-xs">
                  <RadioGroupItem id="pm-scaff-tpl-panel" value="panel" />
                  <Label htmlFor="pm-scaff-tpl-panel" className="cursor-pointer font-normal text-xs">
                    {t("plugin-manager.scaffold.templatePanel")}
                  </Label>
                </div>
              </RadioGroup>
            </div>
            <div className="flex items-center gap-2 text-xs">
              <Checkbox
                id="pm-scaff-link"
                checked={scaffLink}
                onCheckedChange={(checked) => setScaffLink(checked === true)}
              />
              <Label htmlFor="pm-scaff-link" className="cursor-pointer font-normal text-xs">
                {t("plugin-manager.scaffold.linkAndLoad")}
              </Label>
            </div>
            {scaffError !== null ? <RowError className="mt-0">{scaffError}</RowError> : null}
          </div>
          <DialogFooter>
            <Button type="button" variant="outline" onClick={() => setScaffoldOpen(false)} disabled={scaffBusy}>
              {t("plugin-manager.action.cancel")}
            </Button>
            <Button
              type="button"
              disabled={scaffBusy || scaffId.trim().length < 3 || scaffName.trim() === ""}
              onClick={() => void handleSubmitScaffold()}
            >
              {scaffBusy ? <Spinner className="size-3.5" /> : null}
              {t("plugin-manager.scaffold.submit")}
            </Button>
          </DialogFooter>
        </DialogContent>
      </Dialog>

      {/* Uninstall confirmation (default focus on Cancel) */}
      <ConfirmDialog
        open={uninstallTarget !== null}
        title={t("plugin-manager.uninstall.title", { name: uninstallTarget?.displayName ?? "" })}
        description={t("plugin-manager.uninstall.description")}
        cancelLabel={t("plugin-manager.action.cancel")}
        confirmLabel={t("plugin-manager.uninstall.confirm")}
        confirmVariant="destructive"
        onOpenChange={(open) => {
          if (!open) setUninstallTarget(null);
        }}
        onConfirm={async () => {
          if (uninstallTarget === null) return;
          const target = uninstallTarget;
          try {
            const res = await onUninstall(target.id, deleteData);
            if (res.deferred) {
              toast.warning(t("plugin-manager.toast.uninstallDeferred", { name: target.displayName }));
            } else {
              toast.success(t("plugin-manager.toast.uninstalled", { name: target.displayName }));
            }
          } catch (error) {
            toast.error(error instanceof Error ? error.message : String(error));
            throw error;
          }
        }}
      >
        <div className="flex flex-col gap-2.5 text-xs">
          {uninstallTarget?.source.kind === "link" ? (
            <p className="rounded-md border border-border bg-muted/40 px-3 py-2 text-muted-foreground">
              {t("plugin-manager.uninstall.linkNote")}
            </p>
          ) : null}
          <div className="flex items-start gap-2">
            <Checkbox
              id="pm-uninstall-delete-data"
              checked={deleteData}
              onCheckedChange={(checked) => setDeleteData(checked === true)}
            />
            <Label htmlFor="pm-uninstall-delete-data" className="cursor-pointer font-normal text-xs leading-relaxed">
              {t("plugin-manager.uninstall.deleteData")}
            </Label>
          </div>
        </div>
      </ConfirmDialog>

      {/* Update confirmation highlighting newly added permissions */}
      <ConfirmDialog
        open={updatePrompt !== null}
        title={t("plugin-manager.update.title", { name: updatePrompt?.plugin.displayName ?? "" })}
        description={
          updatePrompt === null
            ? ""
            : updatePrompt.latestVersion !== undefined
              ? t("plugin-manager.update.versionDesc", {
                  from: updatePrompt.plugin.version,
                  to: updatePrompt.latestVersion,
                })
              : t("plugin-manager.update.commitDesc", { sha: (updatePrompt.latestCommit ?? "").slice(0, 12) })
        }
        cancelLabel={t("plugin-manager.action.cancel")}
        confirmLabel={t("plugin-manager.update.confirm")}
        confirmVariant="default"
        onOpenChange={(open) => {
          if (!open) setUpdatePrompt(null);
        }}
        onConfirm={async () => {
          if (updatePrompt === null) return;
          const target = updatePrompt.plugin;
          try {
            const res = await onUpdate(target.id);
            if (res.pendingBuilds.length > 0) {
              toast.warning(
                t("plugin-manager.toast.buildsPending", {
                  name: res.plugin.displayName,
                  count: res.pendingBuilds.length,
                }),
              );
              openBuildsDialog(res.plugin);
            } else {
              toast.success(
                t("plugin-manager.toast.updated", { name: res.plugin.displayName, version: res.plugin.version }),
              );
            }
          } catch (error) {
            toast.error(error instanceof Error ? error.message : String(error));
            throw error;
          }
        }}
      >
        {updatePrompt !== null && updatePrompt.addedPermissions.length > 0 ? (
          <div className="flex flex-col gap-1.5 text-xs">
            <span className="font-medium text-foreground">{t("plugin-manager.update.addedPermsTitle")}</span>
            <div className="flex flex-wrap gap-1.5">
              {updatePrompt.addedPermissions.map((perm) => (
                <Badge key={perm} variant="destructive" className="text-xs">
                  {t(permissionLabelKey(perm))}
                </Badge>
              ))}
            </div>
          </div>
        ) : null}
      </ConfirmDialog>

      {/* Build-script (`allowBuilds`) approval dialog */}
      <ConfirmDialog
        open={buildsTarget !== null}
        title={t("plugin-manager.builds.title")}
        description={t("plugin-manager.builds.description", { name: buildsTarget?.displayName ?? "" })}
        cancelLabel={t("plugin-manager.action.cancel")}
        confirmLabel={t("plugin-manager.builds.confirm")}
        confirmVariant="default"
        confirmDisabled={selectedBuilds.size === 0}
        onOpenChange={(open) => {
          if (!open) setBuildsTarget(null);
        }}
        onConfirm={async () => {
          if (buildsTarget === null) return;
          const target = buildsTarget;
          const pkgs = [...selectedBuilds].sort();
          try {
            const res = await onApproveBuilds(target.id, pkgs);
            if (res.pendingBuilds.length > 0) {
              toast.warning(
                t("plugin-manager.toast.buildsPending", {
                  name: res.plugin.displayName,
                  count: res.pendingBuilds.length,
                }),
              );
            } else {
              toast.success(t("plugin-manager.toast.buildsApproved", { name: res.plugin.displayName }));
            }
          } catch (error) {
            toast.error(error instanceof Error ? error.message : String(error));
            throw error;
          }
        }}
      >
        <div className="flex flex-col gap-2 py-1">
          {(buildsTarget?.pendingBuilds ?? []).map((pkg, idx) => {
            const checked = selectedBuilds.has(pkg);
            const checkboxId = `${buildIdPrefix}-${idx}-${pkg.replace(/[^a-zA-Z0-9_-]/g, "_")}`;
            return (
              <div key={pkg} className="flex items-center gap-2 rounded-md border border-border px-3 py-2 text-xs">
                <Checkbox
                  id={checkboxId}
                  checked={checked}
                  onCheckedChange={(next) => {
                    setSelectedBuilds((prev) => {
                      const copy = new Set(prev);
                      if (next === true) copy.add(pkg);
                      else copy.delete(pkg);
                      return copy;
                    });
                  }}
                />
                <Label htmlFor={checkboxId} className="cursor-pointer font-mono font-normal text-xs text-foreground">
                  {pkg}
                </Label>
              </div>
            );
          })}
        </div>
      </ConfirmDialog>

      {/* Exact version-pair compatibility exemption dialog */}
      <ConfirmDialog
        open={exemptTarget !== null}
        title={t("plugin-manager.exempt.title")}
        description={t("plugin-manager.exempt.description", {
          name: exemptTarget?.displayName ?? "",
          version: exemptTarget?.version ?? "",
          reason: exemptTarget?.compatibilityReason ?? "",
        })}
        cancelLabel={t("plugin-manager.action.cancel")}
        confirmLabel={t("plugin-manager.exempt.confirm")}
        confirmVariant="destructive"
        onOpenChange={(open) => {
          if (!open) setExemptTarget(null);
        }}
        onConfirm={async () => {
          if (exemptTarget === null) return;
          try {
            await onSetExemption(exemptTarget.id, true);
          } catch (error) {
            toast.error(error instanceof Error ? error.message : String(error));
            throw error;
          }
        }}
      />
    </div>
  );
}
