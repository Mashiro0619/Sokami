// The about page of the settings view: the application, its data/log directories (with custom home migration),
// and its licence and source.

import type { HomeChangeMode, HomeTargetInspection, HomeTargetRejectReason } from "@sokami/desktop-native";
import { Badge } from "@sokami/ui-desktop/components/badge";
import { Button } from "@sokami/ui-desktop/components/button";
import { Dialog, DialogContent, DialogFooter, DialogHeader, DialogTitle } from "@sokami/ui-desktop/components/dialog";
import { Spinner } from "@sokami/ui-desktop/components/spinner";
import { Switch } from "@sokami/ui-desktop/components/switch";
import { RowError } from "@sokami/ui-desktop/composed/row-error";
import { SettingGroup, SettingRow } from "@sokami/ui-desktop/composed/setting-row";
import { useState } from "react";
import type { AboutPageProps } from "../entries.ts";
import type { ShellMessageKey } from "../locales/zh-CN.ts";

const REJECT_KEYS: Record<HomeTargetRejectReason, ShellMessageKey> = {
  not_absolute: "shell.about.rejectNotAbsolute",
  same_as_current: "shell.about.rejectSame",
  inside_current: "shell.about.rejectInside",
  contains_current: "shell.about.rejectContains",
  not_directory: "shell.about.rejectNotDir",
  inaccessible: "shell.about.rejectInaccessible",
};

const IPC_ERROR_PREFIX = /^Error invoking remote method '[^']+':\s*(?:Error:\s*)?/;
const HOME_CHANGE_PREFIX = "sokami.home_change.";

function formatChangeError(error: unknown, t: AboutPageProps["t"]): string {
  const raw = (error instanceof Error ? error.message : String(error)).replace(IPC_ERROR_PREFIX, "").trim();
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

/** Has no loading and no empty state: the paths simply appear when they arrive. */
export function AboutPage({
  t,
  appVersion,
  license,
  projectUrl,
  useStore,
  onOpenFolder,
  onPickHomeFolder,
  onInspectHomeTarget,
  onChangeHome,
  onOpenProject,
}: AboutPageProps) {
  const paths = useStore((state) => state.paths);
  const [linkFailed, setLinkFailed] = useState(false);
  const [changeDialog, setChangeDialog] = useState<ChangeDialogState | null>(null);
  const [mode, setMode] = useState<HomeChangeMode>("migrate");
  const [removeOld, setRemoveOld] = useState(false);
  const [busy, setBusy] = useState(false);
  const [changeError, setChangeError] = useState<string | null>(null);

  const openProject = (): void => {
    onOpenProject().then(
      () => setLinkFailed(false),
      () => setLinkFailed(true),
    );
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
        <Badge variant="secondary" className="font-mono text-[11px] font-normal">
          {t("shell.about.sourceEnv")}
        </Badge>
      ) : paths?.source === "custom" ? (
        <Badge variant="outline" className="text-[11px] font-normal">
          {t("shell.about.sourceCustom")}
        </Badge>
      ) : null}
    </span>
  );

  return (
    <div className="flex flex-col gap-6">
      <SettingGroup>
        <SettingRow title={t("shell.about.appName")} description={t("shell.about.version", { version: appVersion })} />
      </SettingGroup>
      <SettingGroup title={t("shell.about.storageTitle")}>
        <SettingRow
          title={dataTitle}
          description={path(paths?.root)}
          below={changeDialog === null && changeError !== null ? <RowError>{changeError}</RowError> : undefined}
        >
          <div className="flex items-center gap-2">
            <Button
              variant="outline"
              size="sm"
              disabled={paths === null || isEnvControlled || busy}
              onClick={() => void pickTarget()}
            >
              {t("shell.about.changeLocation")}
            </Button>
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
      <SettingGroup title={t("shell.about.legalTitle")}>
        <SettingRow title={t("shell.about.license")}>
          <span className="text-muted-foreground">{license}</span>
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

      <Dialog open={changeDialog !== null} onOpenChange={closeDialog}>
        <DialogContent
          className="sm:max-w-md"
          {...(busy ? { showCloseButton: false } : { showCloseButton: true, closeLabel: t("shell.about.cancel") })}
        >
          <DialogHeader>
            <DialogTitle>{t("shell.about.changeTitle")}</DialogTitle>
          </DialogHeader>
          {changeDialog === null ? null : (
            <div className="flex flex-col gap-4">
              <div className="rounded-lg border border-border bg-muted/40 px-3 py-2">
                <div className="text-xs text-muted-foreground">{t("shell.about.targetPath")}</div>
                <div className="mt-1 font-mono text-code break-all select-text">
                  {changeDialog.inspection.ok ? changeDialog.inspection.target : changeDialog.target}
                </div>
              </div>

              {!changeDialog.inspection.ok ? (
                <RowError>{t(REJECT_KEYS[changeDialog.inspection.reason])}</RowError>
              ) : (
                <>
                  {changeDialog.inspection.state === "has_sokami_data" ? (
                    <Badge variant="secondary" className="w-fit font-normal">
                      {t("shell.about.targetHasData")}
                    </Badge>
                  ) : changeDialog.inspection.state === "non_empty" ? (
                    <Badge variant="outline" className="w-fit font-normal">
                      {t("shell.about.targetNonEmpty")}
                    </Badge>
                  ) : null}

                  <fieldset aria-label={t("shell.about.changeTitle")} className="flex flex-col gap-2 border-0 p-0">
                    {changeDialog.inspection.state === "empty" ? (
                      <button
                        type="button"
                        aria-pressed={mode === "migrate"}
                        disabled={busy}
                        onClick={() => setMode("migrate")}
                        className={`flex items-center justify-between rounded-lg border px-3 py-2.5 text-left text-sm transition-colors ${
                          mode === "migrate"
                            ? "border-foreground/40 bg-accent text-foreground"
                            : "border-border text-muted-foreground hover:bg-muted/40"
                        }`}
                      >
                        <span className="font-medium">{t("shell.about.modeMigrate")}</span>
                      </button>
                    ) : null}
                    <button
                      type="button"
                      aria-pressed={mode === "switch"}
                      disabled={busy}
                      onClick={() => setMode("switch")}
                      className={`flex items-center justify-between rounded-lg border px-3 py-2.5 text-left text-sm transition-colors ${
                        mode === "switch"
                          ? "border-foreground/40 bg-accent text-foreground"
                          : "border-border text-muted-foreground hover:bg-muted/40"
                      }`}
                    >
                      <span className="font-medium">{t("shell.about.modeSwitch")}</span>
                    </button>
                  </fieldset>

                  {mode === "migrate" && changeDialog.inspection.state === "empty" ? (
                    <div className="flex items-center justify-between rounded-lg border border-border px-3 py-2">
                      <span className="text-sm text-foreground">{t("shell.about.removeOld")}</span>
                      <Switch
                        aria-label={t("shell.about.removeOld")}
                        checked={removeOld}
                        disabled={busy}
                        onCheckedChange={setRemoveOld}
                      />
                    </div>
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
                    <Spinner className="mr-1.5 size-3.5" />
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
