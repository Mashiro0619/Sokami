// Settings page for `@sokami/desktop-mcp`: manage global/project MCP servers, `.mcp.json` trust, OAuth, tools, and `web_fetch`.

import type { ProjectId } from "@sokami/contracts";
import type { Translate } from "@sokami/desktop-i18n";
import type {
  McpResourceInfo,
  McpServerConfig,
  McpServerState,
  McpToolLoadingMode,
  McpTransportKind,
} from "@sokami/host-mcp/protocol";
import type { Source } from "@sokami/store";
import { Alert, AlertAction, AlertDescription } from "@sokami/ui-desktop/components/alert";
import { Badge } from "@sokami/ui-desktop/components/badge";
import { Button } from "@sokami/ui-desktop/components/button";
import { Collapsible, CollapsibleContent, CollapsibleTrigger } from "@sokami/ui-desktop/components/collapsible";
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogTitle,
} from "@sokami/ui-desktop/components/dialog";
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
  FileText,
  Globe,
  KeyRound,
  Lock,
  Pencil,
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
  onStoreSecret(serverKey: string, secret: string): Promise<{ credentialId: string; placeholder: string }>;
  onListResources(serverName: string): Promise<McpResourceInfo[]>;
  onReadResource(
    serverName: string,
    uri: string,
  ): Promise<Array<{ uri: string; mimeType?: string; text?: string; blobBase64?: string }>>;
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
  onStoreSecret,
  onListResources,
  onReadResource,
}: McpSettingsProps) {
  const state = useSyncExternalStore(stateSource.subscribe, stateSource.getSnapshot);
  const connected = useSyncExternalStore(connectedSource.subscribe, connectedSource.getSnapshot);

  const [adding, setAdding] = useState(false);
  const [editingOriginalName, setEditingOriginalName] = useState<string | null>(null);
  const [saving, setSaving] = useState(false);
  const [expandedKeys, setExpandedKeys] = useState<ReadonlySet<string>>(new Set());
  const [thresholdInput, setThresholdInput] = useState(String(state.deferThreshold));

  // New / edit server form state
  const [name, setName] = useState("");
  const [transport, setTransport] = useState<McpTransportKind>("stdio");
  const [command, setCommand] = useState("");
  const [argsText, setArgsText] = useState("");
  const [cwd, setCwd] = useState("");
  const [envText, setEnvText] = useState("");
  const [url, setUrl] = useState("");
  const [headersText, setHeadersText] = useState("");
  const [oauthEnabled, setOAuthEnabled] = useState(false);
  const [oauthClientId, setOAuthClientId] = useState("");
  const [oauthScopesText, setOAuthScopesText] = useState("");

  // Secret storage dialog state (`mcp/storeSecret`)
  const [secretDialogOpen, setSecretDialogOpen] = useState(false);
  const [secretKeyName, setSecretKeyName] = useState("");
  const [secretValue, setSecretValue] = useState("");
  const [secretBusy, setSecretBusy] = useState(false);

  // Resource browser modal state (`mcp/listResources` + `mcp/readResource`)
  const [resourceServer, setResourceServer] = useState<string | null>(null);
  const [resourceList, setResourceList] = useState<readonly McpResourceInfo[]>([]);
  const [resourceLoading, setResourceLoading] = useState(false);
  const [selectedResourceUri, setSelectedResourceUri] = useState<string | null>(null);
  const [resourceReading, setResourceReading] = useState(false);
  const [resourceContents, setResourceContents] = useState<
    readonly { uri: string; mimeType?: string; text?: string; blobBase64?: string }[]
  >([]);

  const resetForm = (): void => {
    setEditingOriginalName(null);
    setName("");
    setTransport("stdio");
    setCommand("");
    setArgsText("");
    setCwd("");
    setEnvText("");
    setUrl("");
    setHeadersText("");
    setOAuthEnabled(false);
    setOAuthClientId("");
    setOAuthScopesText("");
  };

  const openEditForm = (server: McpServerState): void => {
    const cfg = server.config;
    setEditingOriginalName(server.name);
    setName(server.name);
    setTransport(cfg.transport);
    setCommand(cfg.command ?? "");
    setArgsText((cfg.args ?? []).join("\n"));
    setCwd(cfg.cwd ?? "");
    setEnvText(
      Object.entries(cfg.env ?? {})
        .map(([k, v]) => `${k}=${v}`)
        .join("\n"),
    );
    setUrl(cfg.url ?? "");
    setHeadersText(
      Object.entries(cfg.headers ?? {})
        .map(([k, v]) => `${k}: ${v}`)
        .join("\n"),
    );
    setOAuthEnabled(cfg.oauth?.enabled === true);
    setOAuthClientId(cfg.oauth?.clientId ?? "");
    setOAuthScopesText((cfg.oauth?.scopes ?? []).join(" "));
    setAdding(true);
  };

  const handleStoreSecretSubmit = async (): Promise<void> => {
    const trimmedName = name.trim();
    const trimmedSecret = secretValue.trim();
    if (trimmedName === "" || trimmedSecret === "") return;
    setSecretBusy(true);
    try {
      const { placeholder } = await onStoreSecret(`global:${trimmedName}`, trimmedSecret);
      const fieldKey = secretKeyName.trim();
      if (transport === "stdio") {
        const line = fieldKey !== "" ? `${fieldKey}=${placeholder}` : `API_KEY=${placeholder}`;
        setEnvText((prev) => (prev.trim() === "" ? line : `${prev.trimEnd()}\n${line}`));
      } else {
        const line = fieldKey !== "" ? `${fieldKey}: ${placeholder}` : `Authorization: Bearer ${placeholder}`;
        setHeadersText((prev) => (prev.trim() === "" ? line : `${prev.trimEnd()}\n${line}`));
      }
      toast(t("mcp.settings.storeSecretSaved", { placeholder }));
      setSecretValue("");
      setSecretKeyName("");
      setSecretDialogOpen(false);
    } catch (error) {
      toast.error(t("mcp.settings.actionFailed", { message: error instanceof Error ? error.message : String(error) }));
    } finally {
      setSecretBusy(false);
    }
  };

  const handleOpenResources = async (serverName: string): Promise<void> => {
    setResourceServer(serverName);
    setResourceList([]);
    setSelectedResourceUri(null);
    setResourceContents([]);
    setResourceLoading(true);
    try {
      const list = await onListResources(serverName);
      setResourceList(list);
    } catch (error) {
      toast.error(t("mcp.settings.actionFailed", { message: error instanceof Error ? error.message : String(error) }));
      setResourceServer(null);
    } finally {
      setResourceLoading(false);
    }
  };

  const handleSelectResource = async (serverName: string, uri: string): Promise<void> => {
    setSelectedResourceUri(uri);
    setResourceContents([]);
    setResourceReading(true);
    try {
      const contents = await onReadResource(serverName, uri);
      setResourceContents(contents);
    } catch (error) {
      toast.error(t("mcp.settings.actionFailed", { message: error instanceof Error ? error.message : String(error) }));
    } finally {
      setResourceReading(false);
    }
  };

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
      const scopes = oauthScopesText
        .split(/[\s,]+/)
        .map((s) => s.trim())
        .filter((s) => s !== "");
      const existing =
        editingOriginalName !== null
          ? state.servers.find((s) => s.source === "global" && s.name === editingOriginalName)?.config
          : undefined;
      const oauthConfig =
        oauthEnabled || oauthClientId.trim() !== "" || scopes.length > 0
          ? {
              ...(oauthEnabled ? { enabled: true } : {}),
              ...(oauthClientId.trim() !== "" ? { clientId: oauthClientId.trim() } : {}),
              ...(scopes.length > 0 ? { scopes } : {}),
            }
          : undefined;
      const config: McpServerConfig =
        transport === "stdio"
          ? {
              name: trimmedName,
              transport: "stdio",
              command: command.trim(),
              ...(args.length > 0 ? { args } : {}),
              ...(cwd.trim() !== "" ? { cwd: cwd.trim() } : {}),
              ...(Object.keys(env).length > 0 ? { env } : {}),
              enabled: existing?.enabled ?? true,
              toolLoading: existing?.toolLoading ?? "auto",
              ...(existing?.disabledTools !== undefined ? { disabledTools: existing.disabledTools } : {}),
            }
          : {
              name: trimmedName,
              transport: "http",
              url: url.trim(),
              ...(Object.keys(headers).length > 0 ? { headers } : {}),
              ...(oauthConfig !== undefined ? { oauth: oauthConfig } : {}),
              enabled: existing?.enabled ?? true,
              toolLoading: existing?.toolLoading ?? "auto",
              ...(existing?.disabledTools !== undefined ? { disabledTools: existing.disabledTools } : {}),
            };
      await onUpsertServer(config);
      toast(t("mcp.settings.saveSuccess", { name: trimmedName }));
      setAdding(false);
      resetForm();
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
        <Button
          type="button"
          size="sm"
          disabled={!connected}
          onClick={() => {
            if (adding && editingOriginalName === null) {
              setAdding(false);
            } else {
              resetForm();
              setAdding(true);
            }
          }}
        >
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

      {/* Add / Edit Server Form */}
      {adding ? (
        <SettingGroup
          title={
            editingOriginalName !== null
              ? t("mcp.settings.editServer", { name: editingOriginalName })
              : t("mcp.settings.addServer")
          }
        >
          <div className="flex flex-col gap-3.5 p-4">
            <div className="flex flex-col gap-3">
              <div className="flex flex-col gap-1.5">
                <Label htmlFor="mcp-form-name" className="text-xs text-muted-foreground">
                  {t("mcp.settings.formName")}
                </Label>
                <Input
                  id="mcp-form-name"
                  value={name}
                  disabled={editingOriginalName !== null}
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
                  <div className="flex items-center justify-between gap-2">
                    <Label htmlFor="mcp-form-env" className="text-xs text-muted-foreground">
                      {t("mcp.settings.formEnv")}
                    </Label>
                    <Button
                      type="button"
                      variant="ghost"
                      size="xs"
                      disabled={!connected || name.trim() === ""}
                      onClick={() => setSecretDialogOpen(true)}
                    >
                      <Lock className="size-3" />
                      {t("mcp.settings.storeSecret")}
                    </Button>
                  </div>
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
                  <div className="flex items-center justify-between gap-2">
                    <Label htmlFor="mcp-form-headers" className="text-xs text-muted-foreground">
                      {t("mcp.settings.formHeaders")}
                    </Label>
                    <Button
                      type="button"
                      variant="ghost"
                      size="xs"
                      disabled={!connected || name.trim() === ""}
                      onClick={() => setSecretDialogOpen(true)}
                    >
                      <Lock className="size-3" />
                      {t("mcp.settings.storeSecret")}
                    </Button>
                  </div>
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
                {oauthEnabled ? (
                  <div className="grid grid-cols-1 gap-3 sm:grid-cols-2">
                    <div className="flex flex-col gap-1.5">
                      <Label htmlFor="mcp-form-oauth-client" className="text-xs text-muted-foreground">
                        {t("mcp.settings.formOAuthClientId")}
                      </Label>
                      <Input
                        id="mcp-form-oauth-client"
                        value={oauthClientId}
                        onChange={(e) => setOAuthClientId(e.target.value)}
                        className="font-mono text-xs"
                      />
                    </div>
                    <div className="flex flex-col gap-1.5">
                      <Label htmlFor="mcp-form-oauth-scopes" className="text-xs text-muted-foreground">
                        {t("mcp.settings.formOAuthScopes")}
                      </Label>
                      <Input
                        id="mcp-form-oauth-scopes"
                        value={oauthScopesText}
                        onChange={(e) => setOAuthScopesText(e.target.value)}
                        placeholder="read write"
                        className="font-mono text-xs"
                      />
                    </div>
                  </div>
                ) : null}
              </>
            )}

            <div className="flex justify-end gap-2 pt-1">
              <Button
                type="button"
                variant="outline"
                size="sm"
                onClick={() => {
                  setAdding(false);
                  resetForm();
                }}
              >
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

                    {server.status === "connected" && server.resourceCount > 0 ? (
                      <Button
                        type="button"
                        variant="outline"
                        size="xs"
                        disabled={!connected}
                        onClick={() => void handleOpenResources(server.name)}
                      >
                        <FileText className="size-3" />
                        {t("mcp.settings.browseResources", { count: server.resourceCount })}
                      </Button>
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
                      <>
                        <Tooltip>
                          <TooltipTrigger
                            render={
                              <Button
                                type="button"
                                variant="ghost"
                                size="icon-xs"
                                className="text-muted-foreground hover:text-foreground"
                                aria-label={t("mcp.settings.edit")}
                                disabled={!connected}
                                onClick={() => openEditForm(server)}
                              />
                            }
                          >
                            <Pencil className="size-3.5" />
                          </TooltipTrigger>
                          <TooltipContent>{t("mcp.settings.edit")}</TooltipContent>
                        </Tooltip>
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
                      </>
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
                      <AlertDescription className="font-mono text-xs whitespace-pre-wrap break-all">
                        {server.error}
                      </AlertDescription>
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

      {/* Store Encrypted Secret Dialog (`mcp/storeSecret`) */}
      <Dialog open={secretDialogOpen} onOpenChange={setSecretDialogOpen}>
        <DialogContent className="max-w-md">
          <DialogHeader>
            <DialogTitle>{t("mcp.settings.storeSecretTitle", { server: name.trim() })}</DialogTitle>
            <DialogDescription>{t("mcp.settings.storeSecretDesc", { server: name.trim() })}</DialogDescription>
          </DialogHeader>
          <div className="flex flex-col gap-3">
            <div className="flex flex-col gap-1.5">
              <Label htmlFor="mcp-secret-key" className="text-xs text-muted-foreground">
                {t("mcp.settings.storeSecretTarget")}
              </Label>
              <Input
                id="mcp-secret-key"
                value={secretKeyName}
                onChange={(e) => setSecretKeyName(e.target.value)}
                placeholder={transport === "stdio" ? "API_KEY" : "Authorization"}
                className="font-mono text-xs"
              />
            </div>
            <div className="flex flex-col gap-1.5">
              <Label htmlFor="mcp-secret-value" className="text-xs text-muted-foreground">
                {t("mcp.settings.storeSecretField")}
              </Label>
              <Input
                id="mcp-secret-value"
                type="password"
                value={secretValue}
                onChange={(e) => setSecretValue(e.target.value)}
                className="font-mono text-xs"
              />
            </div>
          </div>
          <DialogFooter>
            <Button type="button" variant="outline" size="sm" onClick={() => setSecretDialogOpen(false)}>
              {t("mcp.settings.cancel")}
            </Button>
            <Button
              type="button"
              size="sm"
              disabled={secretBusy || secretValue.trim() === "" || name.trim() === ""}
              onClick={() => void handleStoreSecretSubmit()}
            >
              {t("mcp.settings.storeSecretSubmit")}
            </Button>
          </DialogFooter>
        </DialogContent>
      </Dialog>

      {/* MCP Resources Browser & Preview Dialog (`mcp/listResources` + `mcp/readResource`) */}
      <Dialog
        open={resourceServer !== null}
        onOpenChange={(open) => {
          if (!open) {
            setResourceServer(null);
            setResourceList([]);
            setSelectedResourceUri(null);
            setResourceContents([]);
          }
        }}
      >
        <DialogContent className="flex max-h-[80vh] max-w-3xl flex-col gap-3">
          <DialogHeader>
            <DialogTitle className="font-mono text-base">
              {t("mcp.settings.resourcesTitle", { server: resourceServer ?? "" })}
            </DialogTitle>
          </DialogHeader>
          {resourceLoading ? (
            <p className="py-6 text-center text-xs text-muted-foreground">{t("mcp.settings.resourcesLoading")}</p>
          ) : resourceList.length === 0 ? (
            <p className="py-6 text-center text-xs text-muted-foreground">{t("mcp.settings.resourcesEmpty")}</p>
          ) : (
            <div className="grid min-h-0 flex-1 grid-cols-1 gap-3 overflow-hidden sm:grid-cols-5">
              <div className="flex flex-col gap-1 overflow-y-auto pr-1 sm:col-span-2">
                {resourceList.map((res) => {
                  const selected = selectedResourceUri === res.uri;
                  return (
                    <button
                      key={res.uri}
                      type="button"
                      onClick={() => {
                        if (resourceServer !== null) void handleSelectResource(resourceServer, res.uri);
                      }}
                      className={cn(
                        "flex flex-col items-start gap-0.5 rounded-md border px-2.5 py-2 text-left text-xs transition-colors outline-none focus-visible:ring-2 focus-visible:ring-ring",
                        selected
                          ? "border-primary/50 bg-accent text-accent-foreground"
                          : "border-border/70 bg-background hover:bg-muted/50",
                      )}
                    >
                      <span className="w-full truncate font-medium">{res.name}</span>
                      <span className="w-full truncate font-mono text-muted-foreground">{res.uri}</span>
                    </button>
                  );
                })}
              </div>
              <div className="flex min-h-40 flex-col gap-2 overflow-y-auto rounded-md border border-border bg-muted/30 p-3 sm:col-span-3">
                {selectedResourceUri === null ? (
                  <p className="text-xs text-muted-foreground">
                    {t("mcp.settings.browseResources", { count: resourceList.length })}
                  </p>
                ) : resourceReading ? (
                  <p className="text-xs text-muted-foreground">{t("mcp.settings.resourceReading")}</p>
                ) : (
                  resourceContents.map((part) => (
                    <div
                      key={`${part.uri}:${part.mimeType ?? ""}:${part.text?.slice(0, 32) ?? part.blobBase64?.slice(0, 32) ?? ""}`}
                      className="flex flex-col gap-1"
                    >
                      {part.text !== undefined ? (
                        <pre className="font-mono text-xs leading-relaxed whitespace-pre-wrap break-words text-foreground">
                          {part.text}
                        </pre>
                      ) : (
                        <p className="font-mono text-xs text-muted-foreground">
                          {t("mcp.settings.resourceBinary", {
                            mime: part.mimeType ?? "application/octet-stream",
                            bytes: part.blobBase64 !== undefined ? Math.floor((part.blobBase64.length * 3) / 4) : 0,
                          })}
                        </p>
                      )}
                    </div>
                  ))
                )}
              </div>
            </div>
          )}
          <DialogFooter>
            <Button type="button" variant="outline" size="sm" onClick={() => setResourceServer(null)}>
              {t("mcp.settings.resourceClose")}
            </Button>
          </DialogFooter>
        </DialogContent>
      </Dialog>
    </div>
  );
}
