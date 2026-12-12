// Desktop GUI entry of `@sokami/ext-channels`: Settings page built on `@sokami/ui-desktop` official shadcn primitives.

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
import { ConfirmDialog } from "@sokami/ui-desktop/composed/confirm-dialog";
import { Plus, Trash2 } from "lucide-react";
import { type ComponentType, useEffect, useId, useState } from "react";
import type { ChannelConfigRecord, ChannelPermissionMode, ChannelPlatform } from "./drivers.ts";
import type { ChannelReceipt } from "./inbox.ts";
import type { DmPolicy } from "./policy.ts";

const zhCN: Record<string, string> = {
  "ext.channels.title": "IM 频道网关",
  "ext.channels.keywords": "im channels 飞书 微信 钉钉 telegram discord qq 机器人 审批",
  "ext.channels.subtitle": "同一会话的消息按接收顺序处理。关闭频道会撤销待派发的消息，已启动的任务可在会话中查看。",
  "ext.channels.count.queued": "排队 {count}",
  "ext.channels.count.waiting": "等待超时 {count}",
  "ext.channels.count.failed": "执行失败 {count}",
  "ext.channels.count.unsent": "投递失败 {count}",
  "ext.channels.count.unconfirmed": "状态待确认 {count}",
  "ext.channels.count.rejected": "超限或异常 {count}",
  "ext.channels.state.queued": "排队中",
  "ext.channels.state.starting": "启动中",
  "ext.channels.state.running": "执行中",
  "ext.channels.state.waiting": "等待超时，仍在跟踪",
  "ext.channels.state.completed": "已完成",
  "ext.channels.state.failed": "执行失败",
  "ext.channels.state.unconfirmed": "结果待确认",
  "ext.channels.state.cancelled": "已撤销",
  "ext.channels.reply.sending": "投递中",
  "ext.channels.reply.sent": "已送达",
  "ext.channels.reply.failed": "回复投递失败",
  "ext.channels.reply.unconfirmed": "投递待确认",
  "ext.channels.reply.cancelled": "已取消投递",
  "ext.channels.history": "最近收件",
  "ext.channels.sender": "发送者 {sender} · 会话 {peer}",
  "ext.channels.noReceipts": "暂无收件记录。",
  "ext.channels.loading": "正在加载…",
  "ext.channels.addTitle": "添加 IM 频道",
  "ext.channels.name": "频道名称",
  "ext.channels.platform": "平台",
  "ext.channels.appId": "App ID / Robot Code（可选）",
  "ext.channels.token": "Bot Token / 密钥（加密存储）",
  "ext.channels.dmPolicy": "私聊准入策略",
  "ext.channels.dmPolicy.allowlist": "仅白名单（推荐）",
  "ext.channels.dmPolicy.pairing": "6 位配对码审批",
  "ext.channels.dmPolicy.open": "开放私聊",
  "ext.channels.permissionMode": "会话权限模式",
  "ext.channels.mode.plan": "仅规划（只读）",
  "ext.channels.mode.ask": "逐项询问",
  "ext.channels.mode.workspace_auto": "工作区自动",
  "ext.channels.mode.auto_review": "AI 守护自动审查",
  "ext.channels.allowFrom": "私聊白名单用户 ID（逗号分隔）",
  "ext.channels.save": "保存频道",
  "ext.channels.empty": "尚未配置 IM 频道。",
  "ext.channels.saved": "已保存 IM 频道配置",
  "ext.channels.deleted": "已删除 IM 频道",
  "ext.channels.error": "操作失败",
  "ext.channels.deleteTitle": "删除 IM 频道",
  "ext.channels.deleteDescription": "将移除该频道配置及已加密保存的凭据，是否继续？",
  "ext.channels.cancel": "取消",
  "ext.channels.confirmDelete": "删除",
  "ext.channels.platform.feishu": "飞书 / Lark",
  "ext.channels.platform.wechat": "微信 iLink",
  "ext.channels.platform.dingtalk": "钉钉",
  "ext.channels.platform.telegram": "Telegram",
  "ext.channels.platform.discord": "Discord",
  "ext.channels.platform.qq": "QQ 机器人",
};

const enUS: Record<string, string> = {
  "ext.channels.title": "IM Channels",
  "ext.channels.keywords": "im channels feishu wechat dingtalk telegram discord qq bot relay",
  "ext.channels.subtitle":
    "Messages for a conversation run in order. Disabling a channel cancels queued messages. Check the session for tasks already started.",
  "ext.channels.count.queued": "Queued {count}",
  "ext.channels.count.waiting": "Wait timed out {count}",
  "ext.channels.count.failed": "Execution failed {count}",
  "ext.channels.count.unsent": "Delivery failed {count}",
  "ext.channels.count.unconfirmed": "Unconfirmed {count}",
  "ext.channels.count.rejected": "Oversized or invalid {count}",
  "ext.channels.state.queued": "Queued",
  "ext.channels.state.starting": "Starting",
  "ext.channels.state.running": "Running",
  "ext.channels.state.waiting": "Wait timed out, still tracking",
  "ext.channels.state.completed": "Completed",
  "ext.channels.state.failed": "Execution failed",
  "ext.channels.state.unconfirmed": "Outcome unconfirmed",
  "ext.channels.state.cancelled": "Cancelled",
  "ext.channels.reply.sending": "Sending",
  "ext.channels.reply.sent": "Delivered",
  "ext.channels.reply.failed": "Reply delivery failed",
  "ext.channels.reply.unconfirmed": "Delivery unconfirmed",
  "ext.channels.reply.cancelled": "Delivery cancelled",
  "ext.channels.history": "Recent messages",
  "ext.channels.sender": "From {sender} · Chat {peer}",
  "ext.channels.noReceipts": "No messages yet.",
  "ext.channels.loading": "Loading…",
  "ext.channels.addTitle": "Add IM Channel",
  "ext.channels.name": "Channel Name",
  "ext.channels.platform": "Platform",
  "ext.channels.appId": "App ID / Robot Code (optional)",
  "ext.channels.token": "Bot Token / Secret (encrypted)",
  "ext.channels.dmPolicy": "DM Access Policy",
  "ext.channels.dmPolicy.allowlist": "Allowlist only (recommended)",
  "ext.channels.dmPolicy.pairing": "6-digit pairing approval",
  "ext.channels.dmPolicy.open": "Open DMs",
  "ext.channels.permissionMode": "Session Permission Mode",
  "ext.channels.mode.plan": "Plan (read-only)",
  "ext.channels.mode.ask": "Ask every time",
  "ext.channels.mode.workspace_auto": "Workspace Auto",
  "ext.channels.mode.auto_review": "AI Guardian Auto Review",
  "ext.channels.allowFrom": "DM Allowlist User IDs (comma-separated)",
  "ext.channels.save": "Save Channel",
  "ext.channels.empty": "No IM channels configured yet.",
  "ext.channels.saved": "Saved IM channel",
  "ext.channels.deleted": "Removed IM channel",
  "ext.channels.error": "Operation failed",
  "ext.channels.deleteTitle": "Delete IM Channel",
  "ext.channels.deleteDescription": "This removes the channel configuration and its encrypted credential. Continue?",
  "ext.channels.cancel": "Cancel",
  "ext.channels.confirmDelete": "Delete",
  "ext.channels.platform.feishu": "Feishu / Lark",
  "ext.channels.platform.wechat": "WeChat iLink",
  "ext.channels.platform.dingtalk": "DingTalk",
  "ext.channels.platform.telegram": "Telegram",
  "ext.channels.platform.discord": "Discord",
  "ext.channels.platform.qq": "QQ Bot",
};

interface ChannelsState {
  readonly channels: readonly ChannelConfigRecord[];
}

interface PageProps {
  readonly useChannels: SokamiUseSourceFn<ChannelsState>;
  readonly useConnection: SokamiUseSourceFn<{ readonly state: string }>;
  readonly onRefresh: () => Promise<void>;
  readonly onHistory: (channelId: string) => Promise<ChannelReceipt[]>;
  readonly onSave: (input: {
    name: string;
    platform: ChannelPlatform;
    appId: string;
    secretToken: string;
    dmPolicy: DmPolicy;
    permissionMode: ChannelPermissionMode;
    allowFrom: string[];
  }) => Promise<void>;
  readonly onToggle: (ch: ChannelConfigRecord, enabled: boolean) => Promise<void>;
  readonly onDelete: (id: string) => Promise<void>;
  readonly t: SokamiTranslateFn;
}

function errorDetail(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

function InboxHistory({
  channel,
  onHistory,
  t,
}: Pick<PageProps, "onHistory" | "t"> & { channel: ChannelConfigRecord }) {
  const [receipts, setReceipts] = useState<ChannelReceipt[] | null>(null);
  const [error, setError] = useState<string | null>(null);
  useEffect(() => {
    let current = true;
    void onHistory(channel.id).then(
      (rows) => {
        if (current) {
          setReceipts(rows);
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
  }, [channel, onHistory]);
  if (error)
    return (
      <p role="alert" className="text-xs text-destructive">
        {t("ext.channels.error")} · {error}
      </p>
    );
  if (!receipts?.length)
    return (
      <p className="px-4 text-xs text-muted-foreground">
        {t(receipts ? "ext.channels.noReceipts" : "ext.channels.loading")}
      </p>
    );
  return (
    <ol className="max-h-72 divide-y overflow-y-auto text-xs">
      {receipts.map((row) => (
        <li key={row.id} className="flex flex-wrap items-center gap-2 py-2">
          <span>{new Date(row.receivedAt).toLocaleString()}</span>
          <span className="break-all select-text">
            {t("ext.channels.sender", { sender: row.senderId, peer: row.peerId })}
          </span>
          <Badge variant={row.state === "failed" ? "destructive" : "outline"}>
            {t(`ext.channels.state.${row.state}`)}
          </Badge>
          {row.reply !== "none" ? (
            <span className={row.reply === "failed" ? "text-destructive" : undefined}>
              {t(`ext.channels.reply.${row.reply}`)}
            </span>
          ) : null}
          <span className="select-text font-mono text-muted-foreground">{row.id}</span>
        </li>
      ))}
    </ol>
  );
}

function ChannelsSettingsPage({
  useChannels,
  useConnection,
  onRefresh,
  onHistory,
  onSave,
  onToggle,
  onDelete,
  t,
}: PageProps) {
  const { channels } = useChannels();
  const conn = useConnection();
  const [name, setName] = useState("");
  const [platform, setPlatform] = useState<ChannelPlatform>("telegram");
  const [appId, setAppId] = useState("");
  const [token, setToken] = useState("");
  const [dmPolicy, setDmPolicy] = useState<DmPolicy>("allowlist");
  const [permissionMode, setPermissionMode] = useState<ChannelPermissionMode>("workspace_auto");
  const [allowFrom, setAllowFrom] = useState("");
  const [saving, setSaving] = useState(false);
  const [pendingDelete, setPendingDelete] = useState<ChannelConfigRecord | null>(null);

  const field = useId();
  const platformItems = {
    feishu: t("ext.channels.platform.feishu"),
    wechat: t("ext.channels.platform.wechat"),
    dingtalk: t("ext.channels.platform.dingtalk"),
    telegram: t("ext.channels.platform.telegram"),
    discord: t("ext.channels.platform.discord"),
    qq: t("ext.channels.platform.qq"),
  };

  const dmPolicyItems = {
    allowlist: t("ext.channels.dmPolicy.allowlist"),
    pairing: t("ext.channels.dmPolicy.pairing"),
    open: t("ext.channels.dmPolicy.open"),
  };

  const permissionModeItems = {
    plan: t("ext.channels.mode.plan"),
    ask: t("ext.channels.mode.ask"),
    workspace_auto: t("ext.channels.mode.workspace_auto"),
    auto_review: t("ext.channels.mode.auto_review"),
  };

  useEffect(() => {
    if (conn.state !== "connected") return;
    void onRefresh().catch((error) => {
      toast.error(`${t("ext.channels.error")}: ${errorDetail(error)}`);
    });
  }, [conn.state, onRefresh, t]);

  const handleSubmit = (): void => {
    if (name.trim() === "" || saving) return;
    const list = allowFrom
      .split(",")
      .map((s) => s.trim())
      .filter(Boolean);
    setSaving(true);
    void onSave({
      name: name.trim(),
      platform,
      appId: appId.trim(),
      secretToken: token.trim(),
      dmPolicy,
      permissionMode,
      allowFrom: list,
    })
      .then(() => {
        setName("");
        setAppId("");
        setToken("");
        setAllowFrom("");
      })
      .catch((error) => {
        toast.error(`${t("ext.channels.error")}: ${errorDetail(error)}`);
      })
      .finally(() => {
        setSaving(false);
      });
  };

  return (
    <div className="flex flex-col gap-5 pb-6">
      <div className="space-y-1">
        <h2 className="text-base font-semibold tracking-tight">{t("ext.channels.title")}</h2>
        <p className="text-sm text-muted-foreground">{t("ext.channels.subtitle")}</p>
      </div>

      <Card>
        <CardHeader>
          <CardTitle className="text-sm">{t("ext.channels.addTitle")}</CardTitle>
        </CardHeader>
        <CardContent className="grid grid-cols-1 gap-3 sm:grid-cols-2">
          <div className="space-y-1">
            <Label htmlFor={`${field}-name`} className="text-xs">
              {t("ext.channels.name")}
            </Label>
            <Input id={`${field}-name`} value={name} onChange={(e) => setName(e.target.value)} />
          </div>
          <div className="space-y-1">
            <Label htmlFor={`${field}-platform`} className="text-xs">
              {t("ext.channels.platform")}
            </Label>
            <Select
              value={platform}
              items={platformItems}
              onValueChange={(v) => {
                if (v !== null) setPlatform(v as ChannelPlatform);
              }}
            >
              <SelectTrigger id={`${field}-platform`} className="w-full">
                <SelectValue />
              </SelectTrigger>
              <SelectContent>
                <SelectItem value="feishu">{platformItems.feishu}</SelectItem>
                <SelectItem value="wechat">{platformItems.wechat}</SelectItem>
                <SelectItem value="dingtalk">{platformItems.dingtalk}</SelectItem>
                <SelectItem value="telegram">{platformItems.telegram}</SelectItem>
                <SelectItem value="discord">{platformItems.discord}</SelectItem>
                <SelectItem value="qq">{platformItems.qq}</SelectItem>
              </SelectContent>
            </Select>
          </div>
          <div className="space-y-1">
            <Label htmlFor={`${field}-appId`} className="text-xs">
              {t("ext.channels.appId")}
            </Label>
            <Input id={`${field}-appId`} value={appId} onChange={(e) => setAppId(e.target.value)} />
          </div>
          <div className="space-y-1">
            <Label htmlFor={`${field}-token`} className="text-xs">
              {t("ext.channels.token")}
            </Label>
            <Input id={`${field}-token`} type="password" value={token} onChange={(e) => setToken(e.target.value)} />
          </div>
          <div className="space-y-1">
            <Label htmlFor={`${field}-dmPolicy`} className="text-xs">
              {t("ext.channels.dmPolicy")}
            </Label>
            <Select
              value={dmPolicy}
              items={dmPolicyItems}
              onValueChange={(v) => {
                if (v !== null) setDmPolicy(v as DmPolicy);
              }}
            >
              <SelectTrigger id={`${field}-dmPolicy`} className="w-full">
                <SelectValue />
              </SelectTrigger>
              <SelectContent>
                <SelectItem value="allowlist">{dmPolicyItems.allowlist}</SelectItem>
                <SelectItem value="pairing">{dmPolicyItems.pairing}</SelectItem>
                <SelectItem value="open">{dmPolicyItems.open}</SelectItem>
              </SelectContent>
            </Select>
          </div>
          <div className="space-y-1">
            <Label htmlFor={`${field}-permissionMode`} className="text-xs">
              {t("ext.channels.permissionMode")}
            </Label>
            <Select
              value={permissionMode}
              items={permissionModeItems}
              onValueChange={(v) => {
                if (v !== null) setPermissionMode(v as ChannelPermissionMode);
              }}
            >
              <SelectTrigger id={`${field}-permissionMode`} className="w-full">
                <SelectValue />
              </SelectTrigger>
              <SelectContent>
                <SelectItem value="plan">{permissionModeItems.plan}</SelectItem>
                <SelectItem value="ask">{permissionModeItems.ask}</SelectItem>
                <SelectItem value="workspace_auto">{permissionModeItems.workspace_auto}</SelectItem>
                <SelectItem value="auto_review">{permissionModeItems.auto_review}</SelectItem>
              </SelectContent>
            </Select>
          </div>
          <div className="space-y-1 sm:col-span-2">
            <Label htmlFor={`${field}-allowFrom`} className="text-xs">
              {t("ext.channels.allowFrom")}
            </Label>
            <Input id={`${field}-allowFrom`} value={allowFrom} onChange={(e) => setAllowFrom(e.target.value)} />
          </div>
          <div className="sm:col-span-2">
            <Button
              type="button"
              size="sm"
              disabled={conn.state !== "connected" || name.trim() === "" || saving}
              onClick={handleSubmit}
            >
              <Plus className="mr-1.5 size-3.5" />
              {t("ext.channels.save")}
            </Button>
          </div>
        </CardContent>
      </Card>

      <div className="space-y-2.5">
        {channels.length === 0 ? (
          <p className="text-xs text-muted-foreground">{t("ext.channels.empty")}</p>
        ) : (
          channels.map((ch) => (
            <Card key={ch.id}>
              <CardHeader className="flex items-center justify-between gap-2 py-3">
                <div className="min-w-0 flex-1">
                  <CardTitle className="flex flex-wrap items-center gap-2 text-sm">
                    <span className="break-all">{ch.name}</span>
                    <Badge variant="secondary">{platformItems[ch.platform]}</Badge>
                    <Badge variant="outline">{dmPolicyItems[ch.accessPolicy.dmPolicy]}</Badge>
                    <Badge variant="outline">{permissionModeItems[ch.permissionMode]}</Badge>
                    {Object.entries(ch.inbox ?? {}).map(([key, count]) =>
                      count > 0 ? (
                        <Badge key={key} variant={key === "queued" ? "outline" : "destructive"}>
                          {t(`ext.channels.count.${key}`, { count })}
                        </Badge>
                      ) : null,
                    )}
                  </CardTitle>
                  <CardDescription className="truncate font-mono text-xs">{ch.baseUrl}</CardDescription>
                </div>
                <div className="flex items-center gap-2">
                  <Switch
                    aria-label={ch.name}
                    disabled={conn.state !== "connected"}
                    checked={ch.enabled}
                    onCheckedChange={(checked) => {
                      void onToggle(ch, checked).catch((error) => {
                        toast.error(`${t("ext.channels.error")}: ${errorDetail(error)}`);
                      });
                    }}
                  />
                  <Button
                    type="button"
                    variant="ghost"
                    size="icon-xs"
                    disabled={conn.state !== "connected"}
                    aria-label={t("ext.channels.deleteTitle")}
                    onClick={() => setPendingDelete(ch)}
                  >
                    <Trash2 className="size-3.5 text-destructive" />
                  </Button>
                </div>
              </CardHeader>
              <Collapsible className="px-4">
                <CollapsibleTrigger render={<Button size="xs" variant="ghost" />}>
                  {t("ext.channels.history")}
                </CollapsibleTrigger>
                <CollapsibleContent>
                  <InboxHistory channel={ch} onHistory={onHistory} t={t} />
                </CollapsibleContent>
              </Collapsible>
            </Card>
          ))
        )}
      </div>

      <ConfirmDialog
        open={pendingDelete !== null}
        title={t("ext.channels.deleteTitle")}
        description={t("ext.channels.deleteDescription")}
        cancelLabel={t("ext.channels.cancel")}
        confirmLabel={t("ext.channels.confirmDelete")}
        onOpenChange={(open) => {
          if (!open) setPendingDelete(null);
        }}
        onConfirm={async () => {
          if (pendingDelete === null) return;
          try {
            await onDelete(pendingDelete.id);
          } catch (error) {
            toast.error(`${t("ext.channels.error")}: ${errorDetail(error)}`);
            throw error;
          }
        }}
      />
    </div>
  );
}

export const plugin = defineDesktopPlugin({
  name: "ext-channels",
  inject: ["host", "slots", "i18n"],
  apply(ctx: SokamiDesktopContext) {
    ctx.i18n.register("zh-CN", zhCN);
    ctx.i18n.register("en-US", enUS);

    const store = createStore<ChannelsState>({ channels: [] });
    const refresh = async (): Promise<void> => {
      const res = await ctx.host.request<{ channels: ChannelConfigRecord[] }>("ext/channels/list", {});
      store.set({ channels: res.channels });
    };

    const unsub = ctx.host.onNotification<{ channels: ChannelConfigRecord[] }>("ext/channels/updated", (p) => {
      store.set({ channels: p.channels });
    });
    const unsubSlot = ctx.slots.register(
      {
        name: "settings.page",
        key: "ext.channels",
        order: 82,
        meta: { title: "ext.channels.title", icon: "MessageSquare", keywords: "ext.channels.keywords" },
        inject: () => ({
          sources: { channels: store, connection: ctx.host.connection },
          onRefresh: refresh,
          onHistory: async (channelId: string) =>
            (await ctx.host.request<{ receipts: ChannelReceipt[] }>("ext/channels/inbox", { channelId })).receipts,
          onSave: async (input: {
            name: string;
            platform: ChannelPlatform;
            appId: string;
            secretToken: string;
            dmPolicy: DmPolicy;
            permissionMode: ChannelPermissionMode;
            allowFrom: string[];
          }) => {
            await ctx.host.request("ext/channels/upsert", {
              name: input.name,
              platform: input.platform,
              appId: input.appId,
              secretToken: input.secretToken,
              enabled: true,
              permissionMode: input.permissionMode,
              accessPolicy: {
                dmPolicy: input.dmPolicy,
                allowFrom: input.allowFrom,
                groupPolicy: "disabled",
                groupAllowFrom: [],
              },
            });
            toast.success(ctx.i18n.t("ext.channels.saved"));
          },
          onToggle: async (ch: ChannelConfigRecord, enabled: boolean) => {
            await ctx.host.request("ext/channels/upsert", {
              id: ch.id,
              name: ch.name,
              platform: ch.platform,
              appId: ch.appId,
              baseUrl: ch.baseUrl,
              enabled,
              accessPolicy: ch.accessPolicy,
              permissionMode: ch.permissionMode,
              projectId: ch.projectId,
            });
          },
          onDelete: async (id: string) => {
            await ctx.host.request("ext/channels/delete", { id });
            toast(ctx.i18n.t("ext.channels.deleted"));
          },
        }),
      },
      ChannelsSettingsPage as ComponentType<never>,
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
