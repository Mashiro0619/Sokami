// Multi-source external plugin install/link dialog built strictly on official shadcn `base-nova` primitives.
// 3 steps: Select source (local / link / archive / git) -> Inspect & review trust -> Live progress & log tail.

import type { Translate } from "@sokami/desktop-i18n";
import type { PluginInspectResult, PluginInstallSource, PluginSummary } from "@sokami/host-plugin-manager/protocol";
import { Alert, AlertDescription, AlertTitle } from "@sokami/ui-desktop/components/alert";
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
import { Input } from "@sokami/ui-desktop/components/input";
import { Label } from "@sokami/ui-desktop/components/label";
import { Progress } from "@sokami/ui-desktop/components/progress";
import { ScrollArea } from "@sokami/ui-desktop/components/scroll-area";
import { toast } from "@sokami/ui-desktop/components/sonner";
import { Spinner } from "@sokami/ui-desktop/components/spinner";
import { Tabs, TabsContent, TabsList, TabsTrigger } from "@sokami/ui-desktop/components/tabs";
import { RowError } from "@sokami/ui-desktop/composed/row-error";
import { FolderOpen, GitBranch, Link2, Package, Puzzle, ShieldAlert } from "lucide-react";
import { useEffect, useRef, useState } from "react";
import { type ActiveInstallJob, permissionLabelKey } from "../state.ts";

type SourceTab = "local" | "link" | "archive" | "git";

export interface InstallPluginDialogProps {
  readonly open: boolean;
  readonly t: Translate;
  readonly jobs: Readonly<Record<string, ActiveInstallJob>>;
  readonly onOpenChange: (open: boolean) => void;
  readonly onPickFolder: (title: string) => Promise<string | null>;
  readonly onPickArchive: (title: string, filterLabel: string) => Promise<string | null>;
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
  readonly onPendingBuilds: (plugin: PluginSummary) => void;
}

export function InstallPluginDialog({
  open,
  t,
  jobs,
  onOpenChange,
  onPickFolder,
  onPickArchive,
  onInspect,
  onInstall,
  onCancelInstall,
  onPendingBuilds,
}: InstallPluginDialogProps) {
  const [tab, setTab] = useState<SourceTab>("local");
  const [localPath, setLocalPath] = useState("");
  const [linkPath, setLinkPath] = useState("");
  const [archivePath, setArchivePath] = useState("");
  const [gitUrl, setGitUrl] = useState("");
  const [gitRef, setGitRef] = useState("");
  const [gitSubdir, setGitSubdir] = useState("");

  const [step, setStep] = useState<"source" | "review" | "progress">("source");
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [inspectedSource, setInspectedSource] = useState<PluginInstallSource | null>(null);
  const [inspected, setInspected] = useState<PluginInspectResult | null>(null);
  const [acceptRisk, setAcceptRisk] = useState(false);
  const [currentJobId, setCurrentJobId] = useState<string | null>(null);
  const cancelBtnRef = useRef<HTMLButtonElement>(null);
  const inspectSeqRef = useRef(0);
  const installSeqRef = useRef(0);

  useEffect(() => {
    if (!open) {
      inspectSeqRef.current += 1;
      installSeqRef.current += 1;
      setStep("source");
      setBusy(false);
      setError(null);
      setInspectedSource(null);
      setInspected(null);
      setAcceptRisk(false);
      setCurrentJobId(null);
    }
  }, [open]);

  // Focus Cancel by default on the full-trust review step.
  useEffect(() => {
    if (open && step === "review") {
      cancelBtnRef.current?.focus();
    }
  }, [open, step]);

  const buildSource = (): PluginInstallSource | null => {
    if (tab === "local") {
      const p = localPath.trim();
      return p === "" ? null : { kind: "local", path: p };
    }
    if (tab === "link") {
      const p = linkPath.trim();
      return p === "" ? null : { kind: "link", path: p };
    }
    if (tab === "archive") {
      const p = archivePath.trim();
      return p === "" ? null : { kind: "archive", path: p };
    }
    const url = gitUrl.trim();
    if (url === "") return null;
    const ref = gitRef.trim();
    const subdir = gitSubdir.trim();
    return {
      kind: "git",
      url,
      ...(ref !== "" ? { ref } : {}),
      ...(subdir !== "" ? { subdir } : {}),
    };
  };

  const handleInspect = async (): Promise<void> => {
    const source = buildSource();
    if (source === null || busy) return;
    const seq = ++inspectSeqRef.current;
    setBusy(true);
    setError(null);
    try {
      const res = await onInspect(source);
      if (inspectSeqRef.current !== seq) return;
      setInspectedSource(source);
      setInspected(res);
      setAcceptRisk(false);
      setStep("review");
    } catch (err) {
      if (inspectSeqRef.current !== seq) return;
      setError(err instanceof Error ? err.message : String(err));
    } finally {
      if (inspectSeqRef.current === seq) {
        setBusy(false);
      }
    }
  };

  const handleConfirmInstall = async (): Promise<void> => {
    if (inspectedSource === null || inspected === null || busy) return;
    if (!inspected.compatible && !acceptRisk) return;
    if (inspected.hasBundledBinaries && inspectedSource.kind === "archive") return;

    const seq = ++installSeqRef.current;
    const jobId = `job_${Date.now().toString(36)}_${Math.random().toString(36).slice(2, 8)}`;
    setCurrentJobId(jobId);
    setStep("progress");
    setBusy(true);
    setError(null);
    try {
      const res = await onInstall({
        source: inspectedSource,
        ...(acceptRisk ? { acceptRisk: true } : {}),
        ...(inspected.alreadyInstalled ? { overwrite: true } : {}),
        jobId,
      });
      if (installSeqRef.current !== seq) return;
      setBusy(false);
      onOpenChange(false);
      if (res.pendingBuilds.length > 0) {
        onPendingBuilds(res.plugin);
      }
    } catch (err) {
      if (installSeqRef.current !== seq) return;
      setBusy(false);
      setError(err instanceof Error ? err.message : String(err));
    }
  };

  const jobForDialog = currentJobId !== null && Object.hasOwn(jobs, currentJobId) ? (jobs[currentJobId] ?? null) : null;
  const canInspect = buildSource() !== null && !busy;
  const archiveBlocked = inspected?.hasBundledBinaries === true && inspectedSource?.kind === "archive";
  const canConfirm = inspected !== null && !busy && !archiveBlocked && (inspected.compatible || acceptRisk);
  const addedPermSet = new Set(inspected?.addedPermissions ?? []);

  return (
    <Dialog
      open={open}
      onOpenChange={(next, eventDetails) => {
        if (!next && busy) {
          eventDetails.cancel();
          return;
        }
        onOpenChange(next);
      }}
    >
      <DialogContent data-sokami-modal="plugin-install" className="sm:max-w-xl">
        <DialogHeader>
          <DialogTitle>{t("plugin-manager.install.title")}</DialogTitle>
          <DialogDescription>{t("plugin-manager.install.description")}</DialogDescription>
        </DialogHeader>

        {step === "source" ? (
          <div className="flex flex-col gap-3">
            <Tabs
              value={tab}
              onValueChange={(value) => {
                if (value === "local" || value === "link" || value === "archive" || value === "git") {
                  inspectSeqRef.current += 1;
                  setTab(value);
                  setError(null);
                }
              }}
            >
              <TabsList className="grid w-full grid-cols-4">
                <TabsTrigger value="local" className="gap-1.5 text-xs">
                  <FolderOpen className="size-3.5" aria-hidden="true" />
                  {t("plugin-manager.install.tab.local")}
                </TabsTrigger>
                <TabsTrigger value="link" className="gap-1.5 text-xs">
                  <Link2 className="size-3.5" aria-hidden="true" />
                  {t("plugin-manager.install.tab.link")}
                </TabsTrigger>
                <TabsTrigger value="archive" className="gap-1.5 text-xs">
                  <Package className="size-3.5" aria-hidden="true" />
                  {t("plugin-manager.install.tab.archive")}
                </TabsTrigger>
                <TabsTrigger value="git" className="gap-1.5 text-xs">
                  <GitBranch className="size-3.5" aria-hidden="true" />
                  {t("plugin-manager.install.tab.git")}
                </TabsTrigger>
              </TabsList>

              <TabsContent value="local" className="mt-3 flex flex-col gap-2">
                <Label htmlFor="pm-local-path">{t("plugin-manager.install.localLabel")}</Label>
                <div className="flex gap-2">
                  <Input
                    id="pm-local-path"
                    value={localPath}
                    onChange={(e) => setLocalPath(e.target.value)}
                    placeholder={t("plugin-manager.install.localPlaceholder")}
                    spellCheck={false}
                    className="font-mono text-xs"
                  />
                  <Button
                    type="button"
                    variant="outline"
                    onClick={() => {
                      void onPickFolder(t("plugin-manager.install.pickDirTitle")).then(
                        (picked) => {
                          if (picked !== null) setLocalPath(picked);
                        },
                        (err: unknown) => toast.error(err instanceof Error ? err.message : String(err)),
                      );
                    }}
                  >
                    {t("plugin-manager.action.browse")}
                  </Button>
                </div>
                <p className="text-xs text-muted-foreground">{t("plugin-manager.install.localHint")}</p>
              </TabsContent>

              <TabsContent value="link" className="mt-3 flex flex-col gap-2">
                <Label htmlFor="pm-link-path">{t("plugin-manager.install.linkLabel")}</Label>
                <div className="flex gap-2">
                  <Input
                    id="pm-link-path"
                    value={linkPath}
                    onChange={(e) => setLinkPath(e.target.value)}
                    placeholder={t("plugin-manager.install.linkPlaceholder")}
                    spellCheck={false}
                    className="font-mono text-xs"
                  />
                  <Button
                    type="button"
                    variant="outline"
                    onClick={() => {
                      void onPickFolder(t("plugin-manager.install.pickDirTitle")).then(
                        (picked) => {
                          if (picked !== null) setLinkPath(picked);
                        },
                        (err: unknown) => toast.error(err instanceof Error ? err.message : String(err)),
                      );
                    }}
                  >
                    {t("plugin-manager.action.browse")}
                  </Button>
                </div>
                <p className="text-xs text-muted-foreground">{t("plugin-manager.install.linkHint")}</p>
              </TabsContent>

              <TabsContent value="archive" className="mt-3 flex flex-col gap-2">
                <Label htmlFor="pm-archive-path">{t("plugin-manager.install.archiveLabel")}</Label>
                <div className="flex gap-2">
                  <Input
                    id="pm-archive-path"
                    value={archivePath}
                    onChange={(e) => setArchivePath(e.target.value)}
                    placeholder={t("plugin-manager.install.archivePlaceholder")}
                    spellCheck={false}
                    className="font-mono text-xs"
                  />
                  <Button
                    type="button"
                    variant="outline"
                    onClick={() => {
                      void onPickArchive(
                        t("plugin-manager.install.pickArchiveTitle"),
                        t("plugin-manager.install.archiveFilter"),
                      ).then(
                        (picked) => {
                          if (picked !== null) setArchivePath(picked);
                        },
                        (err: unknown) => toast.error(err instanceof Error ? err.message : String(err)),
                      );
                    }}
                  >
                    {t("plugin-manager.action.browse")}
                  </Button>
                </div>
                <p className="text-xs text-muted-foreground">{t("plugin-manager.install.archiveHint")}</p>
              </TabsContent>

              <TabsContent value="git" className="mt-3 flex flex-col gap-3">
                <div className="flex flex-col gap-1.5">
                  <Label htmlFor="pm-git-url">{t("plugin-manager.install.gitUrlLabel")}</Label>
                  <Input
                    id="pm-git-url"
                    value={gitUrl}
                    onChange={(e) => setGitUrl(e.target.value)}
                    placeholder={t("plugin-manager.install.gitUrlPlaceholder")}
                    spellCheck={false}
                    className="font-mono text-xs"
                  />
                </div>
                <div className="grid grid-cols-2 gap-2.5">
                  <div className="flex flex-col gap-1.5">
                    <Label htmlFor="pm-git-ref">{t("plugin-manager.install.gitRefLabel")}</Label>
                    <Input
                      id="pm-git-ref"
                      value={gitRef}
                      onChange={(e) => setGitRef(e.target.value)}
                      placeholder={t("plugin-manager.install.gitRefPlaceholder")}
                      spellCheck={false}
                      className="font-mono text-xs"
                    />
                  </div>
                  <div className="flex flex-col gap-1.5">
                    <Label htmlFor="pm-git-subdir">{t("plugin-manager.install.gitSubdirLabel")}</Label>
                    <Input
                      id="pm-git-subdir"
                      value={gitSubdir}
                      onChange={(e) => setGitSubdir(e.target.value)}
                      placeholder={t("plugin-manager.install.gitSubdirPlaceholder")}
                      spellCheck={false}
                      className="font-mono text-xs"
                    />
                  </div>
                </div>
                <p className="text-xs text-muted-foreground">{t("plugin-manager.install.gitHint")}</p>
              </TabsContent>
            </Tabs>
            {error !== null ? <RowError className="mt-0">{error}</RowError> : null}
          </div>
        ) : step === "review" && inspected !== null ? (
          <div className="flex flex-col gap-3">
            <div className="flex items-start gap-3 rounded-lg border border-border bg-muted/40 p-3">
              {inspected.iconDataUrl !== undefined ? (
                <img
                  src={inspected.iconDataUrl}
                  alt={inspected.displayName}
                  className="size-10 shrink-0 rounded-md border border-border object-contain"
                />
              ) : (
                <div className="flex size-10 shrink-0 items-center justify-center rounded-md border border-border bg-background text-muted-foreground">
                  <Puzzle className="size-5" aria-hidden="true" />
                </div>
              )}
              <div className="min-w-0 flex-1 space-y-1">
                <div className="flex flex-wrap items-center gap-1.5">
                  <span className="font-medium text-foreground">{inspected.displayName}</span>
                  <Badge variant="outline" className="font-mono text-xs">
                    v{inspected.version}
                  </Badge>
                  <Badge variant="secondary" className="font-mono text-xs">
                    {inspected.id}
                  </Badge>
                  {inspected.hasHost ? (
                    <Badge variant="outline" className="text-xs">
                      {t("plugin-manager.badge.hostSide")}
                    </Badge>
                  ) : null}
                  {inspected.hasDesktop ? (
                    <Badge variant="outline" className="text-xs">
                      {t("plugin-manager.badge.desktopSide")}
                    </Badge>
                  ) : null}
                </div>
                {inspected.description !== undefined ? (
                  <p className="text-xs text-muted-foreground">{inspected.description}</p>
                ) : null}
                {inspected.resolvedCommit !== undefined ? (
                  <p className="font-mono text-xs text-muted-foreground">
                    {t("plugin-manager.meta.gitCommit", { sha: inspected.resolvedCommit.slice(0, 12) })}
                  </p>
                ) : null}
                {inspected.alreadyInstalled && inspected.installedVersion !== undefined ? (
                  <p className="text-xs text-muted-foreground">
                    {inspected.isUpgrade
                      ? t("plugin-manager.install.upgradeFrom", { version: inspected.installedVersion })
                      : t("plugin-manager.install.alreadyInstalled", { version: inspected.installedVersion })}
                  </p>
                ) : null}
              </div>
            </div>

            <div className="flex flex-col gap-1.5">
              <span className="text-xs font-medium text-foreground">
                {t("plugin-manager.install.permissionsHeading")}
              </span>
              {inspected.permissions.length === 0 ? (
                <p className="text-xs text-muted-foreground">{t("plugin-manager.meta.noPermissions")}</p>
              ) : (
                <div className="flex flex-wrap gap-1.5">
                  {inspected.permissions.map((perm) => {
                    const isNew = inspected.alreadyInstalled && addedPermSet.has(perm);
                    return (
                      <Badge key={perm} variant={isNew ? "destructive" : "outline"} className="text-xs">
                        {t(permissionLabelKey(perm))}
                        {isNew ? ` · ${t("plugin-manager.badge.newPerm")}` : ""}
                      </Badge>
                    );
                  })}
                </div>
              )}
            </div>

            {inspected.warnings.length > 0 ? (
              <div className="flex flex-col gap-1 rounded-md border border-border bg-muted/30 px-3 py-2 text-xs text-muted-foreground">
                {(() => {
                  const counts = new Map<string, number>();
                  return inspected.warnings.map((w) => {
                    const seen = (counts.get(w) ?? 0) + 1;
                    counts.set(w, seen);
                    return <p key={seen === 1 ? w : `${w}#${seen}`}>• {w}</p>;
                  });
                })()}
              </div>
            ) : null}

            <Alert variant="warning">
              <ShieldAlert aria-hidden="true" />
              <AlertTitle className="text-xs font-medium">{t("plugin-manager.install.title")}</AlertTitle>
              <AlertDescription className="text-xs">{t("plugin-manager.banner.fullTrustWarning")}</AlertDescription>
            </Alert>

            {!inspected.compatible ? (
              <div className="flex items-start gap-2 rounded-md border border-border px-3 py-2 text-xs">
                <Checkbox
                  id="pm-install-accept-risk"
                  checked={acceptRisk}
                  onCheckedChange={(checked) => setAcceptRisk(checked === true)}
                />
                <Label htmlFor="pm-install-accept-risk" className="cursor-pointer font-normal leading-relaxed">
                  {t("plugin-manager.install.acceptRisk")}
                </Label>
              </div>
            ) : null}
            {error !== null ? <RowError className="mt-0">{error}</RowError> : null}
          </div>
        ) : (
          <div className="flex flex-col gap-3">
            <div className="flex items-center gap-2 text-sm text-foreground">
              {busy ? <Spinner className="size-4" /> : null}
              <span>
                {!busy && error !== null
                  ? t("plugin-manager.install.failedTitle")
                  : (jobForDialog?.message ?? t("plugin-manager.install.runningTitle"))}
              </span>
            </div>
            <Progress
              aria-label={t("plugin-manager.install.progressAria")}
              value={
                !busy && error !== null ? (jobForDialog?.percent ?? 0) : (jobForDialog?.percent ?? (busy ? null : 100))
              }
            />
            {jobForDialog !== null && jobForDialog.logs.length > 0 ? (
              <ScrollArea className="h-40 rounded-md border border-border bg-muted/30 p-2.5">
                <div className="space-y-0.5 font-mono text-xs text-muted-foreground">
                  {jobForDialog.logs.map((entry) => (
                    <div key={entry.id} className="break-all">
                      {entry.text}
                    </div>
                  ))}
                </div>
              </ScrollArea>
            ) : null}
            {error !== null ? <RowError className="mt-0">{error}</RowError> : null}
          </div>
        )}

        <DialogFooter>
          {step === "source" ? (
            <>
              <Button type="button" variant="outline" onClick={() => onOpenChange(false)} disabled={busy}>
                {t("plugin-manager.action.cancel")}
              </Button>
              <Button type="button" onClick={() => void handleInspect()} disabled={!canInspect}>
                {busy ? <Spinner className="size-3.5" /> : null}
                {t("plugin-manager.action.inspect")}
              </Button>
            </>
          ) : step === "review" ? (
            <>
              <Button type="button" variant="ghost" onClick={() => setStep("source")} disabled={busy}>
                {t("plugin-manager.action.back")}
              </Button>
              <Button
                ref={cancelBtnRef}
                type="button"
                variant="outline"
                onClick={() => onOpenChange(false)}
                disabled={busy}
              >
                {t("plugin-manager.action.cancel")}
              </Button>
              <Button type="button" onClick={() => void handleConfirmInstall()} disabled={!canConfirm}>
                {inspected?.alreadyInstalled
                  ? t("plugin-manager.install.overwriteButton")
                  : t("plugin-manager.install.confirmButton")}
              </Button>
            </>
          ) : busy && currentJobId !== null ? (
            <Button
              type="button"
              variant="outline"
              onClick={() => {
                void onCancelInstall(currentJobId).catch((err: unknown) =>
                  toast.error(err instanceof Error ? err.message : String(err)),
                );
              }}
            >
              {t("plugin-manager.action.cancelInstall")}
            </Button>
          ) : (
            <Button type="button" variant="outline" onClick={() => onOpenChange(false)}>
              {t("plugin-manager.action.close")}
            </Button>
          )}
        </DialogFooter>
      </DialogContent>
    </Dialog>
  );
}
