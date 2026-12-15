// Settings page for Computer Use (`agent-desktop`): Doctor diagnostics, one-click install, and custom binary path.

import type { ConnectionState } from "@sokami/desktop-connection";
import type { SlotComponentProps } from "@sokami/desktop-slots";
import type { ComputerUseDoctorReport } from "@sokami/host-computer-use/protocol";
import type { Source } from "@sokami/store";
import { Badge } from "@sokami/ui-desktop/components/badge";
import { Button } from "@sokami/ui-desktop/components/button";
import { Card, CardContent, CardDescription, CardHeader, CardTitle } from "@sokami/ui-desktop/components/card";
import { Input } from "@sokami/ui-desktop/components/input";
import { Separator } from "@sokami/ui-desktop/components/separator";
import { CheckCircle2, Download, RefreshCw, ShieldCheck, XCircle } from "lucide-react";
import { useEffect, useState } from "react";

export interface ComputerUseDoctorStoreState {
  readonly loading: boolean;
  readonly installing: boolean;
  readonly checked: boolean;
  readonly error: string | null;
  readonly report: ComputerUseDoctorReport | null;
}

export interface ComputerUseSettingsInjected {
  sources: {
    connection: Source<ConnectionState>;
    doctor: Source<ComputerUseDoctorStoreState>;
    binaryPath: Source<string | undefined>;
  };
  onRefreshDoctor(): Promise<void>;
  onInstallBinary(): Promise<void>;
  onSaveBinaryPath(path: string): Promise<void>;
}

export type ComputerUseSettingsProps = SlotComponentProps<
  "settings.page",
  // biome-ignore lint/complexity/noBannedTypes: no child slots.
  {},
  undefined,
  ComputerUseSettingsInjected
>;

export function ComputerUseSettingsPage({
  useConnection,
  useDoctor,
  useBinaryPath,
  onRefreshDoctor,
  onInstallBinary,
  onSaveBinaryPath,
  t,
}: ComputerUseSettingsProps) {
  const conn = useConnection();
  const state = useDoctor();
  const configuredPath = useBinaryPath();
  const [draftPath, setDraftPath] = useState(configuredPath ?? "");

  useEffect(() => {
    setDraftPath(configuredPath ?? "");
  }, [configuredPath]);

  useEffect(() => {
    if (conn.state === "connected" && !state.checked && !state.loading) {
      void onRefreshDoctor();
    }
  }, [conn.state, state.checked, state.loading, onRefreshDoctor]);

  const report = state.report;
  const connected = conn.state === "connected";

  const sourceLabel = (src: ComputerUseDoctorReport["binarySource"]): string => {
    if (src === "configured") return t("computer-use.settings.sourceConfigured");
    if (src === "managed") return t("computer-use.settings.sourceManaged");
    if (src === "path") return t("computer-use.settings.sourcePath");
    return t("computer-use.settings.sourceMissing");
  };

  const permLabel = (val: boolean | null): string => {
    if (val === true) return t("computer-use.settings.permGranted");
    if (val === false) return t("computer-use.settings.permDenied");
    return t("computer-use.settings.permUnknown");
  };

  return (
    <div className="flex flex-col gap-5 pb-6">
      <div className="space-y-1">
        <h2 className="text-base font-semibold tracking-tight">{t("computer-use.settings.title")}</h2>
        <p className="text-sm text-muted-foreground">{t("computer-use.settings.subtitle")}</p>
      </div>

      <Card>
        <CardHeader className="flex flex-row items-center justify-between gap-3">
          <div className="space-y-1">
            <CardTitle className="flex items-center gap-2 text-sm">
              <span>{t("computer-use.settings.statusTitle")}</span>
              {report !== null ? (
                <Badge variant={report.binaryFound ? "secondary" : "outline"} className="gap-1">
                  {report.binaryFound ? (
                    <CheckCircle2 className="size-3 text-emerald-500" />
                  ) : (
                    <XCircle className="size-3 text-amber-500" />
                  )}
                  {report.binaryFound
                    ? t("computer-use.settings.installedBadge")
                    : t("computer-use.settings.missingBadge")}
                </Badge>
              ) : null}
            </CardTitle>
          </div>
          <div className="flex items-center gap-2">
            <Button
              type="button"
              variant="outline"
              size="sm"
              disabled={!connected || state.loading || state.installing}
              onClick={() => void onRefreshDoctor()}
            >
              <RefreshCw className={`mr-1.5 size-3.5 ${state.loading ? "animate-spin" : ""}`} />
              {t("computer-use.settings.recheck")}
            </Button>
            <Button
              type="button"
              size="sm"
              disabled={!connected || state.installing}
              onClick={() => void onInstallBinary()}
            >
              <Download className="mr-1.5 size-3.5" />
              {state.installing ? t("computer-use.settings.installing") : t("computer-use.settings.install")}
            </Button>
          </div>
        </CardHeader>
        <CardContent className="space-y-3 text-xs">
          {state.error !== null ? (
            <div className="rounded-md border border-destructive/30 bg-destructive/10 px-3 py-2 text-destructive">
              {t("computer-use.settings.doctorFailed", { message: state.error })}
            </div>
          ) : null}
          {report !== null ? (
            <div className="grid grid-cols-2 gap-x-6 gap-y-2">
              <div className="text-muted-foreground">{t("computer-use.settings.platform")}</div>
              <div className="font-mono">
                {report.platform} / {report.arch}
              </div>

              <div className="text-muted-foreground">{t("computer-use.settings.binarySource")}</div>
              <div>{sourceLabel(report.binarySource)}</div>

              <div className="text-muted-foreground">{t("computer-use.settings.version")}</div>
              <div className="font-mono">{report.binaryVersion ?? `— (v${report.recommendedVersion})`}</div>

              <div className="text-muted-foreground">{t("computer-use.settings.binaryPath")}</div>
              <div className="truncate font-mono" title={report.binaryPath ?? ""}>
                {report.binaryPath ?? "—"}
              </div>

              <div className="text-muted-foreground">{t("computer-use.settings.accessibility")}</div>
              <div>{permLabel(report.accessibilityGranted)}</div>

              <div className="text-muted-foreground">{t("computer-use.settings.screenRecording")}</div>
              <div>{permLabel(report.screenRecordingGranted)}</div>

              <div className="text-muted-foreground">{t("computer-use.settings.selfGuard")}</div>
              <div>
                {t("computer-use.settings.selfGuardValue", {
                  pids: report.selfPidsCount,
                  hwnds: report.selfHwndsCount,
                })}
              </div>
            </div>
          ) : null}

          {report !== null && report.notes.length > 0 ? (
            <>
              <Separator />
              <ul className="list-disc space-y-1 pl-4 text-muted-foreground">
                {report.notes.map((note) => (
                  <li key={note}>{note}</li>
                ))}
              </ul>
            </>
          ) : null}
        </CardContent>
      </Card>

      <Card>
        <CardHeader>
          <CardTitle className="text-sm">{t("computer-use.settings.customPathTitle")}</CardTitle>
          <CardDescription className="text-xs">{t("computer-use.settings.customPathDesc")}</CardDescription>
        </CardHeader>
        <CardContent className="flex items-center gap-2">
          <Input
            value={draftPath}
            disabled={!connected}
            aria-label={t("computer-use.settings.customPathTitle")}
            placeholder={t("computer-use.settings.customPathPlaceholder")}
            onChange={(e) => setDraftPath(e.target.value)}
          />
          <Button
            type="button"
            variant="secondary"
            size="sm"
            disabled={!connected || draftPath === (configuredPath ?? "")}
            onClick={() => void onSaveBinaryPath(draftPath.trim())}
          >
            {t("computer-use.settings.savePath")}
          </Button>
        </CardContent>
      </Card>

      <Card>
        <CardHeader>
          <CardTitle className="flex items-center gap-2 text-sm">
            <ShieldCheck className="size-4 text-emerald-500" />
            <span>{t("computer-use.settings.guardTitle")}</span>
          </CardTitle>
        </CardHeader>
        <CardContent>
          <ul className="list-disc space-y-1.5 pl-4 text-xs text-muted-foreground">
            <li>{t("computer-use.settings.guard1")}</li>
            <li>{t("computer-use.settings.guard2")}</li>
            <li>{t("computer-use.settings.guard3")}</li>
            <li>{t("computer-use.settings.guard4")}</li>
          </ul>
        </CardContent>
      </Card>
    </div>
  );
}
