// Permissions & Guardian settings page registered into `settings.page` (`key: "permissions"`).
// Built on official shadcn `Select`, `Input`, `Switch`, `Checkbox`, `Button`, `Badge`, `AlertDialog`, and `SettingGroup`/`SettingRow`.

import type { ModelId, PermissionRuleId, ProjectId } from "@sokami/contracts";
import type { ConnectionState } from "@sokami/desktop-connection";
import type { SlotComponentProps } from "@sokami/desktop-slots";
import type { ModelProvider, ReasoningLevel } from "@sokami/host-models/protocol";
import type {
  PermissionErrorCode,
  PermissionMode,
  PermissionRule,
  PermissionRuleDecision,
  PermissionRulePattern,
  PermissionRuleScope,
} from "@sokami/host-permissions/protocol";
import type { Project } from "@sokami/host-projects/protocol";
import type { SandboxStatus } from "@sokami/host-sandbox/protocol";
import type { Source } from "@sokami/store";
import { Badge } from "@sokami/ui-desktop/components/badge";
import { Button } from "@sokami/ui-desktop/components/button";
import { Input } from "@sokami/ui-desktop/components/input";
import { InputGroup, InputGroupAddon, InputGroupInput } from "@sokami/ui-desktop/components/input-group";
import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from "@sokami/ui-desktop/components/select";
import { Switch } from "@sokami/ui-desktop/components/switch";
import { Tooltip, TooltipContent, TooltipTrigger } from "@sokami/ui-desktop/components/tooltip";
import { DataTable, type DataTableColumnDef, DataTableColumnHeader } from "@sokami/ui-desktop/composed/data-table";
import { Details } from "@sokami/ui-desktop/composed/details";
import { RowError } from "@sokami/ui-desktop/composed/row-error";
import { SettingGroup, SettingRow } from "@sokami/ui-desktop/composed/setting-row";
import { Trash2 } from "lucide-react";
import { useCallback, useEffect, useMemo, useState } from "react";
import type { PermissionsStore } from "../store.ts";

export interface PermissionsSettingsInjected {
  sources: {
    connection: Source<ConnectionState>;
    providers: Source<readonly ModelProvider[]>;
    projects: Source<readonly Project[]>;
    guardianModel: Source<unknown>;
    guardianReasoning: Source<unknown>;
    guardianTimeoutMs: Source<unknown>;
    fullAccessDangerConfirm: Source<unknown>;
    sandboxMode: Source<unknown>;
    sandboxProxy: Source<unknown>;
  };
  readSandboxStatus(): Promise<SandboxStatus>;
  onSetDefaultMode(mode: PermissionMode): Promise<void>;
  onRetryMode(): void;
  onRetryRules(): void;
  onSetGuardianModel(modelId: ModelId | null): Promise<void>;
  onSetGuardianReasoning(reasoning: ReasoningLevel): Promise<void>;
  onSetGuardianTimeoutMs(ms: number): Promise<void>;
  onSetFullAccessDangerConfirm(enabled: boolean): Promise<void>;
  onAddRule(input: {
    scope: PermissionRuleScope;
    projectId?: ProjectId | null;
    toolName: string;
    pattern: PermissionRulePattern;
    decision: PermissionRuleDecision;
  }): Promise<void>;
  onRemoveRule(ruleId: PermissionRuleId): Promise<void>;
}

export type PermissionsSettingsProps = SlotComponentProps<
  "settings.page",
  // biome-ignore lint/complexity/noBannedTypes: no child slots.
  {},
  PermissionsStore,
  PermissionsSettingsInjected
>;

const REASONING_LEVELS: readonly ReasoningLevel[] = ["off", "minimal", "low", "medium", "high", "xhigh", "max"];
const PATH_ACCESS_KINDS: readonly ("any" | "read" | "write")[] = ["any", "read", "write"];
const DEFAULT_MODEL_SENTINEL = "__default__";

function extractErrorCode(err: unknown): string | undefined {
  if (typeof err !== "object" || err === null) return undefined;
  const obj = err as { code?: unknown; data?: { code?: unknown } };
  if (typeof obj.data?.code === "string") return obj.data.code;
  if (typeof obj.code === "string") return obj.code;
  return undefined;
}

function formatRulePattern(rule: PermissionRule): string {
  switch (rule.pattern.kind) {
    case "command_prefix":
      return rule.pattern.tokens.join(" ");
    case "path_prefix":
      return `${rule.pattern.access}: ${rule.pattern.path}`;
    case "tool":
      return rule.pattern.toolName;
    case "domain":
      return `domain: ${rule.pattern.domain}`;
    case "mcp_server":
      return rule.pattern.tool !== undefined
        ? `mcp: ${rule.pattern.server}/${rule.pattern.tool}`
        : `mcp: ${rule.pattern.server}`;
  }
}

function OptionSelect<T extends string>({
  items,
  value,
  disabled,
  ariaLabel,
  triggerClassName,
  onChange,
}: {
  readonly items: readonly { readonly value: T; readonly label: string }[];
  readonly value: T;
  readonly disabled: boolean;
  readonly ariaLabel: string;
  readonly triggerClassName?: string;
  readonly onChange: (value: T) => void;
}) {
  return (
    <Select
      items={items}
      disabled={disabled}
      value={value}
      onValueChange={(next) => {
        const matched = items.find((entry) => entry.value === next);
        if (matched !== undefined) onChange(matched.value);
      }}
    >
      <SelectTrigger
        aria-label={ariaLabel}
        {...(triggerClassName === undefined ? {} : { className: triggerClassName })}
      >
        <SelectValue />
      </SelectTrigger>
      <SelectContent aria-label={ariaLabel}>
        {items.map((entry) => (
          <SelectItem key={entry.value} value={entry.value}>
            {entry.label}
          </SelectItem>
        ))}
      </SelectContent>
    </Select>
  );
}

export function PermissionsSettingsPage({
  t,
  useStore: usePermState,
  useConnection,
  useProviders,
  useProjects,
  useGuardianModel,
  useGuardianReasoning,
  useGuardianTimeoutMs,
  useFullAccessDangerConfirm,
  useSandboxMode,
  useSandboxProxy,
  readSandboxStatus,
  onSetDefaultMode,
  onRetryMode,
  onRetryRules,
  onSetGuardianModel,
  onSetGuardianReasoning,
  onSetGuardianTimeoutMs,
  onSetFullAccessDangerConfirm,
  onAddRule,
  onRemoveRule,
}: PermissionsSettingsProps) {
  const connected = useConnection((c) => c.state === "connected");
  const caps = usePermState((s) => s.modes.default);
  const defaultMode = caps?.mode;
  const rulesFailed = usePermState((s) => s.rulesFailed);
  const rules = usePermState((s) => s.rules);
  const providers = useProviders();
  const projects = useProjects();
  const models = providers.flatMap((p) => p.models);
  const guardianModel = useGuardianModel();
  const guardianReasoning = useGuardianReasoning();
  const guardianTimeoutMs = useGuardianTimeoutMs();
  const fullAccessDangerConfirm = useFullAccessDangerConfirm();
  const sandboxMode = useSandboxMode();
  const sandboxProxy = useSandboxProxy();

  const [ruleScope, setRuleScope] = useState<PermissionRuleScope>("global");
  const [ruleProjectId, setRuleProjectId] = useState<ProjectId | "">("");
  const [patternKind, setPatternKind] = useState<"command" | "path">("command");
  const [pathAccess, setPathAccess] = useState<"any" | "read" | "write">("any");
  const [ruleInput, setRuleInput] = useState("");
  const [decision, setDecision] = useState<PermissionRuleDecision>("allow");
  const [ruleError, setRuleError] = useState<string | null>(null);

  const timeoutSec = typeof guardianTimeoutMs === "number" ? Math.round(guardianTimeoutMs / 1000) : 90;
  const [timeoutDraft, setTimeoutDraft] = useState(String(timeoutSec));
  useEffect(() => {
    setTimeoutDraft(String(timeoutSec));
  }, [timeoutSec]);

  const effectiveProjectId =
    ruleScope === "project" ? (ruleProjectId !== "" ? ruleProjectId : (projects[0]?.id ?? null)) : null;

  const modeItems = (caps?.allowedModes ?? []).map((m) => ({ value: m, label: t(`permissions.mode.${m}`) }));
  const guardianModelValue =
    typeof guardianModel === "string" && guardianModel !== "" ? guardianModel : DEFAULT_MODEL_SENTINEL;
  const guardianModelItems = [
    { value: DEFAULT_MODEL_SENTINEL, label: t("permissions.settings.guardianModelDefault") },
    ...models.map((m) => ({ value: m.id, label: m.name })),
  ];
  const guardianReasoningValue: ReasoningLevel =
    typeof guardianReasoning === "string" && REASONING_LEVELS.includes(guardianReasoning as ReasoningLevel)
      ? (guardianReasoning as ReasoningLevel)
      : "off";
  const selectedGuardianModel =
    guardianModelValue !== DEFAULT_MODEL_SENTINEL ? models.find((m) => m.id === guardianModelValue) : undefined;
  const guardianSupportsReasoning =
    selectedGuardianModel === undefined || selectedGuardianModel.reasoningLevels.length > 0;
  const availableReasoningLevels: readonly ReasoningLevel[] =
    selectedGuardianModel === undefined
      ? REASONING_LEVELS
      : selectedGuardianModel.reasoningLevels.length > 0
        ? ["off", ...selectedGuardianModel.reasoningLevels]
        : ["off"];
  const guardianReasoningItems = availableReasoningLevels.map((level) => ({
    value: level,
    label: t(`permissions.settings.reasoning.${level}`),
  }));
  const pathAccessItems = PATH_ACCESS_KINDS.map((access) => ({
    value: access,
    label: t(`permissions.settings.rulePathAccess.${access}`),
  }));
  const decisionItems: { value: PermissionRuleDecision; label: string }[] = [
    { value: "allow", label: t("permissions.settings.ruleDecision.allow") },
    { value: "deny", label: t("permissions.settings.ruleDecision.deny") },
  ];
  const scopeItems: { value: PermissionRuleScope; label: string }[] = [
    { value: "global", label: t("permissions.settings.ruleScope.global") },
    ...(projects.length > 0 ? [{ value: "project" as const, label: t("permissions.settings.ruleScope.project") }] : []),
  ];
  const projectItems = projects.map((p) => ({ value: p.id, label: p.name }));
  const patternKindItems: { value: "command" | "path"; label: string }[] = [
    { value: "command", label: t("permissions.settings.rulePatternKind.command") },
    { value: "path", label: t("permissions.settings.rulePatternKind.path") },
  ];

  const [saveError, setSaveError] = useState<string | null>(null);

  const commitTimeout = (): void => {
    const parsed = Number(timeoutDraft.trim());
    if (!Number.isFinite(parsed)) {
      setTimeoutDraft(String(timeoutSec));
      return;
    }
    const clamped = Math.max(5, Math.min(300, Math.round(parsed)));
    setTimeoutDraft(String(clamped));
    if (clamped !== timeoutSec) {
      setSaveError(null);
      void onSetGuardianTimeoutMs(clamped * 1000).catch(() => {
        setTimeoutDraft(String(timeoutSec));
        setSaveError(t("permissions.settings.saveFailed"));
      });
    }
  };

  const handleDefaultModeChange = (next: PermissionMode): void => {
    if (next === defaultMode) return;
    setSaveError(null);
    void onSetDefaultMode(next).catch(() => setSaveError(t("permissions.settings.saveFailed")));
  };

  const handleAdd = (): void => {
    const raw = ruleInput.trim();
    if (raw === "") return;
    if (ruleScope === "project" && effectiveProjectId === null) return;
    setRuleError(null);

    let toolName: string;
    let pattern: PermissionRulePattern;
    if (patternKind === "command") {
      const tokens = raw.split(/\s+/).filter(Boolean);
      if (tokens.length === 0) return;
      toolName = "shell";
      pattern = { kind: "command_prefix", tokens };
    } else {
      toolName = "*";
      pattern = { kind: "path_prefix", path: raw, access: pathAccess };
    }

    void onAddRule({
      scope: ruleScope,
      ...(ruleScope === "project" && effectiveProjectId !== null ? { projectId: effectiveProjectId } : {}),
      toolName,
      pattern,
      decision,
    })
      .then(() => setRuleInput(""))
      .catch((err: unknown) => {
        const code = extractErrorCode(err);
        if (code === ("permission.banned_prefix" satisfies PermissionErrorCode)) {
          setRuleError(t("permissions.settings.ruleBannedPrefix"));
        } else if (code === ("permission.invalid_pattern" satisfies PermissionErrorCode)) {
          setRuleError(t("permissions.settings.ruleInvalidPattern"));
        } else {
          setRuleError(t("permissions.settings.ruleAddFailed"));
        }
      });
  };

  const [removingIds, setRemovingIds] = useState<ReadonlySet<PermissionRuleId>>(() => new Set());
  const projectNameById = useMemo(() => new Map(projects.map((p) => [p.id, p.name])), [projects]);

  const handleRemoveRule = useCallback(
    (ruleId: PermissionRuleId) => {
      if (removingIds.has(ruleId)) return;
      setRuleError(null);
      setRemovingIds((prev) => {
        const next = new Set(prev);
        next.add(ruleId);
        return next;
      });
      void onRemoveRule(ruleId)
        .catch(() => setRuleError(t("permissions.settings.ruleRemoveFailed")))
        .finally(() => {
          setRemovingIds((prev) => {
            if (!prev.has(ruleId)) return prev;
            const next = new Set(prev);
            next.delete(ruleId);
            return next;
          });
        });
    },
    [onRemoveRule, removingIds, t],
  );

  return (
    <div className="flex flex-col gap-6">
      {saveError !== null ? <RowError>{saveError}</RowError> : null}
      <SettingGroup title={t("permissions.settings.title")}>
        <SettingRow
          title={t("permissions.settings.defaultMode")}
          description={
            defaultMode === undefined ? t("permissions.mode.loading") : t(`permissions.mode.${defaultMode}.desc`)
          }
        >
          {defaultMode === undefined ? (
            <Button
              type="button"
              variant="ghost"
              size="sm"
              disabled={!connected || caps === undefined}
              onClick={onRetryMode}
            >
              {t(caps === null ? "permissions.mode.retry" : "permissions.mode.loading")}
            </Button>
          ) : (
            <OptionSelect
              items={modeItems}
              disabled={!connected}
              value={defaultMode}
              ariaLabel={t("permissions.settings.defaultMode")}
              triggerClassName="min-w-44"
              onChange={handleDefaultModeChange}
            />
          )}
        </SettingRow>

        <SettingRow
          title={t("permissions.settings.fullAccessConfirm")}
          description={t("permissions.settings.fullAccessConfirmHint")}
        >
          <Switch
            aria-label={t("permissions.settings.fullAccessConfirm")}
            disabled={!connected}
            checked={fullAccessDangerConfirm !== false}
            onCheckedChange={(checked) => {
              setSaveError(null);
              void onSetFullAccessDangerConfirm(checked).catch(() =>
                setSaveError(t("permissions.settings.saveFailed")),
              );
            }}
          />
        </SettingRow>
      </SettingGroup>

      <SettingGroup title={t("permissions.sandbox.title")}>
        {connected ? (
          <SandboxStatusRows key={JSON.stringify([sandboxMode, sandboxProxy])} t={t} read={readSandboxStatus} />
        ) : (
          <SettingRow title={t("permissions.sandbox.unknown")} description={t("permissions.sandbox.disconnected")} />
        )}
        <SettingRow title={t("permissions.sandbox.scope")} description={t("permissions.sandbox.exclusions")} />
      </SettingGroup>

      <SettingGroup title={t("permissions.settings.guardianSection")}>
        <SettingRow
          title={t("permissions.settings.guardianModel")}
          description={t("permissions.settings.guardianModelHint")}
        >
          <OptionSelect
            items={guardianModelItems}
            disabled={!connected}
            value={guardianModelValue}
            ariaLabel={t("permissions.settings.guardianModel")}
            triggerClassName="min-w-48 max-w-60"
            onChange={(value) => {
              setSaveError(null);
              void onSetGuardianModel(value === DEFAULT_MODEL_SENTINEL ? null : (value as ModelId)).catch(() =>
                setSaveError(t("permissions.settings.saveFailed")),
              );
            }}
          />
        </SettingRow>

        <SettingRow
          title={t("permissions.settings.guardianReasoning")}
          description={t("permissions.settings.guardianReasoningHint")}
        >
          <OptionSelect
            items={guardianReasoningItems}
            disabled={!connected || !guardianSupportsReasoning}
            value={availableReasoningLevels.includes(guardianReasoningValue) ? guardianReasoningValue : "off"}
            ariaLabel={t("permissions.settings.guardianReasoning")}
            triggerClassName="min-w-28"
            onChange={(level) => {
              setSaveError(null);
              void onSetGuardianReasoning(level).catch(() => setSaveError(t("permissions.settings.saveFailed")));
            }}
          />
        </SettingRow>

        <SettingRow
          title={t("permissions.settings.guardianTimeout")}
          description={t("permissions.settings.guardianTimeoutHint")}
        >
          <InputGroup className="w-28">
            <InputGroupInput
              type="text"
              inputMode="numeric"
              aria-label={t("permissions.settings.guardianTimeout")}
              disabled={!connected}
              value={timeoutDraft}
              onChange={(e) => setTimeoutDraft(e.target.value.replace(/[^\d]/g, ""))}
              onBlur={commitTimeout}
              onKeyDown={(e) => {
                if (e.nativeEvent.isComposing || e.keyCode === 229) return;
                if (e.key === "Enter") {
                  e.preventDefault();
                  commitTimeout();
                }
              }}
              className="tabular-nums"
            />
            <InputGroupAddon align="inline-end">{t("permissions.settings.secondsUnit")}</InputGroupAddon>
          </InputGroup>
        </SettingRow>
      </SettingGroup>

      <SettingGroup title={t("permissions.settings.rulesSection")}>
        <div className="flex flex-col gap-3 px-4 py-3.5">
          <div className="flex flex-col gap-2">
            <div className="flex flex-wrap items-center gap-2">
              <OptionSelect
                items={decisionItems}
                disabled={!connected}
                value={decision}
                ariaLabel={t("permissions.settings.ruleDecisionLabel")}
                onChange={setDecision}
              />
              <OptionSelect
                items={scopeItems}
                disabled={!connected}
                value={ruleScope}
                ariaLabel={t("permissions.settings.ruleScopeLabel")}
                onChange={setRuleScope}
              />
              {ruleScope === "project" && projects.length > 0 && effectiveProjectId !== null && (
                <OptionSelect
                  items={projectItems}
                  disabled={!connected}
                  value={effectiveProjectId}
                  ariaLabel={t("permissions.settings.ruleProjectLabel")}
                  triggerClassName="max-w-44"
                  onChange={setRuleProjectId}
                />
              )}
              <OptionSelect
                items={patternKindItems}
                disabled={!connected}
                value={patternKind}
                ariaLabel={t("permissions.settings.rulePatternKindLabel")}
                onChange={setPatternKind}
              />
              {patternKind === "path" && (
                <OptionSelect
                  items={pathAccessItems}
                  disabled={!connected}
                  value={pathAccess}
                  ariaLabel={t("permissions.settings.rulePathAccessLabel")}
                  onChange={setPathAccess}
                />
              )}
            </div>

            <div className="flex items-center gap-2">
              <Input
                type="text"
                aria-label={
                  patternKind === "command"
                    ? t("permissions.settings.addRulePlaceholder")
                    : t("permissions.settings.addPathPlaceholder")
                }
                disabled={!connected}
                value={ruleInput}
                onChange={(e) => setRuleInput(e.target.value)}
                onKeyDown={(e) => {
                  if (!e.nativeEvent.isComposing && e.keyCode !== 229 && e.key === "Enter") {
                    e.preventDefault();
                    handleAdd();
                  }
                }}
                placeholder={
                  patternKind === "command"
                    ? t("permissions.settings.addRulePlaceholder")
                    : t("permissions.settings.addPathPlaceholder")
                }
                className="min-w-0 flex-1 font-mono text-code"
              />

              <Button
                type="button"
                size="default"
                disabled={
                  !connected || ruleInput.trim() === "" || (ruleScope === "project" && effectiveProjectId === null)
                }
                onClick={handleAdd}
              >
                {t("permissions.settings.addRuleButton")}
              </Button>
            </div>
          </div>

          {ruleError !== null && <RowError className="mt-0">{ruleError}</RowError>}

          {rulesFailed ? (
            <Button type="button" variant="outline" size="sm" disabled={!connected} onClick={onRetryRules}>
              {t("permissions.rules.retry")}
            </Button>
          ) : rules.length === 0 ? (
            <p className="text-xs text-muted-foreground">{t("permissions.settings.rulesEmpty")}</p>
          ) : (
            <PermissionRulesTable
              rules={rules}
              projectNameById={projectNameById}
              removingIds={removingIds}
              connected={connected}
              t={t}
              onRemove={handleRemoveRule}
            />
          )}
        </div>
      </SettingGroup>
    </div>
  );
}

function SandboxStatusRows({
  t,
  read,
}: {
  readonly t: PermissionsSettingsProps["t"];
  readonly read: PermissionsSettingsInjected["readSandboxStatus"];
}) {
  const [attempt, setAttempt] = useState(0);
  const [status, setStatus] = useState<SandboxStatus | null>();
  // biome-ignore lint/correctness/useExhaustiveDependencies: each retry starts a fresh status read.
  useEffect(() => {
    let active = true;
    void read().then(
      (value) => {
        if (active) setStatus(value);
      },
      () => {
        if (active) setStatus(null);
      },
    );
    return () => {
      active = false;
    };
  }, [read, attempt]);

  if (status === undefined) return <SettingRow title={t("permissions.sandbox.loading")} />;
  if (status === null) {
    return (
      <SettingRow title={t("permissions.sandbox.unknown")} description={t("permissions.sandbox.failed")}>
        <Button
          type="button"
          size="sm"
          variant="outline"
          onClick={() => {
            setStatus(undefined);
            setAttempt((n) => n + 1);
          }}
        >
          {t("permissions.sandbox.retry")}
        </Button>
      </SettingRow>
    );
  }
  const proxyConflict = status.mode === "read-only" && status.backend === "linux-bwrap" && status.networkProxyEnabled;
  const blocked = status.mode !== "off" && (!status.available || proxyConflict);
  return (
    <>
      <SettingRow
        title={t(`permissions.sandbox.${status.mode}`)}
        description={t("permissions.sandbox.processes")}
        below={
          blocked ? (
            <>
              <RowError>
                {t(proxyConflict ? "permissions.sandbox.proxyConflict" : "permissions.sandbox.blocked")}
              </RowError>
              {status.reason && <Details text={status.reason} />}
            </>
          ) : undefined
        }
      >
        <Badge variant={blocked ? "destructive" : "secondary"}>{t(`permissions.sandbox.${status.backend}`)}</Badge>
        <Badge variant={status.available ? "outline" : "destructive"}>
          {t(status.available ? "permissions.sandbox.available" : "permissions.sandbox.unavailable")}
        </Badge>
      </SettingRow>
      <SettingRow title={t("permissions.sandbox.network")} description={t("permissions.sandbox.networkHint")}>
        <Badge variant="outline">
          {t(
            !status.networkProxyEnabled
              ? "permissions.sandbox.proxyOff"
              : status.mode === "off"
                ? "permissions.sandbox.proxyInactive"
                : "permissions.sandbox.proxyRequested",
          )}
        </Badge>
      </SettingRow>
    </>
  );
}

function PermissionRulesTable({
  rules,
  projectNameById,
  removingIds,
  connected,
  t,
  onRemove,
}: {
  readonly rules: readonly PermissionRule[];
  readonly projectNameById: ReadonlyMap<ProjectId, string>;
  readonly removingIds: ReadonlySet<PermissionRuleId>;
  readonly connected: boolean;
  readonly t: PermissionsSettingsProps["t"];
  readonly onRemove: (ruleId: PermissionRuleId) => void;
}) {
  const columns = useMemo<readonly DataTableColumnDef<PermissionRule, unknown>[]>(
    () => [
      {
        id: "decision",
        accessorFn: (row) => row.decision,
        header: ({ column }) => <DataTableColumnHeader column={column} title={t("permissions.settings.colDecision")} />,
        cell: ({ row }) => (
          <Badge variant={row.original.decision === "allow" ? "secondary" : "destructive"}>
            {t(`permissions.settings.ruleDecision.${row.original.decision}`)}
          </Badge>
        ),
      },
      {
        id: "scope",
        accessorFn: (row) => {
          if (row.scope === "project" && row.projectId !== null) {
            return `${t("permissions.settings.ruleScope.project")}: ${projectNameById.get(row.projectId) ?? row.projectId}`;
          }
          return t(`permissions.settings.ruleScope.${row.scope}`);
        },
        header: ({ column }) => <DataTableColumnHeader column={column} title={t("permissions.settings.colScope")} />,
        cell: ({ getValue }) => {
          const text = String(getValue());
          return (
            <Tooltip>
              <TooltipTrigger render={<Badge variant="outline" className="max-w-44" />}>
                <span className="truncate">{text}</span>
              </TooltipTrigger>
              <TooltipContent className="break-all">{text}</TooltipContent>
            </Tooltip>
          );
        },
      },
      {
        id: "toolName",
        accessorFn: (row) => row.toolName,
        header: ({ column }) => <DataTableColumnHeader column={column} title={t("permissions.settings.colTool")} />,
        cell: ({ row }) => <span className="font-mono text-xs text-muted-foreground">{row.original.toolName}</span>,
      },
      {
        id: "pattern",
        accessorFn: (row) => formatRulePattern(row),
        header: ({ column }) => <DataTableColumnHeader column={column} title={t("permissions.settings.colPattern")} />,
        cell: ({ getValue }) => {
          const patternText = String(getValue());
          return (
            <Tooltip>
              <TooltipTrigger render={<span className="block max-w-64 truncate font-mono text-xs text-foreground" />}>
                {patternText}
              </TooltipTrigger>
              <TooltipContent className="max-w-md font-mono break-all whitespace-pre-wrap">
                {patternText}
              </TooltipContent>
            </Tooltip>
          );
        },
      },
      {
        id: "actions",
        enableSorting: false,
        header: () => null,
        cell: ({ row }) => {
          const removing = removingIds.has(row.original.id);
          return (
            <div className="flex justify-end">
              <Button
                type="button"
                variant="ghost"
                size="icon-xs"
                disabled={!connected || removing}
                focusableWhenDisabled={removing}
                aria-label={t("permissions.settings.ruleDelete")}
                onClick={() => onRemove(row.original.id)}
              >
                <Trash2 className="size-3.5 text-muted-foreground" />
              </Button>
            </div>
          );
        },
      },
    ],
    [connected, onRemove, projectNameById, removingIds, t],
  );

  const filterRule = useCallback(
    (row: PermissionRule, query: string): boolean => {
      const proj = row.projectId !== null ? (projectNameById.get(row.projectId) ?? row.projectId) : "";
      const decisionLabel = t(`permissions.settings.ruleDecision.${row.decision}`);
      const scopeLabel = t(`permissions.settings.ruleScope.${row.scope}`);
      return `${row.decision} ${decisionLabel} ${row.scope} ${scopeLabel} ${proj} ${row.toolName} ${formatRulePattern(row)}`
        .toLowerCase()
        .includes(query);
    },
    [projectNameById, t],
  );

  return (
    <DataTable
      columns={columns}
      data={rules}
      getRowId={(row) => row.id}
      searchPlaceholder={t("permissions.settings.rulesSearch")}
      clearSearchLabel={t("permissions.settings.rulesSearchClear")}
      filterFn={filterRule}
      emptyContent={t("permissions.settings.rulesNoMatch")}
      ariaLabel={t("permissions.settings.rulesSection")}
    />
  );
}
