// Settings page for `@sokami/desktop-mcp`: manage global/project MCP servers, `.mcp.json` trust, OAuth, tools, and `web_fetch`.

import type { ProjectId } from "@sokami/contracts";
import type { Translate } from "@sokami/desktop-i18n";
import type { McpServerConfig, McpServerState, McpToolLoadingMode, McpTransportKind } from "@sokami/host-mcp/protocol";
import type { Source } from "@sokami/store";
import { Alert, AlertAction, AlertDescription } from "@sokami/ui-desktop/components/alert";
import { Badge } from "@sokami/ui-desktop/components/badge";
import { Button } from "@sokami/ui-desktop/components/button";
import { Collapsible, CollapsibleContent, CollapsibleTrigger } from "@sokami/ui-desktop/components/collapsible";
import { Empty, EmptyDescription, EmptyHeader } from "@sokami/ui-desktop/components/empty";
import { Input } from "@sokami/ui-desktop/components/input";
import { Label } from "@sokami/ui-desktop/components/label";
import { toast } from "@sokami/ui-desktop/components/sonner";
import { Switch } from "@sokami/ui-desktop/components/switch";
import { Textarea } from "@sokami/ui-desktop/components/textarea";
import { ToggleGroup, ToggleGroupItem } from "@sokami/ui-desktop/components/toggle-group";
import { Tooltip, TooltipContent, TooltipTrigger } from "@sokami/ui-desktop/components/tooltip";
import { SettingGroup, SettingRow } from "@sokami/ui-desktop/composed/setting-row";
import { cn } from "@sokami/ui-desktop/lib/utils";
import {
  ChevronDown,
  ChevronRight,
  Globe,
  KeyRound,
  Plus,
  RefreshCw,
  ShieldAlert,
  ShieldCheck,
  Trash2,
} from "lucide-react";
import { useEffect, useState, useSyncExternalStore } from "react";

export interface McpViewState {
  readonly loading: boolean;
  readonly servers: readonly McpServerState[];
  readonly deferThreshold: number;
  readonly totalEnabledTools: number;
  readonly webFetchEnabled: boolean;
  readonly webFetchAllowLocalhost: boolean;
}

export interface McpSettingsProps {
  readonly t: Translate;
  readonly stateSource: Source<McpViewState>;
  readonly connectedSource: Source<boolean>;
  onReload(): Promise<void>;
  onUpsertServer(config: McpServerConfig): Promise<void>;
  onRemoveServer(name: string): Promise<void>;
  onSetServerEnabled(key: string, enabled: boolean): Promise<void>;
  onSetToolEnabled(key: string, toolName: string, enabled: boolean): Promise<void>;
  onSetToolLoading(key: string, mode: McpToolLoadingMode): Promise<void>;
  onTrustProject(projectId: ProjectId, serverName: string, digest: string): Promise<void>;
  onRevokeTrust(projectId: ProjectId, serverName: string): Promise<void>;
  onReconnect(key: string): Promise<void>;
  onStartOAuth(key: string): Promise<void>;
  onRevokeOAuth(key: string): Promise<void>;
  onSetDeferThreshold(value: number): Promise<void>;
  onSetWebFetchEnabled(enabled: boolean): Promise<void>;
  onSetWebFetchAllowLocalhost(allow: boolean): Promise<void>;
}

function parseKeyValueLines(raw: string, separator: "=" | ":"): Record<string, string> {
  const out: Record<string, string> = {};
  for (const line of raw.split(/\r?\n/)) {
    const trimmed = line.trim();
    if (trimmed === "" || trimmed.startsWith("#")) continue;
    const idx = trimmed.indexOf(separator);
    if (idx <= 0) continue;
    const k = trimmed.slice(0, idx).trim();
    const v = trimmed.slice(idx + 1).trim();
    if (k !== "") out[k] = v;
  }
  return out;
}

function statusMeta(status: McpServerState["status"], t: Translate): { label: string; dotClass: string } {
  switch (status) {
    case "connected":
      return { label: t("mcp.settings.statusConnected"), dotClass: "bg-success" };
    case "connecting":
      return { label: t("mcp.settings.statusConnecting"), dotClass: "bg-warning animate-pulse" };
    case "untrusted":
      return { label: t("mcp.settings.statusUntrusted"), dotClass: "bg-warning" };
    case "auth_required":
      return { label: t("mcp.settings.statusAuthRequired"), dotClass: "bg-warning" };
    case "error":
      return { label: t("mcp.settings.statusError"), dotClass: "bg-destructive" };
    default:
      return { label: t("mcp.settings.statusDisconnected"), dotClass: "bg-muted-foreground/50" };
  }
}

export function McpSettingsPage({
  t,
  stateSource,
  connectedSource,
  onReload,
  onUpsertServer,
  onRemoveServer,
  onSetServerEnabled,
  onSetToolEnabled,
  onSetToolLoading,
  onTrustProject,
  onRevokeTrust,
  onReconnect,
  onStartOAuth,
  onRevokeOAuth,
  onSetDeferThreshold,
  onSetWebFetchEnabled,
  onSetWebFetchAllowLocalhost,
}: McpSettingsProps) {
  const state = useSyncExternalStore(stateSource.subscribe, stateSource.getSnapshot);
  const connected = useSyncExternalStore(connectedSource.subscribe, connectedSource.getSnapshot);

  const [adding, setAdding] = useState(false);
  const [saving, setSaving] = useState(false);
  const [expandedKeys, setExpandedKeys] = useState<ReadonlySet<string>>(new Set());
  const [thresholdInput, setThresholdInput] = useState(String(state.deferThreshold));

  // New server form state
  const [name, setName] = useState("");
  const [transport, setTransport] = useState<McpTransportKind>("stdio");
  const [command, setCommand] = useState("");
  const [argsText, setArgsText] = useState("");
  const [cwd, setCwd] = useState("");
  const [envText, setEnvText] = useState("");
  const [url, setUrl] = useState("");
  const [headersText, setHeadersText] = useState("");
  const [oauthEnabled, setOAuthEnabled] = useState(false);

  useEffect(() => {
    setThresholdInput(String(state.deferThreshold));
  }, [state.deferThreshold]);

  useEffect(() => {
    if (connected) void onReload();
  }, [connected, onReload]);

  const toggleExpanded = (key: string): void => {
    setExpandedKeys((prev) => {
      const next = new Set(prev);
      if (next.has(key)) next.delete(key);
      else next.add(key);
      return next;
    });
  };

  const runAction = async (fn: () => Promise<void>): Promise<void> => {
    try {
      await fn();
    } catch (error) {
      toast(t("mcp.settings.actionFailed", { message: error instanceof Error ? error.message : String(error) }));
    }
  };

  const handleSaveServer = async (): Promise<void> => {
    const trimmedName = name.trim();
    if (trimmedName === "") return;
    setSaving(true);
    try {
      const args = argsText
        .split(/\r?\n/)
        .map((s) => s.trim())
        .filter((s) => s !== "");
      const env = parseKeyValueLines(envText, "=");
      const headers = parseKeyValueLines(headersText, ":");
      const config: McpServerConfig =
        transport === "stdio"
          ? {
              name: trimmedName,
              transport: "stdio",
              command: command.trim(),
              ...(args.length > 0 ? { args } : {}),
              ...(cwd.trim() !== "" ? { cwd: cwd.trim() } : {}),
              ...(Object.keys(env).length > 0 ? { env } : {}),
              enabled: true,
              toolLoading: "auto",
            }
          : {
              name: trimmedName,
              transport: "http",
              url: url.trim(),
              ...(Object.keys(headers).length > 0 ? { headers } : {}),
              ...(oauthEnabled ? { oauth: { enabled: true } } : {}),
              enabled: true,
              toolLoading: "auto",
            };
      await onUpsertServer(config);
      toast(t("mcp.settings.saveSuccess", { name: trimmedName }));
      setAdding(false);
      setName("");
      setCommand("");
      setArgsText("");
      setCwd("");
      setEnvText("");
      setUrl("");
      setHeadersText("");
      setOAuthEnabled(false);
    } catch (error) {
      toast(t("mcp.settings.actionFailed", { message: error instanceof Error ? error.message : String(error) }));
    } finally {
      setSaving(false);
    }
  };

  const commitThreshold = (): void => {
    const n = Number.parseInt(thresholdInput, 10);
    if (!Number.isFinite(n) || n < 0 || n > 500 || n === state.deferThreshold) {
      setThresholdInput(String(state.deferThreshold));
      return;
    }
    void runAction(() => onSetDeferThreshold(n));
  };

  return (
    <div className="flex flex-col gap-5">
      <p className="text-sm text-muted-foreground">{t("mcp.settings.subtitle")}</p>

      {/* Built-in web_fetch & global defer threshold card */}
      <SettingGroup>
        <SettingRow
          title={
            <span className="inline-flex items-center gap-2">
              <Globe className="size-4 text-muted-foreground" />
              <span>{t("mcp.settings.webFetchTitle")}</span>
            </span>
          }
          description={t("mcp.settings.webFetchDesc")}
        >
          <Switch
            aria-label={t("mcp.settings.webFetchTitle")}
            checked={state.webFetchEnabled}
            disabled={!connected}
            onCheckedChange={(checked) => void runAction(() => onSetWebFetchEnabled(checked))}
          />
        </SettingRow>

        {state.webFetchEnabled ? (
          <SettingRow title={t("mcp.settings.webFetchLocalhost")} description={t("mcp.settings.webFetchLocalhostDesc")}>
            <Switch
              aria-label={t("mcp.settings.webFetchLocalhost")}
              checked={state.webFetchAllowLocalhost}
              disabled={!connected}
              onCheckedChange={(checked) => void runAction(() => onSetWebFetchAllowLocalhost(checked))}
            />
          </SettingRow>
        ) : null}

        <SettingRow
          title={t("mcp.settings.deferThreshold")}
          description={
            <>
              <span>{t("mcp.settings.deferThresholdDesc")}</span>
              <span className="mt-0.5 block font-mono text-xs tabular-nums">
                {t("mcp.settings.deferStatus", {
                  total: state.totalEnabledTools,
                  threshold: state.deferThreshold,
                })}
              </span>
            </>
          }
        >
          <Input
            type="number"
            min={0}
            max={500}
            aria-label={t("mcp.settings.deferThreshold")}
            value={thresholdInput}
            disabled={!connected}
            onChange={(e) => setThresholdInput(e.target.value)}
            onBlur={commitThreshold}
            onKeyDown={(e) => {
              if (e.key === "Enter") commitThreshold();
            }}
            className="w-20 text-right font-mono text-sm tabular-nums"
          />
        </SettingRow>
      </SettingGroup>

      {/* Toolbar */}
      <div className="flex flex-wrap items-center justify-between gap-2">
        <Button type="button" size="sm" disabled={!connected} onClick={() => setAdding((v) => !v)}>
          <Plus className="size-3.5" />
          {t("mcp.settings.addServer")}
        </Button>
        <Button
          type="button"
          variant="outline"
          size="sm"
          disabled={!connected || state.loading}
          onClick={() => void onReload()}
        >
          <RefreshCw className={cn("size-3.5", state.loading && "animate-spin")} />
          {t("mcp.settings.refresh")}
        </Button>
      </div>

      {/* Add Server Form */}
      {adding ? (
        <SettingGroup title={t("mcp.settings.addServer")}>
          <div className="flex flex-col gap-3.5 p-4">
            <div className="flex flex-col gap-3">
              <div className="flex flex-col gap-1.5">
                <Label htmlFor="mcp-form-name" className="text-xs text-muted-foreground">
                  {t("mcp.settings.formName")}
                </Label>
                <Input
                  id="mcp-form-name"
                  value={name}
                  onChange={(e) => setName(e.target.value)}
                  placeholder={t("mcp.settings.formNamePlaceholder")}
                />
              </div>
              <div className="flex flex-col gap-1.5">
                <span className="text-xs font-medium text-muted-foreground">{t("mcp.settings.formTransport")}</span>
                <ToggleGroup
                  variant="outline"
                  spacing={0}
                  aria-label={t("mcp.settings.formTransport")}
                  value={[transport]}
                  onValueChange={(value) => {
                    const next = value[0];
                    if (next === "stdio" || next === "http") setTransport(next);
                  }}
                >
                  <ToggleGroupItem value="stdio" className="px-3! text-xs">
                    {t("mcp.settings.transportStdio")}
                  </ToggleGroupItem>
                  <ToggleGroupItem value="http" className="px-3! text-xs">
                    {t("mcp.settings.transportHttp")}
                  </ToggleGroupItem>
                </ToggleGroup>
              </div>
            </div>

            {transport === "stdio" ? (
              <>
                <div className="grid grid-cols-1 gap-3 sm:grid-cols-2">
                  <div className="flex flex-col gap-1.5">
                    <Label htmlFor="mcp-form-command" className="text-xs text-muted-foreground">
                      {t("mcp.settings.formCommand")}
                    </Label>
                    <Input
                      id="mcp-form-command"
                      value={command}
                      onChange={(e) => setCommand(e.target.value)}
                      placeholder={t("mcp.settings.formCommandPlaceholder")}
                      className="font-mono text-xs"
                    />
                  </div>
                  <div className="flex flex-col gap-1.5">
                    <Label htmlFor="mcp-form-cwd" className="text-xs text-muted-foreground">
                      {t("mcp.settings.formCwd")}
                    </Label>
                    <Input
                      id="mcp-form-cwd"
                      value={cwd}
                      onChange={(e) => setCwd(e.target.value)}
                      className="font-mono text-xs"
                    />
                  </div>
                </div>
                <div className="flex flex-col gap-1.5">
                  <Label htmlFor="mcp-form-args" className="text-xs text-muted-foreground">
                    {t("mcp.settings.formArgs")}
                  </Label>
                  <Textarea
                    id="mcp-form-args"
                    rows={3}
                    value={argsText}
                    onChange={(e) => setArgsText(e.target.value)}
                    placeholder={t("mcp.settings.formArgsPlaceholder")}
                    className="font-mono text-xs"
                  />
                </div>
                <div className="flex flex-col gap-1.5">
                  <Label htmlFor="mcp-form-env" className="text-xs text-muted-foreground">
                    {t("mcp.settings.formEnv")}
                  </Label>
                  <Textarea
                    id="mcp-form-env"
                    rows={2}
                    value={envText}
                    onChange={(e) => setEnvText(e.target.value)}
                    className="font-mono text-xs"
                  />
                </div>
              </>
            ) : (
              <>
                <div className="flex flex-col gap-1.5">
                  <Label htmlFor="mcp-form-url" className="text-xs text-muted-foreground">
                    {t("mcp.settings.formUrl")}
                  </Label>
                  <Input
                    id="mcp-form-url"
                    value={url}
                    onChange={(e) => setUrl(e.target.value)}
                    placeholder={t("mcp.settings.formUrlPlaceholder")}
                    className="font-mono text-xs"
                  />
                </div>
                <div className="flex flex-col gap-1.5">
                  <Label htmlFor="mcp-form-headers" className="text-xs text-muted-foreground">
                    {t("mcp.settings.formHeaders")}
                  </Label>
                  <Textarea
                    id="mcp-form-headers"
                    rows={2}
                    value={headersText}
                    onChange={(e) => setHeadersText(e.target.value)}
                    className="font-mono text-xs"
                  />
                </div>
                <div className="flex items-center justify-between pt-0.5">
                  <Label htmlFor="mcp-form-oauth" className="text-xs font-medium">
                    {t("mcp.settings.formOAuth")}
                  </Label>
                  <Switch id="mcp-form-oauth" checked={oauthEnabled} onCheckedChange={setOAuthEnabled} />
                </div>
              </>
            )}

            <div className="flex justify-end gap-2 pt-1">
              <Button type="button" variant="outline" size="sm" onClick={() => setAdding(false)}>
                {t("mcp.settings.cancel")}
              </Button>
              <Button
                type="button"
                size="sm"
                disabled={
                  saving || name.trim() === "" || (transport === "stdio" ? command.trim() === "" : url.trim() === "")
                }
                onClick={() => void handleSaveServer()}
              >
                {t("mcp.settings.save")}
              </Button>
            </div>
          </div>
        </SettingGroup>
      ) : null}

      {/* Server List */}
      {state.servers.length === 0 ? (
        <Empty className="border border-dashed">
          <EmptyHeader>
            <EmptyDescription>{t("mcp.settings.empty")}</EmptyDescription>
          </EmptyHeader>
        </Empty>
      ) : (
        <div className="flex flex-col gap-3">
          {state.servers.map((server) => {
            const meta = statusMeta(server.status, t);
            const expanded = expandedKeys.has(server.key);
            const targetSummary =
              server.config.transport === "stdio"
                ? [server.config.command, ...(server.config.args ?? [])].filter(Boolean).join(" ")
                : (server.config.url ?? "");

            return (
              <SettingGroup key={server.key}>
                <div className="flex flex-wrap items-center justify-between gap-3 px-4 py-3">
                  <div className="min-w-0 flex-1">
                    <div className="flex flex-wrap items-center gap-2">
                      <span className={`size-2 shrink-0 rounded-full ${meta.dotClass}`} />
                      <span className="font-mono text-sm font-medium">{server.name}</span>
                      <Badge variant="outline">
                        {server.source === "project" ? t("mcp.settings.sourceProject") : t("mcp.settings.sourceGlobal")}
                      </Badge>
                      <Badge variant="secondary">{meta.label}</Badge>
                      {server.effectiveDeferred && server.status === "connected" ? (
                        <Badge variant="outline" className="text-muted-foreground">
                          {t("mcp.settings.deferredBadge")}
                        </Badge>
                      ) : null}
                    </div>
                    <Tooltip>
                      <TooltipTrigger render={<p className="mt-1 truncate font-mono text-xs text-muted-foreground" />}>
                        {targetSummary}
                      </TooltipTrigger>
                      <TooltipContent className="max-w-md font-mono break-all">{targetSummary}</TooltipContent>
                    </Tooltip>
                    {server.status === "connected" ? (
                      <p className="mt-0.5 text-xs text-muted-foreground">
                        {t("mcp.settings.statsSummary", {
                          tools: server.tools.length,
                          resources: server.resourceCount,
                          prompts: server.promptCount,
                        })}
                      </p>
                    ) : null}
                  </div>

                  <div className="flex shrink-0 flex-wrap items-center gap-2">
                    <ToggleGroup
                      variant="outline"
                      size="sm"
                      spacing={0}
                      disabled={!connected}
                      value={[server.toolLoading]}
                      onValueChange={(value) => {
                        const next = value[0];
                        if (next === "auto" || next === "eager" || next === "deferred") {
                          void runAction(() => onSetToolLoading(server.key, next));
                        }
                      }}
                    >
                      <ToggleGroupItem value="auto" className="h-6 px-2 text-xs font-normal">
                        {t("mcp.settings.loadingAuto")}
                      </ToggleGroupItem>
                      <ToggleGroupItem value="eager" className="h-6 px-2 text-xs font-normal">
                        {t("mcp.settings.loadingEager")}
                      </ToggleGroupItem>
                      <ToggleGroupItem value="deferred" className="h-6 px-2 text-xs font-normal">
                        {t("mcp.settings.loadingDeferred")}
                      </ToggleGroupItem>
                    </ToggleGroup>

                    {server.config.transport === "http" && server.trusted ? (
                      server.oauthConnected ? (
                        <Button
                          type="button"
                          variant="outline"
                          size="xs"
                          disabled={!connected}
                          onClick={() => void runAction(() => onRevokeOAuth(server.key))}
                        >
                          <KeyRound className="size-3" />
                          {t("mcp.settings.oauthRevoke")}
                        </Button>
                      ) : (
                        <Button
                          type="button"
                          variant="outline"
                          size="xs"
                          disabled={!connected}
                          onClick={() => void runAction(() => onStartOAuth(server.key))}
                        >
                          <KeyRound className="size-3" />
                          {t("mcp.settings.oauthLogin")}
                        </Button>
                      )
                    ) : null}

                    {server.trusted ? (
                      <Tooltip>
                        <TooltipTrigger
                          render={
                            <Button
                              type="button"
                              variant="ghost"
                              size="icon-xs"
                              aria-label={t("mcp.settings.reconnect")}
                              disabled={!connected}
                              onClick={() => void runAction(() => onReconnect(server.key))}
                            />
                          }
                        >
                          <RefreshCw className="size-3.5 text-muted-foreground" />
                        </TooltipTrigger>
                        <TooltipContent>{t("mcp.settings.reconnect")}</TooltipContent>
                      </Tooltip>
                    ) : null}

                    {server.source === "global" ? (
                      <Tooltip>
                        <TooltipTrigger
                          render={
                            <Button
                              type="button"
                              variant="ghost"
                              size="icon-xs"
                              className="text-muted-foreground hover:text-destructive"
                              aria-label={t("mcp.settings.remove")}
                              disabled={!connected}
                              onClick={() => void runAction(() => onRemoveServer(server.name))}
                            />
                          }
                        >
                          <Trash2 className="size-3.5" />
                        </TooltipTrigger>
                        <TooltipContent>{t("mcp.settings.remove")}</TooltipContent>
                      </Tooltip>
                    ) : server.trusted && server.projectId !== null ? (
                      <Button
                        type="button"
                        variant="ghost"
                        size="xs"
                        disabled={!connected}
                        onClick={() => {
                          const pid = server.projectId;
                          if (pid !== null) void runAction(() => onRevokeTrust(pid, server.name));
                        }}
                      >
                        {t("mcp.settings.trustRevoke")}
                      </Button>
                    ) : null}

                    <Switch
                      aria-label={server.name}
                      checked={server.config.enabled !== false}
                      disabled={!connected || !server.trusted}
                      onCheckedChange={(checked) => void runAction(() => onSetServerEnabled(server.key, checked))}
                    />
                  </div>
                </div>

                {/* Project `.mcp.json` Trust Gate Banner */}
                {!server.trusted && server.projectId !== null ? (
                  <div className="border-t border-border p-3">
                    <Alert variant="warning" className="has-data-[slot=alert-action]:pr-30">
                      <ShieldAlert aria-hidden="true" />
                      <AlertDescription className="min-w-0 text-xs">
                        <p>{t("mcp.settings.trustWarning", { digest: server.trustDigest.slice(0, 12) })}</p>
                        <p className="mt-0.5 truncate font-mono opacity-80">{targetSummary}</p>
                      </AlertDescription>
                      <AlertAction>
                        <Button
                          type="button"
                          size="xs"
                          disabled={!connected}
                          onClick={() => {
                            const pid = server.projectId;
                            if (pid !== null) {
                              void runAction(() => onTrustProject(pid, server.name, server.trustDigest));
                            }
                          }}
                        >
                          <ShieldCheck className="size-3.5" />
                          {t("mcp.settings.trustApprove")}
                        </Button>
                      </AlertAction>
                    </Alert>
                  </div>
                ) : null}

                {/* Error Alert */}
                {server.error !== undefined && server.error !== "" ? (
                  <div className="border-t border-border px-4 py-2">
                    <Alert variant="destructive">
                      <AlertDescription className="font-mono text-xs break-all">{server.error}</AlertDescription>
                    </Alert>
                  </div>
                ) : null}

                {/* Expandable Per-Tool Switches */}
                {server.tools.length > 0 ? (
                  <Collapsible
                    open={expanded}
                    onOpenChange={() => toggleExpanded(server.key)}
                    className="border-t border-border"
                  >
                    <CollapsibleTrigger
                      render={
                        <button
                          type="button"
                          className="flex w-full items-center gap-1.5 px-4 py-2 text-left text-xs text-muted-foreground transition-colors outline-none hover:bg-muted/40 hover:text-foreground focus-visible:ring-2 focus-visible:ring-ring/50"
                        />
                      }
                    >
                      {expanded ? <ChevronDown className="size-3.5" /> : <ChevronRight className="size-3.5" />}
                      <span>
                        {expanded
                          ? t("mcp.settings.hideTools")
                          : t("mcp.settings.expandTools", { count: server.tools.length })}
                      </span>
                    </CollapsibleTrigger>
                    <CollapsibleContent className="divide-y divide-border border-t border-border bg-muted/20">
                      {server.tools.map((tool) => (
                        <div key={tool.exposedName} className="flex items-center justify-between gap-3 px-4 py-2.5">
                          <div className="min-w-0 flex-1">
                            <div className="flex flex-wrap items-center gap-1.5">
                              <span className="font-mono text-xs font-medium">{tool.originalName}</span>
                              {tool.annotations?.readOnlyHint === true ? (
                                <Badge variant="outline">{t("mcp.settings.annotationReadOnly")}</Badge>
                              ) : null}
                              {tool.annotations?.destructiveHint === true ? (
                                <Badge variant="destructive">{t("mcp.settings.annotationDestructive")}</Badge>
                              ) : null}
                            </div>
                            <Tooltip>
                              <TooltipTrigger
                                render={<p className="mt-0.5 line-clamp-2 text-xs text-muted-foreground" />}
                              >
                                {tool.description}
                              </TooltipTrigger>
                              {tool.description !== "" ? (
                                <TooltipContent className="max-w-sm">{tool.description}</TooltipContent>
                              ) : null}
                            </Tooltip>
                          </div>
                          <Switch
                            aria-label={tool.originalName}
                            checked={tool.enabled}
                            disabled={!connected}
                            onCheckedChange={(checked) =>
                              void runAction(() => onSetToolEnabled(server.key, tool.originalName, checked))
                            }
                          />
                        </div>
                      ))}
                    </CollapsibleContent>
                  </Collapsible>
                ) : null}
              </SettingGroup>
            );
          })}
        </div>
      )}
    </div>
  );
}
