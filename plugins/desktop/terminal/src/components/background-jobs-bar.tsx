// Persistent running background shell tasks bar rendered flush above the Composer input card (`composer.notice`).

import type { BackgroundJobId } from "@sokami/contracts";
import { Badge } from "@sokami/ui-desktop/components/badge";
import { Button } from "@sokami/ui-desktop/components/button";
import { Card, CardContent } from "@sokami/ui-desktop/components/card";
import { Spinner } from "@sokami/ui-desktop/components/spinner";
import { Tooltip, TooltipContent, TooltipTrigger } from "@sokami/ui-desktop/components/tooltip";
import { ConfirmDialog } from "@sokami/ui-desktop/composed/confirm-dialog";
import { Square, Terminal } from "lucide-react";
import { useEffect, useMemo, useState } from "react";
import type { BackgroundJobsBarProps } from "../entries.ts";
import { filterBarBackgroundJobs } from "../store.ts";
import { useConfirmTarget } from "./use-confirm-target.ts";

/** Compact live strip showing every running background shell task for the active session/project, with 1-click inspect & stop. */
export function BackgroundJobsBar({
  target,
  t,
  useStore,
  useConnection,
  useScope,
  formatDuration,
  onInspectJob,
  onKillJob,
}: BackgroundJobsBarProps) {
  const jobs = useStore((state) => state.jobs);
  const scope = useScope();
  const connected = useConnection((connection) => connection.state === "connected");
  const [killingIds, setKillingIds] = useState<ReadonlySet<BackgroundJobId>>(() => new Set());
  const [stopConfirmJob, setStopConfirmJob, descriptionJob] = useConfirmTarget<{
    readonly id: BackgroundJobId;
    readonly command: string;
  }>();
  const [now, setNow] = useState(() => Date.now());

  const runningJobs = useMemo(
    () => filterBarBackgroundJobs(jobs, target, scope.projectPath),
    [jobs, target, scope.projectPath],
  );

  const hasRunning = runningJobs.length > 0;
  useEffect(() => {
    if (stopConfirmJob !== null && !runningJobs.some((job) => job.id === stopConfirmJob.id)) {
      setStopConfirmJob(null);
    }
  }, [runningJobs, stopConfirmJob, setStopConfirmJob]);

  useEffect(() => {
    if (!hasRunning) return;
    setNow(Date.now());
    const timer = setInterval(() => setNow(Date.now()), 1000);
    return () => clearInterval(timer);
  }, [hasRunning]);

  if (!hasRunning) return null;

  const handleKill = async (jobId: BackgroundJobId): Promise<void> => {
    if (!connected || killingIds.has(jobId)) return;
    setKillingIds((prev) => new Set(prev).add(jobId));
    try {
      await onKillJob(jobId);
    } finally {
      setKillingIds((prev) => {
        if (!prev.has(jobId)) return prev;
        const next = new Set(prev);
        next.delete(jobId);
        return next;
      });
    }
  };

  return (
    <Card size="sm" data-slot="background-jobs-bar" className="py-2">
      <CardContent className="flex max-h-32 flex-col gap-1.5 overflow-y-auto px-2.5 text-xs">
        {runningJobs.map((job) => {
          const killing = killingIds.has(job.id);
          const elapsedMs = Math.max(0, now - job.startedAt);
          return (
            <div key={job.id} data-bg-job-id={job.id} className="flex min-w-0 items-center gap-2">
              <Spinner className="size-3.5 shrink-0 text-muted-foreground" />
              <Badge variant="secondary" className="shrink-0">
                {t("terminal.jobs.barBadge")}
              </Badge>
              <Tooltip>
                <TooltipTrigger
                  render={
                    <Button
                      type="button"
                      variant="link"
                      size="xs"
                      className="h-auto min-w-0 flex-1 justify-start truncate px-0 font-mono text-xs font-normal text-foreground/90"
                      onClick={() => onInspectJob(job.id)}
                    />
                  }
                >
                  <span className="truncate">{job.command}</span>
                </TooltipTrigger>
                <TooltipContent className="max-w-md font-mono break-all">{job.command}</TooltipContent>
              </Tooltip>
              <span className="shrink-0 text-xs text-muted-foreground tabular-nums">{formatDuration(elapsedMs)}</span>
              <div className="flex shrink-0 items-center gap-0.5">
                <Button
                  type="button"
                  variant="ghost"
                  size="xs"
                  className="text-muted-foreground hover:text-foreground"
                  onClick={() => onInspectJob(job.id)}
                >
                  <Terminal className="size-3" />
                  <span>{t("terminal.jobs.inspect")}</span>
                </Button>
                <Button
                  type="button"
                  variant="destructive"
                  size="xs"
                  disabled={!connected || killing}
                  onClick={() => setStopConfirmJob({ id: job.id, command: job.command })}
                >
                  <Square className="size-2.5 fill-current" />
                  <span>{killing ? t("terminal.jobs.stopping") : t("terminal.jobs.stop")}</span>
                </Button>
              </div>
            </div>
          );
        })}
      </CardContent>
      <ConfirmDialog
        open={stopConfirmJob !== null}
        onOpenChange={(open) => {
          if (!open) setStopConfirmJob(null);
        }}
        title={t("terminal.confirm.stopJobTitle")}
        description={t("terminal.confirm.stopJobBody", { command: descriptionJob?.command ?? "" })}
        cancelLabel={t("terminal.confirm.cancel")}
        confirmLabel={t("terminal.confirm.stopJobAction")}
        confirmVariant="destructive"
        onConfirm={() => {
          if (stopConfirmJob === null) return;
          return handleKill(stopConfirmJob.id);
        }}
      />
    </Card>
  );
}
