// Desktop GUI entry of `@sokami/ext-schedules`: Settings page built on `@sokami/ui-desktop` official shadcn primitives.

import {
  defineDesktopPlugin,
  type SokamiDesktopContext,
  type SokamiTranslateFn,
  type SokamiUseSourceFn,
} from "@sokami/plugin-sdk/desktop";
import { createStore } from "@sokami/store";
import { Badge } from "@sokami/ui-desktop/components/badge";
import { Button } from "@sokami/ui-desktop/components/button";
import { Card, CardContent, CardDescription, CardHeader, CardTitle } from "@sokami/ui-desktop/components/card";
import { Collapsible, CollapsibleContent, CollapsibleTrigger } from "@sokami/ui-desktop/components/collapsible";
import { Input } from "@sokami/ui-desktop/components/input";
import { Label } from "@sokami/ui-desktop/components/label";
import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from "@sokami/ui-desktop/components/select";
import { toast } from "@sokami/ui-desktop/components/sonner";
import { Switch } from "@sokami/ui-desktop/components/switch";
import { Textarea } from "@sokami/ui-desktop/components/textarea";
import { ConfirmDialog } from "@sokami/ui-desktop/composed/confirm-dialog";
import { Play, Plus, Trash2 } from "lucide-react";
import { type ComponentType, useEffect, useId, useState } from "react";
import type { ScheduleJobRecord, SchedulePermissionMode, ScheduleRunRecord } from "./host.ts";

const zhCN: Record<string, string> = {
  "ext.schedules.title": "定时任务",
  "ext.schedules.keywords": "schedules cron timer 定时 任务 日报 巡检 webhook",
  "ext.schedules.subtitle":
    "每个任务按指定时区执行。错过多次只补最近一次，同一任务不会并行运行。手动执行不改变定时计划。",
  "ext.schedules.history": "最近运行",
  "ext.schedules.manual": "手动",
  "ext.schedules.scheduled": "计划 {time}",
  "ext.schedules.started": "开始 {time}",
  "ext.schedules.nextRetry": "下次投递 {time}",
  "ext.schedules.loading": "正在读取记录…",
  "ext.schedules.pending": "待投递 {count}",
  "ext.schedules.failed": "投递失败 {count}",
  "ext.schedules.status.running": "运行中",
  "ext.schedules.status.unconfirmed": "结果待确认",
  "ext.schedules.run.completed": "已完成",
  "ext.schedules.run.failed": "失败",
  "ext.schedules.run.running": "运行中",
  "ext.schedules.run.unconfirmed": "待确认",
  "ext.schedules.delivery.pending": "Webhook 待投递",
  "ext.schedules.delivery.sending": "Webhook 投递中",
  "ext.schedules.delivery.delivered": "Webhook 已送达",
  "ext.schedules.delivery.failed": "Webhook 投递失败",
  "ext.schedules.delivery.cancelled": "Webhook 已取消",
  "ext.schedules.attempts": "尝试 {count} 次",
  "ext.schedules.addTitle": "新建定时任务",
  "ext.schedules.name": "任务名称",
  "ext.schedules.cron": "Cron 表达式（如 0 9 * * 1-5 或 @daily）",
  "ext.schedules.tz": "IANA 时区",
  "ext.schedules.mode": "执行权限模式",
  "ext.schedules.mode.plan": "仅规划（只读）",
  "ext.schedules.mode.ask": "逐项询问",
  "ext.schedules.mode.workspace_auto": "工作区自动",
  "ext.schedules.mode.auto_review": "AI 守护自动审查",
  "ext.schedules.webhook": "HTTPS Webhook 通知地址（可选）",
  "ext.schedules.prompt": "任务提示词",
  "ext.schedules.save": "保存定时任务",
  "ext.schedules.empty": "尚未创建任何定时任务。",
  "ext.schedules.saved": "已保存定时任务",
  "ext.schedules.deleted": "已删除定时任务",
  "ext.schedules.ran": "已接收本次执行请求",
  "ext.schedules.runNow": "立即执行",
  "ext.schedules.paused": "已暂停",
  "ext.schedules.status.completed": "上次成功",
  "ext.schedules.status.failed": "上次失败",
  "ext.schedules.error": "操作失败",
  "ext.schedules.deleteTitle": "删除定时任务",
  "ext.schedules.deleteDescription": "将删除该定时任务及其全部运行记录，是否继续？",
  "ext.schedules.cancel": "取消",
  "ext.schedules.confirmDelete": "删除",
};

const enUS: Record<string, string> = {
  "ext.schedules.title": "Schedules",
  "ext.schedules.keywords": "schedules cron timer automation webhook",
  "ext.schedules.subtitle":
    "Schedules use their configured time zone. Only the latest missed occurrence runs, with no overlap. Running manually keeps the original schedule.",
  "ext.schedules.history": "Recent runs",
  "ext.schedules.manual": "Manual",
  "ext.schedules.scheduled": "Scheduled {time}",
  "ext.schedules.started": "Started {time}",
  "ext.schedules.nextRetry": "Next delivery {time}",
  "ext.schedules.loading": "Loading history…",
  "ext.schedules.pending": "Deliveries pending {count}",
  "ext.schedules.failed": "Deliveries failed {count}",
  "ext.schedules.status.running": "Running",
  "ext.schedules.status.unconfirmed": "Outcome unconfirmed",
  "ext.schedules.run.completed": "Completed",
  "ext.schedules.run.failed": "Failed",
  "ext.schedules.run.running": "Running",
  "ext.schedules.run.unconfirmed": "Unconfirmed",
  "ext.schedules.delivery.pending": "Webhook queued",
  "ext.schedules.delivery.sending": "Sending webhook",
  "ext.schedules.delivery.delivered": "Webhook delivered",
  "ext.schedules.delivery.failed": "Webhook delivery failed",
  "ext.schedules.delivery.cancelled": "Webhook cancelled",
  "ext.schedules.attempts": "Attempts {count}",
  "ext.schedules.addTitle": "Create Scheduled Job",
  "ext.schedules.name": "Job Name",
  "ext.schedules.cron": "Cron Expression (e.g. 0 9 * * 1-5 or @daily)",
  "ext.schedules.tz": "IANA Time Zone",
  "ext.schedules.mode": "Permission Mode",
  "ext.schedules.mode.plan": "Plan (read-only)",
  "ext.schedules.mode.ask": "Ask every time",
  "ext.schedules.mode.workspace_auto": "Workspace Auto",
  "ext.schedules.mode.auto_review": "AI Guardian Auto Review",
  "ext.schedules.webhook": "HTTPS Webhook URL (optional)",
  "ext.schedules.prompt": "Prompt",
  "ext.schedules.save": "Save Schedule",
  "ext.schedules.empty": "No scheduled jobs configured yet.",
  "ext.schedules.saved": "Saved scheduled job",
  "ext.schedules.deleted": "Deleted scheduled job",
  "ext.schedules.ran": "Run accepted",
  "ext.schedules.runNow": "Run now",
  "ext.schedules.paused": "Paused",
  "ext.schedules.status.completed": "Last succeeded",
  "ext.schedules.status.failed": "Last failed",
  "ext.schedules.error": "Operation failed",
  "ext.schedules.deleteTitle": "Delete Scheduled Job",
  "ext.schedules.deleteDescription": "This permanently removes the schedule and its run history. Continue?",
  "ext.schedules.cancel": "Cancel",
  "ext.schedules.confirmDelete": "Delete",
};

interface SchedulesState {
  readonly jobs: readonly ScheduleJobRecord[];
}

interface PageProps {
  readonly useJobs: SokamiUseSourceFn<SchedulesState>;
  readonly useConnection: SokamiUseSourceFn<{ readonly state: string }>;
  readonly onRefresh: () => Promise<void>;
  readonly onHistory: (jobId: string) => Promise<ScheduleRunRecord[]>;
  readonly onCreate: (input: {
    name: string;
    cron: string;
    timeZone: string;
    permissionMode: SchedulePermissionMode;
    webhookUrl: string;
    prompt: string;
  }) => Promise<void>;
  readonly onToggle: (job: ScheduleJobRecord, enabled: boolean) => Promise<void>;
  readonly onRunNow: (id: string) => Promise<void>;
  readonly onDelete: (id: string) => Promise<void>;
  readonly t: SokamiTranslateFn;
}

function errorDetail(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

function RunHistory({ job, onHistory, t }: Pick<PageProps, "onHistory" | "t"> & { job: ScheduleJobRecord }) {
  const [runs, setRuns] = useState<ScheduleRunRecord[] | null>(null);
  const [error, setError] = useState<string | null>(null);
  useEffect(() => {
    let current = true;
    void onHistory(job.id).then(
      (next) => {
        if (current) {
          setRuns(next);
          setError(null);
        }
      },
      (err: unknown) => {
        if (current) setError(errorDetail(err));
      },
    );
    return () => {
      current = false;
    };
  }, [job, onHistory]);
  if (error !== null)
    return (
      <p role="alert" className="text-xs text-destructive">
        {t("ext.schedules.error")} · {error}
      </p>
    );
  if (!runs) return <p className="text-xs text-muted-foreground">{t("ext.schedules.loading")}</p>;
  return (
    <ol className="max-h-72 divide-y overflow-y-auto px-4 text-xs">
      {runs.map((run) => (
        <li key={run.id} className="space-y-1 py-2">
          <div className="flex flex-wrap items-center gap-2">
            <Badge variant={run.status === "failed" ? "destructive" : "outline"}>
              {t(`ext.schedules.run.${run.status}`)}
            </Badge>
            <span>
              {run.scheduledAt === null
                ? t("ext.schedules.manual")
                : t("ext.schedules.scheduled", { time: new Date(run.scheduledAt).toLocaleString() })}{" "}
              · {t("ext.schedules.started", { time: new Date(run.startedAt).toLocaleString() })}
            </span>
            {run.deliveryStatus !== "none" ? (
              <span>
                {t(`ext.schedules.delivery.${run.deliveryStatus}`)} ·{" "}
                {t("ext.schedules.attempts", { count: run.deliveryAttempts })}
              </span>
            ) : null}
            {run.nextDeliveryAt !== null ? (
              <span>{t("ext.schedules.nextRetry", { time: new Date(run.nextDeliveryAt).toLocaleString() })}</span>
            ) : null}
            {run.deliveryError ? <span className="text-destructive">{run.deliveryError}</span> : null}
          </div>
          {run.summary ? (
            <p className="max-h-32 overflow-auto whitespace-pre-wrap wrap-anywhere select-text text-muted-foreground">
              {run.summary}
            </p>
          ) : null}
        </li>
      ))}
    </ol>
  );
}

function SchedulesSettingsPage({
  useJobs,
  useConnection,
  onRefresh,
  onHistory,
  onCreate,
  onToggle,
  onRunNow,
  onDelete,
  t,
}: PageProps) {
  const { jobs } = useJobs();
  const conn = useConnection();
  const defaultTz = Intl.DateTimeFormat().resolvedOptions().timeZone || "UTC";
  const [name, setName] = useState("");
  const [cron, setCron] = useState("0 9 * * 1-5");
  const [timeZone, setTimeZone] = useState(defaultTz);
  const [mode, setMode] = useState<SchedulePermissionMode>("plan");
  const [webhookUrl, setWebhookUrl] = useState("");
  const [prompt, setPrompt] = useState("");
  const [saving, setSaving] = useState(false);
  const [pendingDelete, setPendingDelete] = useState<ScheduleJobRecord | null>(null);

  const fieldId = useId();
  const modeItems = {
    plan: t("ext.schedules.mode.plan"),
    ask: t("ext.schedules.mode.ask"),
    workspace_auto: t("ext.schedules.mode.workspace_auto"),
    auto_review: t("ext.schedules.mode.auto_review"),
  };

  useEffect(() => {
    if (conn.state !== "connected") return;
    void onRefresh().catch((error) => {
      toast.error(`${t("ext.schedules.error")}: ${errorDetail(error)}`);
    });
  }, [conn.state, onRefresh, t]);

  const handleSave = (): void => {
    if (name.trim() === "" || cron.trim() === "" || prompt.trim() === "" || saving) return;
    setSaving(true);
    void onCreate({
      name: name.trim(),
      cron: cron.trim(),
      timeZone: timeZone.trim() || "UTC",
      permissionMode: mode,
      webhookUrl: webhookUrl.trim(),
      prompt: prompt.trim(),
    })
      .then(() => {
        setName("");
        setPrompt("");
        setWebhookUrl("");
      })
      .catch((error) => {
        toast.error(`${t("ext.schedules.error")}: ${errorDetail(error)}`);
      })
      .finally(() => {
        setSaving(false);
      });
  };

  return (
    <div className="flex flex-col gap-5 pb-6">
      <div className="space-y-1">
        <h2 className="text-base font-semibold tracking-tight">{t("ext.schedules.title")}</h2>
        <p className="text-sm text-muted-foreground">{t("ext.schedules.subtitle")}</p>
      </div>

      <Card>
        <CardHeader>
          <CardTitle className="text-sm">{t("ext.schedules.addTitle")}</CardTitle>
        </CardHeader>
        <CardContent className="grid grid-cols-1 gap-3 sm:grid-cols-2">
          <div className="space-y-1">
            <Label htmlFor={`${fieldId}-name`} className="text-xs">
              {t("ext.schedules.name")}
            </Label>
            <Input id={`${fieldId}-name`} value={name} onChange={(e) => setName(e.target.value)} />
          </div>
          <div className="space-y-1">
            <Label htmlFor={`${fieldId}-cron`} className="text-xs">
              {t("ext.schedules.cron")}
            </Label>
            <Input
              id={`${fieldId}-cron`}
              className="font-mono"
              value={cron}
              onChange={(e) => setCron(e.target.value)}
            />
          </div>
          <div className="space-y-1">
            <Label htmlFor={`${fieldId}-tz`} className="text-xs">
              {t("ext.schedules.tz")}
            </Label>
            <Input
              id={`${fieldId}-tz`}
              className="font-mono"
              value={timeZone}
              onChange={(e) => setTimeZone(e.target.value)}
            />
          </div>
          <div className="space-y-1">
            <Label htmlFor={`${fieldId}-mode`} className="text-xs">
              {t("ext.schedules.mode")}
            </Label>
            <Select
              value={mode}
              items={modeItems}
              onValueChange={(v) => {
                if (v !== null) setMode(v as SchedulePermissionMode);
              }}
            >
              <SelectTrigger id={`${fieldId}-mode`} className="w-full">
                <SelectValue />
              </SelectTrigger>
              <SelectContent>
                <SelectItem value="plan">{modeItems.plan}</SelectItem>
                <SelectItem value="ask">{modeItems.ask}</SelectItem>
                <SelectItem value="workspace_auto">{modeItems.workspace_auto}</SelectItem>
                <SelectItem value="auto_review">{modeItems.auto_review}</SelectItem>
              </SelectContent>
            </Select>
          </div>
          <div className="space-y-1 sm:col-span-2">
            <Label htmlFor={`${fieldId}-webhook`} className="text-xs">
              {t("ext.schedules.webhook")}
            </Label>
            <Input
              id={`${fieldId}-webhook`}
              value={webhookUrl}
              placeholder="https://hooks.example.com/..."
              onChange={(e) => setWebhookUrl(e.target.value)}
            />
          </div>
          <div className="space-y-1 sm:col-span-2">
            <Label htmlFor={`${fieldId}-prompt`} className="text-xs">
              {t("ext.schedules.prompt")}
            </Label>
            <Textarea id={`${fieldId}-prompt`} rows={3} value={prompt} onChange={(e) => setPrompt(e.target.value)} />
          </div>
          <div className="sm:col-span-2">
            <Button
              type="button"
              size="sm"
              disabled={
                conn.state !== "connected" || name.trim() === "" || cron.trim() === "" || prompt.trim() === "" || saving
              }
              onClick={handleSave}
            >
              <Plus className="mr-1.5 size-3.5" />
              {t("ext.schedules.save")}
            </Button>
          </div>
        </CardContent>
      </Card>

      <div className="space-y-2.5">
        {jobs.length === 0 ? (
          <p className="text-xs text-muted-foreground">{t("ext.schedules.empty")}</p>
        ) : (
          jobs.map((job) => (
            <Card key={job.id}>
              <CardHeader className="flex flex-wrap items-center justify-between gap-2 py-3">
                <div className="min-w-0">
                  <CardTitle className="flex flex-wrap items-center gap-2 text-sm">
                    <span className="break-all">{job.name}</span>
                    <Badge variant="secondary" className="font-mono">
                      {job.cron}
                    </Badge>
                    <Badge variant="outline">{modeItems[job.permissionMode]}</Badge>
                    {job.lastStatus === "running" || job.lastStatus === "unconfirmed" ? (
                      <Badge variant="outline">{t(`ext.schedules.status.${job.lastStatus}`)}</Badge>
                    ) : job.lastStatus === "completed" ? (
                      <Badge variant="secondary">{t("ext.schedules.status.completed")}</Badge>
                    ) : job.lastStatus === "failed" ? (
                      <Badge variant="destructive">{t("ext.schedules.status.failed")}</Badge>
                    ) : null}
                    {job.pendingDeliveries > 0 ? (
                      <Badge variant="outline">{t("ext.schedules.pending", { count: job.pendingDeliveries })}</Badge>
                    ) : null}
                    {job.failedDeliveries > 0 ? (
                      <Badge variant="destructive">{t("ext.schedules.failed", { count: job.failedDeliveries })}</Badge>
                    ) : null}
                  </CardTitle>
                  <CardDescription className="truncate text-xs">
                    {job.timeZone} ·{" "}
                    {job.nextRunAt !== null
                      ? new Date(job.nextRunAt).toLocaleString(undefined, { timeZone: job.timeZone })
                      : t("ext.schedules.paused")}
                  </CardDescription>
                </div>
                <div className="flex items-center gap-2">
                  <Button
                    type="button"
                    variant="outline"
                    size="icon-xs"
                    disabled={job.busy || conn.state !== "connected"}
                    aria-label={t("ext.schedules.runNow")}
                    onClick={() => {
                      void onRunNow(job.id).catch((error) => {
                        toast.error(`${t("ext.schedules.error")}: ${errorDetail(error)}`);
                      });
                    }}
                  >
                    <Play className="size-3" />
                  </Button>
                  <Switch
                    aria-label={job.name}
                    disabled={conn.state !== "connected"}
                    checked={job.enabled}
                    onCheckedChange={(checked) => {
                      void onToggle(job, checked).catch((error) => {
                        toast.error(`${t("ext.schedules.error")}: ${errorDetail(error)}`);
                      });
                    }}
                  />
                  <Button
                    type="button"
                    variant="ghost"
                    size="icon-xs"
                    disabled={job.busy || conn.state !== "connected"}
                    aria-label={t("ext.schedules.deleteTitle")}
                    onClick={() => setPendingDelete(job)}
                  >
                    <Trash2 className="size-3.5 text-destructive" />
                  </Button>
                </div>
              </CardHeader>
              {job.lastStatus !== null ? (
                <Collapsible>
                  <CollapsibleTrigger render={<Button size="xs" variant="ghost" className="mx-3" />}>
                    {t("ext.schedules.history")}
                  </CollapsibleTrigger>
                  <CollapsibleContent>
                    <RunHistory job={job} onHistory={onHistory} t={t} />
                  </CollapsibleContent>
                </Collapsible>
              ) : null}
            </Card>
          ))
        )}
      </div>

      <ConfirmDialog
        open={pendingDelete !== null}
        title={t("ext.schedules.deleteTitle")}
        description={t("ext.schedules.deleteDescription")}
        cancelLabel={t("ext.schedules.cancel")}
        confirmLabel={t("ext.schedules.confirmDelete")}
        onOpenChange={(open) => {
          if (!open) setPendingDelete(null);
        }}
        onConfirm={async () => {
          if (pendingDelete === null) return;
          try {
            await onDelete(pendingDelete.id);
          } catch (error) {
            toast.error(`${t("ext.schedules.error")}: ${errorDetail(error)}`);
            throw error;
          }
        }}
      />
    </div>
  );
}

export const plugin = defineDesktopPlugin({
  name: "ext-schedules",
  inject: ["host", "slots", "i18n"],
  apply(ctx: SokamiDesktopContext) {
    ctx.i18n.register("zh-CN", zhCN);
    ctx.i18n.register("en-US", enUS);

    const store = createStore<SchedulesState>({ jobs: [] });
    const refresh = async (): Promise<void> => {
      const res = await ctx.host.request<{ jobs: ScheduleJobRecord[] }>("ext/schedules/list", {});
      store.set({ jobs: res.jobs });
    };

    const unsub = ctx.host.onNotification<{ jobs: ScheduleJobRecord[] }>("ext/schedules/updated", (p) => {
      store.set({ jobs: p.jobs });
    });
    const unsubSlot = ctx.slots.register(
      {
        name: "settings.page",
        key: "ext.schedules",
        order: 84,
        meta: { title: "ext.schedules.title", icon: "Bell", keywords: "ext.schedules.keywords" },
        inject: () => ({
          sources: { jobs: store, connection: ctx.host.connection },
          onRefresh: refresh,
          onHistory: async (jobId: string) =>
            (await ctx.host.request<{ runs: ScheduleRunRecord[] }>("ext/schedules/history", { jobId })).runs,
          onCreate: async (input: {
            name: string;
            cron: string;
            timeZone: string;
            permissionMode: SchedulePermissionMode;
            webhookUrl: string;
            prompt: string;
          }) => {
            await ctx.host.request("ext/schedules/upsert", {
              ...input,
              webhookUrl: input.webhookUrl === "" ? null : input.webhookUrl,
              enabled: true,
            });
            toast.success(ctx.i18n.t("ext.schedules.saved"));
          },
          onToggle: async (job: ScheduleJobRecord, enabled: boolean) => {
            await ctx.host.request("ext/schedules/upsert", {
              id: job.id,
              name: job.name,
              cron: job.cron,
              timeZone: job.timeZone,
              prompt: job.prompt,
              projectId: job.projectId,
              permissionMode: job.permissionMode,
              webhookUrl: job.webhookUrl,
              enabled,
            });
          },
          onRunNow: async (id: string) => {
            await ctx.host.request("ext/schedules/runNow", { id });
            toast(ctx.i18n.t("ext.schedules.ran"));
          },
          onDelete: async (id: string) => {
            await ctx.host.request("ext/schedules/delete", { id });
            toast(ctx.i18n.t("ext.schedules.deleted"));
          },
        }),
      },
      SchedulesSettingsPage as ComponentType<never>,
    );

    ctx.effect(() => () => {
      unsub();
      unsubSlot();
    });
  },
});

export const name = plugin.name;
export const inject = plugin.inject;
export const apply = plugin.apply;
