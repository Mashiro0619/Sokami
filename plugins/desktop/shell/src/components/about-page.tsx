// The about page of the settings view: the application, its data/log directories (with custom home migration),
// and its licence and source.

import type { HomeChangeMode, HomeTargetInspection, HomeTargetRejectReason } from "@sokami/desktop-native";
import { Badge } from "@sokami/ui-desktop/components/badge";
import { Button } from "@sokami/ui-desktop/components/button";
import { Dialog, DialogContent, DialogFooter, DialogHeader, DialogTitle } from "@sokami/ui-desktop/components/dialog";
import { Field, FieldContent, FieldLabel, FieldTitle } from "@sokami/ui-desktop/components/field";
import { Item, ItemContent, ItemDescription, ItemTitle } from "@sokami/ui-desktop/components/item";
import { RadioGroup, RadioGroupItem } from "@sokami/ui-desktop/components/radio-group";
import { Spinner } from "@sokami/ui-desktop/components/spinner";
import { Switch } from "@sokami/ui-desktop/components/switch";
import { Tooltip, TooltipContent, TooltipTrigger } from "@sokami/ui-desktop/components/tooltip";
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
  drive_root: "shell.about.rejectDriveRoot",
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
        <Badge variant="secondary" className="font-mono">
          {t("shell.about.sourceEnv")}
        </Badge>
      ) : paths?.source === "custom" ? (
        <Badge variant="outline">{t("shell.about.sourceCustom")}</Badge>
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
      <SettingGroup title={t(projectUrl === null ? "shell.about.licenseTitle" : "shell.about.legalTitle")}>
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
                  ) : changeDialog.inspection.state === "non_empty" ? (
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

                  {mode === "migrate" && changeDialog.inspection.state === "empty" ? (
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
