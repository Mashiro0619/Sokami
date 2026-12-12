// The about page of the settings view: app version & install shape, language switcher,
// window & system tray preferences, three-target updater, data/log directories (with custom home migration),
// third-party open-source licenses dialog, and project link.

import type { Locale } from "@sokami/desktop-i18n";
import type {
  CloseBehavior,
  HomeChangeMode,
  HomeTargetInspection,
  HomeTargetRejectReason,
  InstallMode,
} from "@sokami/desktop-native";
import { Badge } from "@sokami/ui-desktop/components/badge";
import { Button } from "@sokami/ui-desktop/components/button";
import { Dialog, DialogContent, DialogFooter, DialogHeader, DialogTitle } from "@sokami/ui-desktop/components/dialog";
import { Field, FieldContent, FieldLabel, FieldTitle } from "@sokami/ui-desktop/components/field";
import { Item, ItemContent, ItemDescription, ItemTitle } from "@sokami/ui-desktop/components/item";
import { Progress } from "@sokami/ui-desktop/components/progress";
import { RadioGroup, RadioGroupItem } from "@sokami/ui-desktop/components/radio-group";
import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from "@sokami/ui-desktop/components/select";
import { Spinner } from "@sokami/ui-desktop/components/spinner";
import { Switch } from "@sokami/ui-desktop/components/switch";
import { Tooltip, TooltipContent, TooltipTrigger } from "@sokami/ui-desktop/components/tooltip";
import { ConfirmDialog } from "@sokami/ui-desktop/composed/confirm-dialog";
import { RowError } from "@sokami/ui-desktop/composed/row-error";
import { SettingGroup, SettingRow } from "@sokami/ui-desktop/composed/setting-row";
import { AppWindow, ExternalLink, RefreshCw } from "lucide-react";
import { useEffect, useState } from "react";
import type { AboutPageProps } from "../entries.ts";
import type { ShellMessageKey } from "../locales/zh-CN.ts";
import { LicensesDialog } from "./licenses-dialog.tsx";

const REJECT_KEYS: Record<HomeTargetRejectReason, ShellMessageKey> = {
  not_absolute: "shell.about.rejectNotAbsolute",
  same_as_current: "shell.about.rejectSame",
  inside_current: "shell.about.rejectInside",
  contains_current: "shell.about.rejectContains",
  installation_overlap: "shell.about.rejectInstallation",
  drive_root: "shell.about.rejectDriveRoot",
  not_directory: "shell.about.rejectNotDir",
  inaccessible: "shell.about.rejectInaccessible",
};

const MODE_KEYS: Record<InstallMode, ShellMessageKey> = {
  nsis: "shell.about.mode.nsis",
  macos: "shell.about.mode.macos",
  linux: "shell.about.mode.linux",
  portable: "shell.about.mode.portable",
  zip: "shell.about.mode.zip",
  unpackaged: "shell.about.mode.unpackaged",
};

const CLOSE_BEHAVIOR_KEYS: Record<CloseBehavior, ShellMessageKey> = {
  when_busy: "shell.about.closeWhenBusy",
  tray: "shell.about.closeTray",
  quit: "shell.about.closeQuit",
};

const IPC_ERROR_PREFIX = /^Error invoking remote method '[^']+':\s*(?:Error:\s*)?/;
const HOME_CHANGE_PREFIX = "sokami.home_change.";

function stripIpcError(error: unknown): string {
  return (error instanceof Error ? error.message : String(error)).replace(IPC_ERROR_PREFIX, "").trim();
}

function formatChangeError(error: unknown, t: AboutPageProps["t"]): string {
  const raw = stripIpcError(error);
  if (raw.startsWith(HOME_CHANGE_PREFIX)) {
    const rest = raw.slice(HOME_CHANGE_PREFIX.length);
    const colon = rest.indexOf(":");
    const code = colon === -1 ? rest : rest.slice(0, colon);
    const detail = colon === -1 ? "" : rest.slice(colon + 1);
    if (code === "busy") return t("shell.about.errorBusy");
    if (code === "env_controlled") return t("shell.about.errorEnv");
    if (code === "target_not_empty") return t("shell.about.errorNotEmpty");
    if (code === "verify_failed") return t("shell.about.errorVerify", { file: detail });
    if (code === "invalid_target" && detail in REJECT_KEYS) {
      return t(REJECT_KEYS[detail as HomeTargetRejectReason]);
    }
  }
  return t("shell.about.changeFailed", { reason: raw });
}

interface ChangeDialogState {
  readonly target: string;
  readonly inspection: HomeTargetInspection;
}

interface PendingInstallConfirm {
  readonly revision: number;
  readonly activeCount: number;
}

/** Settings → About page with language, tray/multi-window, updater, storage migration, and open-source licenses. */
export function AboutPage({
  t,
  appVersion,
  license,
  projectUrl,
  useStore,
  useLocale,
  useTrayPrefs,
  useUpdateState,
  onSetLocale,
  onSetTrayPrefs,
  onNewWindow,
  onCheckUpdate,
  onDownloadUpdate,
  onCancelDownload,
  onInstallUpdate,
  onGetActivity,
  onOpenExternal,
  onOpenChromiumLicenses,
  onOpenFolder,
  onPickHomeFolder,
  onInspectHomeTarget,
  onChangeHome,
  onOpenProject,
  renderSlot,
}: AboutPageProps) {
  const paths = useStore((state) => state.paths);
  const locale = useLocale();
  const trayPrefs = useTrayPrefs();
  const updateState = useUpdateState();

  const [linkFailed, setLinkFailed] = useState(false);
  const [closeBehaviorError, setCloseBehaviorError] = useState<string | null>(null);
  const [trayAlwaysError, setTrayAlwaysError] = useState<string | null>(null);
  const [newWindowError, setNewWindowError] = useState<string | null>(null);
  const [updateActionError, setUpdateActionError] = useState<string | null>(null);
  const [installing, setInstalling] = useState(false);
  const [chromiumError, setChromiumError] = useState(false);
  const [licensesOpen, setLicensesOpen] = useState(false);
  const [installConfirm, setInstallConfirm] = useState<PendingInstallConfirm | null>(null);

  const [changeDialog, setChangeDialog] = useState<ChangeDialogState | null>(null);
  const [mode, setMode] = useState<HomeChangeMode>("migrate");
  const [removeOld, setRemoveOld] = useState(false);
  const [busy, setBusy] = useState(false);
  const [changeError, setChangeError] = useState<string | null>(null);

  const updateRevision =
    updateState.status === "available" || updateState.status === "downloading" || updateState.status === "ready"
      ? updateState.revision
      : null;

  // Clear stale action errors when updater state transitions, and auto-dismiss stale busy install confirm dialogs.
  useEffect(() => {
    setUpdateActionError(null);
    setInstallConfirm((prev) => {
      if (prev === null) return null;
      return updateState.status === "ready" && updateRevision === prev.revision ? prev : null;
    });
  }, [updateState.status, updateRevision]);

  const openProject = (): void => {
    onOpenProject().then(
      () => setLinkFailed(false),
      () => setLinkFailed(true),
    );
  };

  const handleCloseBehavior = (value: CloseBehavior): void => {
    setCloseBehaviorError(null);
    void onSetTrayPrefs({ closeBehavior: value }).catch((error: unknown) => {
      setCloseBehaviorError(stripIpcError(error));
    });
  };

  const handleTrayAlwaysShow = (checked: boolean): void => {
    setTrayAlwaysError(null);
    void onSetTrayPrefs({ alwaysShow: checked }).catch((error: unknown) => {
      setTrayAlwaysError(stripIpcError(error));
    });
  };

  const handleNewWindow = (): void => {
    setNewWindowError(null);
    void onNewWindow().catch((error: unknown) => {
      setNewWindowError(stripIpcError(error));
    });
  };

  const handleOpenUpdateUrl = (url: string): void => {
    setUpdateActionError(null);
    void onOpenExternal(url).catch((error: unknown) => {
      setUpdateActionError(stripIpcError(error));
    });
  };

  const handleCheckUpdate = (): void => {
    setUpdateActionError(null);
    void onCheckUpdate().catch((error: unknown) => {
      setUpdateActionError(stripIpcError(error));
    });
  };

  const handleDownloadUpdate = (revision: number): void => {
    setUpdateActionError(null);
    void onDownloadUpdate(revision).catch((error: unknown) => {
      setUpdateActionError(stripIpcError(error));
    });
  };

  const handleCancelDownload = (): void => {
    setUpdateActionError(null);
    void onCancelDownload().catch((error: unknown) => {
      setUpdateActionError(stripIpcError(error));
    });
  };

  const handleRequestInstall = async (revision: number): Promise<void> => {
    if (installing) return;
    setInstalling(true);
    setUpdateActionError(null);
    try {
      const counts = await onGetActivity();
      if (counts.total > 0) {
        setInstallConfirm({ revision, activeCount: counts.total });
        return;
      }
      await onInstallUpdate(revision);
    } catch (error) {
      setUpdateActionError(stripIpcError(error));
    } finally {
      setInstalling(false);
    }
  };

  const handleOpenChromium = (): void => {
    setChromiumError(false);
    void onOpenChromiumLicenses().catch(() => setChromiumError(true));
  };

  const pickTarget = async (): Promise<void> => {
    if (busy) return;
    setChangeError(null);
    try {
      const picked = await onPickHomeFolder();
      if (picked === null) return;
      const inspection = await onInspectHomeTarget(picked);
      setChangeDialog({ target: picked, inspection });
      if (inspection.ok) {
        setMode(inspection.recommendedMode);
        setRemoveOld(false);
      }
    } catch (error) {
      setChangeError(formatChangeError(error, t));
    }
  };

  const confirmChange = async (): Promise<void> => {
    if (busy || changeDialog === null || !changeDialog.inspection.ok) return;
    setBusy(true);
    setChangeError(null);
    try {
      const changed = await onChangeHome({
        target: changeDialog.inspection.target,
        mode,
        ...(mode === "migrate" ? { removeOld } : {}),
      });
      if (!changed) setBusy(false);
    } catch (error) {
      setBusy(false);
      setChangeError(formatChangeError(error, t));
    }
  };

  const closeDialog = (open: boolean): void => {
    if (!open && !busy) {
      setChangeDialog(null);
      setChangeError(null);
    }
  };

  const path = (value: string | undefined) =>
    value === undefined ? undefined : <span className="font-mono text-code break-all select-text">{value}</span>;

  const isEnvControlled = paths?.source === "env";
  const dataTitle = (
    <span className="inline-flex items-center gap-2">
      <span>{t("shell.about.dataFolder")}</span>
      {paths?.source === "env" ? (
        <Badge variant="secondary" className="font-mono">
          {t("shell.about.sourceEnv")}
        </Badge>
      ) : paths?.source === "custom" ? (
        <Badge variant="outline">{t("shell.about.sourceCustom")}</Badge>
      ) : null}
    </span>
  );

  const appTitle = (
    <span className="inline-flex items-center gap-2">
      <span>{t("shell.about.appName")}</span>
      <Badge variant="secondary" data-install-mode={updateState.installMode}>
        {t(MODE_KEYS[updateState.installMode])}
      </Badge>
    </span>
  );

  const updateDescription = (() => {
    switch (updateState.status) {
      case "unsupported":
        if (updateState.installMode === "macos" || updateState.installMode === "linux")
          return t(updateState.installMode === "macos" ? "shell.about.manualMac" : "shell.about.manualLinux", {
            arch: updateState.architecture ?? "",
          });
        if (updateState.reason === "manual") return t("shell.about.updateManualOnly");
        return t(
          updateState.reason === "unpackaged" ? "shell.about.updateUnpackaged" : "shell.about.updateUnconfigured",
        );
      case "idle":
        if (updateState.checkedAt !== undefined) {
          const formatted = new Intl.DateTimeFormat(locale, {
            hour: "2-digit",
            minute: "2-digit",
            hourCycle: "h23",
          }).format(updateState.checkedAt);
          return t("shell.about.updateCheckedAt", { time: formatted });
        }
        return t("shell.about.updateIdle");
      case "checking":
        return t("shell.about.updateChecking");
      case "available":
        return t(updateState.canAutoInstall ? "shell.about.updateAvailable" : "shell.about.updateAvailableManual", {
          version: updateState.version,
        });
      case "downloading":
        return t("shell.about.updateDownloading", { version: updateState.version, percent: updateState.percent });
      case "ready":
        return t("shell.about.updateReady", { version: updateState.version });
      case "error":
        return t("shell.about.updateError");
    }
  })();

  const extraSections = renderSlot("about.section", {});
  const localeLabel = locale === "en-US" ? t("shell.about.languageEn") : t("shell.about.languageZh");

  return (
    <div className="flex flex-col gap-6">
      <SettingGroup>
        <SettingRow title={appTitle} description={t("shell.about.version", { version: appVersion })} />
      </SettingGroup>

      <SettingGroup title={t("shell.about.languageTitle")}>
        <SettingRow title={t("shell.about.languageLabel")} description={t("shell.about.languageDescription")}>
          <Select
            value={locale}
            onValueChange={(value) => {
              if (value === "zh-CN" || value === "en-US") onSetLocale(value satisfies Locale);
            }}
          >
            <SelectTrigger size="sm" aria-label={t("shell.about.languageLabel")} className="min-w-36">
              <SelectValue>{localeLabel}</SelectValue>
            </SelectTrigger>
            <SelectContent align="end" aria-label={t("shell.about.languageLabel")}>
              <SelectItem value="zh-CN">{t("shell.about.languageZh")}</SelectItem>
              <SelectItem value="en-US">{t("shell.about.languageEn")}</SelectItem>
            </SelectContent>
          </Select>
        </SettingRow>
      </SettingGroup>

      <SettingGroup title={t("shell.about.windowTrayTitle")}>
        <SettingRow
          title={t("shell.about.closeBehavior")}
          description={t("shell.about.closeBehaviorDescription")}
          below={
            closeBehaviorError !== null ? (
              <RowError>{t("shell.about.actionFailed", { reason: closeBehaviorError })}</RowError>
            ) : undefined
          }
        >
          <Select
            value={trayPrefs.closeBehavior}
            onValueChange={(value) => {
              if (value === "when_busy" || value === "tray" || value === "quit") {
                handleCloseBehavior(value);
              }
            }}
          >
            <SelectTrigger size="sm" aria-label={t("shell.about.closeBehavior")} className="min-w-48">
              <SelectValue>{t(CLOSE_BEHAVIOR_KEYS[trayPrefs.closeBehavior])}</SelectValue>
            </SelectTrigger>
            <SelectContent align="end" aria-label={t("shell.about.closeBehavior")}>
              <SelectItem value="when_busy">{t("shell.about.closeWhenBusy")}</SelectItem>
              <SelectItem value="tray">{t("shell.about.closeTray")}</SelectItem>
              <SelectItem value="quit">{t("shell.about.closeQuit")}</SelectItem>
            </SelectContent>
          </Select>
        </SettingRow>
        <SettingRow
          title={t("shell.about.trayAlwaysShow")}
          description={t("shell.about.trayAlwaysShowDescription")}
          below={
            trayAlwaysError !== null ? (
              <RowError>{t("shell.about.actionFailed", { reason: trayAlwaysError })}</RowError>
            ) : undefined
          }
        >
          <Switch
            aria-label={t("shell.about.trayAlwaysShow")}
            checked={trayPrefs.alwaysShow}
            onCheckedChange={handleTrayAlwaysShow}
          />
        </SettingRow>
        <SettingRow
          title={t("shell.about.newWindow")}
          description={t("shell.about.newWindowDescription")}
          below={
            newWindowError !== null ? (
              <RowError>{t("shell.about.actionFailed", { reason: newWindowError })}</RowError>
            ) : undefined
          }
        >
          <Button variant="outline" size="sm" onClick={handleNewWindow}>
            <AppWindow className="size-3.5" aria-hidden="true" />
            {t("shell.about.newWindowButton")}
          </Button>
        </SettingRow>
      </SettingGroup>

      <SettingGroup title={t("shell.about.updateTitle")}>
        <SettingRow
          title={t("shell.about.updateRow")}
          description={updateDescription}
          below={
            updateState.status === "downloading" || updateActionError !== null || updateState.status === "error" ? (
              <div className="flex flex-col gap-1.5 pt-1">
                {updateState.status === "downloading" ? (
                  <Progress
                    value={updateState.percent}
                    aria-label={t("shell.about.updateProgressAria")}
                    className="w-full"
                  />
                ) : null}
                {updateActionError !== null ? (
                  <RowError>{t("shell.about.actionFailed", { reason: updateActionError })}</RowError>
                ) : null}
                {updateState.status === "error" ? <RowError>{updateState.message}</RowError> : null}
              </div>
            ) : undefined
          }
        >
          <div className="flex flex-wrap items-center gap-2">
            {(updateState.status === "unsupported" || updateState.status === "error") && updateState.downloadPageUrl ? (
              <Button
                variant="outline"
                size="sm"
                onClick={() => handleOpenUpdateUrl(updateState.downloadPageUrl ?? "")}
              >
                <ExternalLink className="size-3.5" aria-hidden="true" />
                {t("shell.about.updateOpenDownload")}
              </Button>
            ) : null}
            {updateState.status === "available" ? (
              <>
                {updateState.canAutoInstall ? (
                  <Button size="sm" onClick={() => handleDownloadUpdate(updateState.revision)}>
                    {t("shell.about.updateDownload")}
                  </Button>
                ) : (
                  <Button size="sm" onClick={() => handleOpenUpdateUrl(updateState.downloadPageUrl)}>
                    <ExternalLink className="size-3.5" aria-hidden="true" />
                    {t("shell.about.updateOpenDownload")}
                  </Button>
                )}
                {updateState.canAutoInstall || updateState.notesUrl !== updateState.downloadPageUrl ? (
                  <Button variant="outline" size="sm" onClick={() => handleOpenUpdateUrl(updateState.notesUrl)}>
                    {t("shell.about.updateReleaseNotes")}
                  </Button>
                ) : null}
              </>
            ) : updateState.status === "downloading" ? (
              <Button variant="outline" size="sm" onClick={handleCancelDownload}>
                {t("shell.about.updateCancel")}
              </Button>
            ) : updateState.status === "ready" ? (
              <>
                <Button size="sm" disabled={installing} onClick={() => void handleRequestInstall(updateState.revision)}>
                  {installing ? <Spinner /> : <RefreshCw className="size-3.5" aria-hidden="true" />}
                  {t("shell.about.updateInstall")}
                </Button>
                <Button variant="outline" size="sm" onClick={() => handleOpenUpdateUrl(updateState.notesUrl)}>
                  {t("shell.about.updateReleaseNotes")}
                </Button>
              </>
            ) : updateState.status === "unsupported" && updateState.downloadPageUrl ? null : (
              <Button
                variant="outline"
                size="sm"
                disabled={updateState.status === "unsupported" || updateState.status === "checking"}
                onClick={handleCheckUpdate}
              >
                {updateState.status === "checking" ? <Spinner /> : null}
                {t("shell.about.updateCheck")}
              </Button>
            )}
          </div>
        </SettingRow>
      </SettingGroup>

      <SettingGroup title={t("shell.about.storageTitle")}>
        <SettingRow
          title={dataTitle}
          description={path(paths?.root)}
          below={changeDialog === null && changeError !== null ? <RowError>{changeError}</RowError> : undefined}
        >
          <div className="flex items-center gap-2">
            {isEnvControlled ? (
              <Tooltip>
                <TooltipTrigger render={<span className="inline-flex" />}>
                  <Button variant="outline" size="sm" disabled focusableWhenDisabled onClick={() => void pickTarget()}>
                    {t("shell.about.changeLocation")}
                  </Button>
                </TooltipTrigger>
                <TooltipContent>{t("shell.about.errorEnv")}</TooltipContent>
              </Tooltip>
            ) : (
              <Button variant="outline" size="sm" disabled={paths === null || busy} onClick={() => void pickTarget()}>
                {t("shell.about.changeLocation")}
              </Button>
            )}
            <Button variant="outline" size="sm" onClick={() => onOpenFolder("root")}>
              {t("shell.about.openFolder")}
            </Button>
          </div>
        </SettingRow>
        <SettingRow title={t("shell.about.logsFolder")} description={path(paths?.logs)}>
          <Button variant="outline" size="sm" onClick={() => onOpenFolder("logs")}>
            {t("shell.about.openFolder")}
          </Button>
        </SettingRow>
      </SettingGroup>

      {extraSections}

      <SettingGroup title={t(projectUrl === null ? "shell.about.licenseTitle" : "shell.about.legalTitle")}>
        <SettingRow title={t("shell.about.license")}>
          <span className="text-muted-foreground">{license}</span>
        </SettingRow>
        <SettingRow
          title={t("shell.about.thirdPartyLicenses")}
          description={t("shell.about.thirdPartyLicensesDescription")}
          below={chromiumError ? <RowError>{t("shell.about.chromiumLicensesFailed")}</RowError> : undefined}
        >
          <div className="flex items-center gap-2">
            <Button variant="outline" size="sm" onClick={() => setLicensesOpen(true)}>
              {t("shell.about.viewLicenses")}
            </Button>
            <Button variant="outline" size="sm" onClick={handleOpenChromium}>
              <ExternalLink className="size-3.5" aria-hidden="true" />
              {t("shell.about.chromiumLicenses")}
            </Button>
          </div>
        </SettingRow>
        {projectUrl === null ? null : (
          <SettingRow
            title={t("shell.about.project")}
            below={linkFailed ? <RowError>{t("shell.about.openLinkFailed")}</RowError> : undefined}
          >
            <Button variant="link" className="h-auto p-0 select-text" onClick={openProject}>
              {projectUrl}
            </Button>
          </SettingRow>
        )}
      </SettingGroup>

      <LicensesDialog
        open={licensesOpen}
        t={t}
        onOpenChange={setLicensesOpen}
        onOpenExternal={onOpenExternal}
        onOpenChromiumLicenses={onOpenChromiumLicenses}
      />

      <ConfirmDialog
        open={installConfirm !== null}
        title={t("shell.about.updateBusyTitle")}
        description={
          installConfirm !== null
            ? t("shell.about.updateBusyDescription", { count: installConfirm.activeCount })
            : undefined
        }
        cancelLabel={t("shell.about.cancel")}
        confirmLabel={t("shell.about.updateBusyConfirm")}
        confirmVariant="destructive"
        onOpenChange={(open) => {
          if (!open) setInstallConfirm(null);
        }}
        onConfirm={async () => {
          if (installConfirm === null) return;
          const rev = installConfirm.revision;
          if (updateState.status !== "ready" || updateState.revision !== rev) {
            setInstallConfirm(null);
            return;
          }
          setUpdateActionError(null);
          try {
            await onInstallUpdate(rev);
            setInstallConfirm(null);
          } catch (error) {
            setUpdateActionError(stripIpcError(error));
            setInstallConfirm(null);
            throw error;
          }
        }}
      />

      <Dialog open={changeDialog !== null} onOpenChange={closeDialog}>
        <DialogContent
          className="sm:max-w-md"
          {...(busy ? { showCloseButton: false } : { showCloseButton: true, closeLabel: t("shell.about.cancel") })}
        >
          <DialogHeader className="pr-10">
            <DialogTitle>{t("shell.about.changeTitle")}</DialogTitle>
          </DialogHeader>
          {changeDialog === null ? null : (
            <div className="flex flex-col gap-4">
              <Item variant="muted" size="sm">
                <ItemContent>
                  <ItemDescription className="line-clamp-none text-xs">{t("shell.about.targetPath")}</ItemDescription>
                  <ItemTitle className="line-clamp-none w-full font-mono text-code font-normal break-all select-text">
                    {changeDialog.inspection.ok ? changeDialog.inspection.target : changeDialog.target}
                  </ItemTitle>
                </ItemContent>
              </Item>

              {!changeDialog.inspection.ok ? (
                <RowError>{t(REJECT_KEYS[changeDialog.inspection.reason])}</RowError>
              ) : (
                <>
                  {changeDialog.inspection.state === "has_sokami_data" ? (
                    <Badge variant="secondary" className="w-fit">
                      {t("shell.about.targetHasData")}
                    </Badge>
                  ) : changeDialog.inspection.dedicatedSubdirectory ? (
                    <Badge variant="outline" className="w-fit">
                      {t("shell.about.targetNonEmpty")}
                    </Badge>
                  ) : null}

                  <RadioGroup
                    aria-label={t("shell.about.changeTitle")}
                    value={mode}
                    disabled={busy}
                    onValueChange={(value) => {
                      if (value === "migrate" || value === "switch") setMode(value);
                    }}
                  >
                    {changeDialog.inspection.state === "empty" ? (
                      <FieldLabel htmlFor="sokami-home-mode-migrate" className="w-full cursor-pointer">
                        <Field orientation="horizontal">
                          <FieldContent>
                            <FieldTitle>{t("shell.about.modeMigrate")}</FieldTitle>
                          </FieldContent>
                          <RadioGroupItem id="sokami-home-mode-migrate" value="migrate" />
                        </Field>
                      </FieldLabel>
                    ) : null}
                    <FieldLabel htmlFor="sokami-home-mode-switch" className="w-full cursor-pointer">
                      <Field orientation="horizontal">
                        <FieldContent>
                          <FieldTitle>{t("shell.about.modeSwitch")}</FieldTitle>
                        </FieldContent>
                        <RadioGroupItem id="sokami-home-mode-switch" value="switch" />
                      </Field>
                    </FieldLabel>
                  </RadioGroup>
                  {mode === "switch" ? (
                    <p className="text-xs leading-relaxed text-muted-foreground">{t("shell.about.switchDpapiNote")}</p>
                  ) : null}

                  {mode === "migrate" && !changeDialog.inspection.canRemoveOld ? (
                    <p className="text-xs leading-relaxed text-muted-foreground">{t("shell.about.keepOld")}</p>
                  ) : null}
                  {mode === "migrate" &&
                  changeDialog.inspection.state === "empty" &&
                  changeDialog.inspection.canRemoveOld ? (
                    <Field orientation="horizontal" className="rounded-lg border border-border px-3 py-2">
                      <FieldLabel htmlFor="sokami-home-remove-old" className="cursor-pointer font-normal">
                        {t("shell.about.removeOld")}
                      </FieldLabel>
                      <Switch
                        id="sokami-home-remove-old"
                        checked={removeOld}
                        disabled={busy}
                        onCheckedChange={setRemoveOld}
                      />
                    </Field>
                  ) : null}
                </>
              )}

              {changeError !== null ? <RowError>{changeError}</RowError> : null}
            </div>
          )}
          <DialogFooter>
            <Button variant="outline" size="sm" disabled={busy} onClick={() => closeDialog(false)}>
              {t("shell.about.cancel")}
            </Button>
            {changeDialog !== null && !changeDialog.inspection.ok ? (
              <Button size="sm" disabled={busy} onClick={() => void pickTarget()}>
                {t("shell.about.repick")}
              </Button>
            ) : (
              <Button size="sm" disabled={busy} onClick={() => void confirmChange()}>
                {busy ? (
                  <>
                    <Spinner />
                    {t("shell.about.migrating")}
                  </>
                ) : (
                  t("shell.about.confirmAndRestart")
                )}
              </Button>
            )}
          </DialogFooter>
        </DialogContent>
      </Dialog>
    </div>
  );
}
