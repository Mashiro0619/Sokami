// Settings section contributed to `settings.workbench.section` for code diagnostics and optional Tier 2 LSP.

import type { LspServerConfig, LspServerStatus } from "@sokami/host-lsp/protocol";
import { Badge } from "@sokami/ui-desktop/components/badge";
import { Button } from "@sokami/ui-desktop/components/button";
import { Input } from "@sokami/ui-desktop/components/input";
import { toast } from "@sokami/ui-desktop/components/sonner";
import { Spinner } from "@sokami/ui-desktop/components/spinner";
import { Switch } from "@sokami/ui-desktop/components/switch";
import { ConfirmDialog } from "@sokami/ui-desktop/composed/confirm-dialog";
import { RowError } from "@sokami/ui-desktop/composed/row-error";
import { SettingGroup, SettingRow } from "@sokami/ui-desktop/composed/setting-row";
import { useLasting } from "@sokami/ui-desktop/hooks/use-lasting";
import { Plus, RefreshCw, RotateCcw, Trash2 } from "lucide-react";
import { useCallback, useEffect, useRef, useState } from "react";
import type { DiagnosticsSettingsProps } from "../entries.ts";

const EMPTY_SERVERS: Readonly<Record<string, LspServerConfig>> = {};
const LSP_EXTENSION_RE = /^\.[a-z0-9][a-z0-9._-]*$/i;

function tokenizeArgs(raw: string): string[] | null {
  const out: string[] = [];
  let buf = "";
  let quote: '"' | "'" | null = null;
  let hasToken = false;
  for (let i = 0; i < raw.length; i += 1) {
    const ch = raw[i] ?? "";
    if (quote !== null) {
      if (ch === "\\" && quote === '"' && i + 1 < raw.length && (raw[i + 1] === '"' || raw[i + 1] === "\\")) {
        buf += raw[++i] ?? "";
        continue;
      }
      if (ch === quote) {
        quote = null;
        continue;
      }
      buf += ch;
      continue;
    }
    if (ch === '"' || ch === "'") {
      quote = ch;
      hasToken = true;
      continue;
    }
    if (/\s/.test(ch)) {
      if (hasToken) {
        out.push(buf);
        buf = "";
        hasToken = false;
      }
      continue;
    }
    buf += ch;
    hasToken = true;
  }
  if (quote !== null) return null;
  if (hasToken) out.push(buf);
  return out;
}

export function DiagnosticsSettingsSection({
  t,
  useConnection,
  useScope,
  useEnabled,
  useAutoAfterEdit,
  useCustomCommand,
  useLspEnabled,
  useLspServers,
  onSetEnabled,
  onSetAutoAfterEdit,
  onSetCustomCommand,
  onSetLspEnabled,
  onSetLspServers,
  onFetchLspStatus,
  onRestartLsp,
}: DiagnosticsSettingsProps) {
  const connected = useConnection((c) => c.state === "connected");
  const scope = useScope();
  const enabled = useEnabled() ?? true;
  const autoAfterEdit = useAutoAfterEdit() ?? true;
  const customCommand = useCustomCommand() ?? "";
  const lspEnabled = useLspEnabled() ?? false;
  const lspServers = useLspServers() ?? EMPTY_SERVERS;
  const statusSeqRef = useRef(0);

  const [cmdDraft, setCmdDraft] = useState(customCommand);
  const [saving, setSaving] = useState<string | null>(null);
  const [errorKey, setErrorKey] = useState<string | null>(null);
  const [savedCmd, setSavedCmd] = useState(false);

  // Live LSP server status for the active project (`lsp/status` + `lsp/restart`).
  const [lspStatusList, setLspStatusList] = useState<readonly LspServerStatus[]>([]);
  const [loadingStatus, setLoadingStatus] = useState(false);
  const [restartingLsp, setRestartingLsp] = useState(false);
  const loadingStatusSlow = useLasting(loadingStatus);
  const restartingLspSlow = useLasting(restartingLsp);

  // New custom LSP server form fields (`lsp.servers`).
  const [newId, setNewId] = useState("");
  const [newCommand, setNewCommand] = useState("");
  const [newArgs, setNewArgs] = useState("--stdio");
  const [newExts, setNewExts] = useState("");
  const [serverFormError, setServerFormError] = useState<string | null>(null);
  const [removeServerId, setRemoveServerId] = useState<string | null>(null);

  useEffect(() => {
    setCmdDraft(customCommand);
  }, [customCommand]);

  const activeProjectId = scope.projectId;
  const activeProjectName = scope.projectName ?? scope.projectPath ?? "";

  const refreshLspStatus = useCallback(
    async (notifyOnError = false): Promise<void> => {
      const seq = ++statusSeqRef.current;
      if (!connected || activeProjectId === null) {
        setLspStatusList([]);
        setLoadingStatus(false);
        return;
      }
      setLoadingStatus(true);
      try {
        const res = await onFetchLspStatus(activeProjectId);
        if (seq === statusSeqRef.current) setLspStatusList(res.servers);
      } catch (error) {
        if (notifyOnError && seq === statusSeqRef.current) {
          const reason = error instanceof Error ? error.message : String(error);
          toast.error(t("diagnostics.settings.lspStatusFailed", { reason }));
        }
      } finally {
        if (seq === statusSeqRef.current) setLoadingStatus(false);
      }
    },
    [connected, activeProjectId, onFetchLspStatus, t],
  );

  // Refresh LSP status whenever the user opens settings, switches project, or toggles/edits LSP settings.
  // biome-ignore lint/correctness/useExhaustiveDependencies: lspEnabled and lspServers changes warrant re-probing status.
  useEffect(() => {
    if (connected && activeProjectId !== null && lspEnabled) {
      void refreshLspStatus(false);
    } else {
      statusSeqRef.current += 1;
      setLspStatusList([]);
      setLoadingStatus(false);
    }
  }, [connected, activeProjectId, lspEnabled, lspServers, refreshLspStatus]);

  const runSave = (key: string, promise: Promise<void>, onSuccess?: () => void): Promise<void> => {
    setSaving(key);
    return promise
      .then(
        () => {
          setErrorKey(null);
          onSuccess?.();
        },
        () => setErrorKey(key),
      )
      .finally(() => setSaving(null));
  };

  const handleRestartLsp = async (): Promise<void> => {
    if (!connected || activeProjectId === null || restartingLsp) return;
    setRestartingLsp(true);
    try {
      const { stopped } = await onRestartLsp(activeProjectId);
      toast(t("diagnostics.settings.lspRestarted", { count: stopped }));
      await refreshLspStatus(false);
    } catch (error) {
      const reason = error instanceof Error ? error.message : String(error);
      toast.error(t("diagnostics.settings.lspRestartFailed", { reason }));
    } finally {
      setRestartingLsp(false);
    }
  };

  const handleAddCustomServer = (): void => {
    const id = newId.trim();
    const command = newCommand.trim();
    const extensions = newExts
      .split(/[,\s]+/)
      .map((ext) => ext.trim())
      .filter((ext) => ext !== "")
      .map((ext) => (ext.startsWith(".") ? ext.toLowerCase() : `.${ext.toLowerCase()}`));
    const args = tokenizeArgs(newArgs);
    if (
      id === "" ||
      command === "" ||
      extensions.length === 0 ||
      extensions.some((ext) => !LSP_EXTENSION_RE.test(ext)) ||
      args === null
    ) {
      setServerFormError(t("diagnostics.settings.lspServerInvalid"));
      return;
    }
    const nextEntry: LspServerConfig = {
      command,
      ...(args.length > 0 ? { args } : {}),
      extensions,
    };
    const nextMap: Record<string, LspServerConfig> = { ...lspServers, [id]: nextEntry };
    setServerFormError(null);
    runSave("lspServers", onSetLspServers(nextMap), () => {
      setNewId("");
      setNewCommand("");
      setNewArgs("--stdio");
      setNewExts("");
    });
  };

  const handleRemoveCustomServer = (id: string): Promise<void> => {
    const { [id]: _removed, ...rest } = lspServers;
    return runSave("lspServers", onSetLspServers(rest));
  };

  const customServerEntries = Object.entries(lspServers);

  return (
    <SettingGroup title={t("diagnostics.settings.group")}>
      <SettingRow
        title={t("diagnostics.settings.enabled")}
        description={t("diagnostics.settings.enabledDesc")}
        below={errorKey === "enabled" ? <RowError>{t("diagnostics.settings.saveFailed")}</RowError> : undefined}
      >
        <Switch
          checked={enabled}
          disabled={!connected || saving === "enabled"}
          aria-label={t("diagnostics.settings.enabled")}
          onCheckedChange={(checked) => runSave("enabled", onSetEnabled(checked === true))}
        />
      </SettingRow>

      <SettingRow
        title={t("diagnostics.settings.autoAfterEdit")}
        description={t("diagnostics.settings.autoAfterEditDesc")}
        below={errorKey === "auto" ? <RowError>{t("diagnostics.settings.saveFailed")}</RowError> : undefined}
      >
        <Switch
          checked={autoAfterEdit}
          disabled={!connected || !enabled || saving === "auto"}
          aria-label={t("diagnostics.settings.autoAfterEdit")}
          onCheckedChange={(checked) => runSave("auto", onSetAutoAfterEdit(checked === true))}
        />
      </SettingRow>

      <SettingRow
        title={t("diagnostics.settings.customCommand")}
        description={t("diagnostics.settings.customCommandDesc")}
        below={errorKey === "custom" ? <RowError>{t("diagnostics.settings.saveFailed")}</RowError> : undefined}
      >
        <div className="flex w-72 items-center gap-1.5">
          <Input
            value={cmdDraft}
            disabled={!connected || saving === "custom"}
            placeholder={t("diagnostics.settings.customPlaceholder")}
            aria-label={t("diagnostics.settings.customCommand")}
            className="h-8 font-mono text-xs"
            onChange={(event) => {
              setCmdDraft(event.target.value);
              setSavedCmd(false);
            }}
          />
          <Button
            type="button"
            size="sm"
            variant="outline"
            disabled={!connected || saving === "custom" || cmdDraft.trim() === customCommand.trim()}
            onClick={() =>
              runSave("custom", onSetCustomCommand(cmdDraft.trim()), () => {
                setSavedCmd(true);
              })
            }
          >
            {savedCmd ? t("diagnostics.settings.saved") : t("diagnostics.settings.save")}
          </Button>
        </div>
      </SettingRow>

      <SettingRow
        title={t("diagnostics.settings.lspEnabled")}
        description={t("diagnostics.settings.lspEnabledDesc")}
        below={errorKey === "lsp" ? <RowError>{t("diagnostics.settings.saveFailed")}</RowError> : undefined}
      >
        <Switch
          checked={lspEnabled}
          disabled={!connected || !enabled || saving === "lsp"}
          aria-label={t("diagnostics.settings.lspEnabled")}
          onCheckedChange={(checked) => runSave("lsp", onSetLspEnabled(checked === true))}
        />
      </SettingRow>

      <SettingRow
        title={t("diagnostics.settings.lspStatus")}
        description={
          activeProjectId !== null
            ? t("diagnostics.settings.lspStatusDesc", { project: activeProjectName })
            : t("diagnostics.settings.lspStatusNoProject")
        }
        below={
          activeProjectId !== null && lspStatusList.length > 0 ? (
            <div className="mt-1.5 flex flex-wrap gap-1.5">
              {lspStatusList.map((srv) => (
                <Badge
                  key={srv.id}
                  variant={srv.running ? "default" : srv.available ? "secondary" : "outline"}
                  className="gap-1.5 font-mono text-xs"
                >
                  <span>{srv.id}</span>
                  <span className="opacity-75">
                    {srv.running
                      ? t("diagnostics.settings.lspStateRunning")
                      : srv.available
                        ? t("diagnostics.settings.lspStateReady")
                        : t("diagnostics.settings.lspStateMissing")}
                  </span>
                </Badge>
              ))}
            </div>
          ) : undefined
        }
      >
        <div className="flex items-center gap-1.5">
          <Button
            type="button"
            size="sm"
            variant="outline"
            disabled={!connected || activeProjectId === null || loadingStatus}
            onClick={() => void refreshLspStatus(true)}
          >
            {loadingStatusSlow ? <Spinner className="size-3.5" /> : <RefreshCw className="size-3.5" />}
            <span>{t("diagnostics.settings.lspRefresh")}</span>
          </Button>
          <Button
            type="button"
            size="sm"
            variant="outline"
            disabled={!connected || activeProjectId === null || !lspEnabled || restartingLsp}
            onClick={() => void handleRestartLsp()}
          >
            {restartingLspSlow ? <Spinner className="size-3.5" /> : <RotateCcw className="size-3.5" />}
            <span>{t("diagnostics.settings.lspRestart")}</span>
          </Button>
        </div>
      </SettingRow>

      <SettingRow
        title={t("diagnostics.settings.lspServers")}
        description={t("diagnostics.settings.lspServersDesc")}
        below={
          <div className="mt-2 space-y-2">
            {customServerEntries.length > 0 ? (
              <div className="space-y-1">
                {customServerEntries.map(([id, cfg]) => (
                  <div
                    key={id}
                    className="flex items-center justify-between gap-2 rounded-md border border-border/70 bg-muted/20 px-2.5 py-1.5 text-xs"
                  >
                    <div className="min-w-0 flex-1 space-y-0.5 font-mono">
                      <div className="truncate font-medium text-foreground">
                        {id} <span className="font-normal text-muted-foreground">({cfg.extensions.join(", ")})</span>
                      </div>
                      <div className="truncate text-muted-foreground">
                        {cfg.command}
                        {cfg.args !== undefined && cfg.args.length > 0 ? ` ${cfg.args.join(" ")}` : ""}
                      </div>
                    </div>
                    <Button
                      type="button"
                      size="icon-xs"
                      variant="ghost"
                      disabled={!connected || saving === "lspServers"}
                      aria-label={t("diagnostics.settings.lspServerRemove")}
                      onClick={() => setRemoveServerId(id)}
                    >
                      <Trash2 className="size-3.5 text-muted-foreground hover:text-destructive" />
                    </Button>
                  </div>
                ))}
              </div>
            ) : null}

            <div className="grid grid-cols-1 gap-1.5 sm:grid-cols-2 lg:grid-cols-4">
              <Input
                value={newId}
                disabled={!connected || saving === "lspServers"}
                placeholder={t("diagnostics.settings.lspServerId")}
                aria-label={t("diagnostics.settings.lspServerId")}
                className="h-8 font-mono text-xs"
                onChange={(event) => {
                  setNewId(event.target.value);
                  setServerFormError(null);
                }}
              />
              <Input
                value={newCommand}
                disabled={!connected || saving === "lspServers"}
                placeholder={t("diagnostics.settings.lspServerCommand")}
                aria-label={t("diagnostics.settings.lspServerCommand")}
                className="h-8 font-mono text-xs"
                onChange={(event) => {
                  setNewCommand(event.target.value);
                  setServerFormError(null);
                }}
              />
              <Input
                value={newArgs}
                disabled={!connected || saving === "lspServers"}
                placeholder={t("diagnostics.settings.lspServerArgs")}
                aria-label={t("diagnostics.settings.lspServerArgs")}
                className="h-8 font-mono text-xs"
                onChange={(event) => setNewArgs(event.target.value)}
              />
              <div className="flex items-center gap-1.5">
                <Input
                  value={newExts}
                  disabled={!connected || saving === "lspServers"}
                  placeholder={t("diagnostics.settings.lspServerExts")}
                  aria-label={t("diagnostics.settings.lspServerExts")}
                  className="h-8 min-w-0 flex-1 font-mono text-xs"
                  onChange={(event) => {
                    setNewExts(event.target.value);
                    setServerFormError(null);
                  }}
                />
                <Button
                  type="button"
                  size="sm"
                  variant="outline"
                  disabled={!connected || saving === "lspServers"}
                  onClick={handleAddCustomServer}
                >
                  <Plus className="size-3.5" />
                  <span>{t("diagnostics.settings.lspServerAdd")}</span>
                </Button>
              </div>
            </div>

            {serverFormError !== null ? <RowError>{serverFormError}</RowError> : null}
            {errorKey === "lspServers" ? <RowError>{t("diagnostics.settings.saveFailed")}</RowError> : null}
          </div>
        }
      >
        <span />
      </SettingRow>
      <ConfirmDialog
        open={removeServerId !== null}
        onOpenChange={(open) => {
          if (!open) setRemoveServerId(null);
        }}
        title={t("diagnostics.settings.lspRemoveConfirmTitle")}
        description={t("diagnostics.settings.lspRemoveConfirmBody", { id: removeServerId ?? "" })}
        cancelLabel={t("diagnostics.settings.lspRemoveConfirmCancel")}
        confirmLabel={t("diagnostics.settings.lspServerRemove")}
        confirmVariant="destructive"
        onConfirm={() => {
          if (removeServerId === null) return;
          return handleRemoveCustomServer(removeServerId);
        }}
      />
    </SettingGroup>
  );
}
