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
import type { Source } from "@sokami/store";
import {
  AlertDialog,
  AlertDialogAction,
  AlertDialogCancel,
  AlertDialogContent,
  AlertDialogDescription,
  AlertDialogFooter,
  AlertDialogHeader,
  AlertDialogTitle,
} from "@sokami/ui-desktop/components/alert-dialog";
import { Badge } from "@sokami/ui-desktop/components/badge";
import { Button } from "@sokami/ui-desktop/components/button";
import { Checkbox } from "@sokami/ui-desktop/components/checkbox";
import { Input } from "@sokami/ui-desktop/components/input";
import { InputGroup, InputGroupAddon, InputGroupInput } from "@sokami/ui-desktop/components/input-group";
import { Label } from "@sokami/ui-desktop/components/label";
import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from "@sokami/ui-desktop/components/select";
import { toast } from "@sokami/ui-desktop/components/sonner";
import { Switch } from "@sokami/ui-desktop/components/switch";
import { RowError } from "@sokami/ui-desktop/composed/row-error";
import { SettingGroup, SettingRow } from "@sokami/ui-desktop/composed/setting-row";
import { Trash2 } from "lucide-react";
import { useEffect, useId, useState } from "react";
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
  };
  onSetDefaultMode(mode: PermissionMode): Promise<void>;
  onAcknowledgeRisk(mode: PermissionMode): void;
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

const MODES: readonly PermissionMode[] = ["plan", "ask", "workspace_auto", "auto_review", "full_access"];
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
  onSetDefaultMode,
  onAcknowledgeRisk,
  onSetGuardianModel,
  onSetGuardianReasoning,
  onSetGuardianTimeoutMs,
  onSetFullAccessDangerConfirm,
  onAddRule,
  onRemoveRule,
}: PermissionsSettingsProps) {
  const connected = useConnection((c) => c.state === "connected");
  const defaultMode = usePermState((s) => s.defaultMode);
  const acknowledged = usePermState((s) => s.acknowledgedHighRiskModes);
  const rules = usePermState((s) => s.rules);
  const providers = useProviders();
  const projects = useProjects();
  const models = providers.flatMap((p) => p.models);
  const guardianModel = useGuardianModel();
  const guardianReasoning = useGuardianReasoning();
  const guardianTimeoutMs = useGuardianTimeoutMs();
  const fullAccessDangerConfirm = useFullAccessDangerConfirm();

  const [ruleScope, setRuleScope] = useState<PermissionRuleScope>("global");
  const [ruleProjectId, setRuleProjectId] = useState<ProjectId | "">("");
  const [patternKind, setPatternKind] = useState<"command" | "path">("command");
  const [pathAccess, setPathAccess] = useState<"any" | "read" | "write">("any");
  const [ruleInput, setRuleInput] = useState("");
  const [decision, setDecision] = useState<PermissionRuleDecision>("allow");
  const [ruleError, setRuleError] = useState<string | null>(null);
  const [confirmMode, setConfirmMode] = useState<"auto_review" | "full_access" | null>(null);
  const [confirmChecked, setConfirmChecked] = useState(false);
  const confirmCheckboxId = useId();

  const timeoutSec = typeof guardianTimeoutMs === "number" ? Math.round(guardianTimeoutMs / 1000) : 90;
  const [timeoutDraft, setTimeoutDraft] = useState(String(timeoutSec));
  useEffect(() => {
    setTimeoutDraft(String(timeoutSec));
  }, [timeoutSec]);

  const effectiveProjectId =
    ruleScope === "project" ? (ruleProjectId !== "" ? ruleProjectId : (projects[0]?.id ?? null)) : null;

  const modeItems = MODES.map((m) => ({ value: m, label: t(`permissions.mode.${m}`) }));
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
  const availableReasoningLevels: readonly ReasoningLevel[] =
    selectedGuardianModel !== undefined && selectedGuardianModel.reasoningLevels.length > 0
      ? ["off", ...selectedGuardianModel.reasoningLevels]
      : REASONING_LEVELS;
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

  const commitTimeout = (): void => {
    const parsed = Number(timeoutDraft.trim());
    if (!Number.isFinite(parsed)) {
      setTimeoutDraft(String(timeoutSec));
      return;
    }
    const clamped = Math.max(5, Math.min(300, Math.round(parsed)));
    setTimeoutDraft(String(clamped));
    if (clamped !== timeoutSec) {
      void onSetGuardianTimeoutMs(clamped * 1000).catch(() => {
        setTimeoutDraft(String(timeoutSec));
        toast(t("permissions.settings.saveFailed"));
      });
    }
  };

  const handleDefaultModeChange = (next: PermissionMode): void => {
    if (next === defaultMode) return;
    if ((next === "auto_review" || next === "full_access") && !acknowledged[next]) {
      setConfirmChecked(false);
      setConfirmMode(next);
      return;
    }
    void onSetDefaultMode(next).catch(() => toast(t("permissions.settings.saveFailed")));
  };

  const confirmDefaultMode = (): void => {
    if (confirmMode === null || !confirmChecked) return;
    const chosen = confirmMode;
    setConfirmMode(null);
    setConfirmChecked(false);
    void onSetDefaultMode(chosen)
      .then(() => onAcknowledgeRisk(chosen))
      .catch(() => toast(t("permissions.settings.saveFailed")));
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

  const projectNameById = new Map(projects.map((p) => [p.id, p.name]));

  return (
    <div className="flex flex-col gap-6">
      <SettingGroup title={t("permissions.settings.title")}>
        <SettingRow
          title={t("permissions.settings.defaultMode")}
          description={t(`permissions.mode.${defaultMode}.desc`)}
        >
          <Select
            items={modeItems}
            disabled={!connected}
            value={defaultMode}
            onValueChange={(value) => {
              const mode = MODES.find((m) => m === value);
              if (mode !== undefined) handleDefaultModeChange(mode);
            }}
          >
            <SelectTrigger aria-label={t("permissions.settings.defaultMode")} className="min-w-44">
              <SelectValue />
            </SelectTrigger>
            <SelectContent aria-label={t("permissions.settings.defaultMode")}>
              {modeItems.map((entry) => (
                <SelectItem key={entry.value} value={entry.value}>
                  {entry.label}
                </SelectItem>
              ))}
            </SelectContent>
          </Select>
        </SettingRow>

        <SettingRow
          title={t("permissions.settings.fullAccessConfirm")}
          description={t("permissions.settings.fullAccessConfirmHint")}
        >
          <Switch
            aria-label={t("permissions.settings.fullAccessConfirm")}
            disabled={!connected}
            checked={fullAccessDangerConfirm !== false}
            onCheckedChange={(checked) =>
              void onSetFullAccessDangerConfirm(checked).catch(() => toast(t("permissions.settings.saveFailed")))
            }
          />
        </SettingRow>
      </SettingGroup>

      <SettingGroup title={t("permissions.settings.guardianSection")}>
        <SettingRow
          title={t("permissions.settings.guardianModel")}
          description={t("permissions.settings.guardianModelHint")}
        >
          <Select
            items={guardianModelItems}
            disabled={!connected}
            value={guardianModelValue}
            onValueChange={(value) => {
              if (value === null) return;
              void onSetGuardianModel(value === DEFAULT_MODEL_SENTINEL ? null : (value as ModelId)).catch(() =>
                toast(t("permissions.settings.saveFailed")),
              );
            }}
          >
            <SelectTrigger aria-label={t("permissions.settings.guardianModel")} className="min-w-48 max-w-60">
              <SelectValue />
            </SelectTrigger>
            <SelectContent aria-label={t("permissions.settings.guardianModel")}>
              {guardianModelItems.map((entry) => (
                <SelectItem key={entry.value} value={entry.value}>
                  {entry.label}
                </SelectItem>
              ))}
            </SelectContent>
          </Select>
        </SettingRow>

        <SettingRow
          title={t("permissions.settings.guardianReasoning")}
          description={t("permissions.settings.guardianReasoningHint")}
        >
          <Select
            items={guardianReasoningItems}
            disabled={!connected}
            value={availableReasoningLevels.includes(guardianReasoningValue) ? guardianReasoningValue : "off"}
            onValueChange={(value) => {
              const level = REASONING_LEVELS.find((lvl) => lvl === value);
              if (level !== undefined) {
                void onSetGuardianReasoning(level).catch(() => toast(t("permissions.settings.saveFailed")));
              }
            }}
          >
            <SelectTrigger aria-label={t("permissions.settings.guardianReasoning")} className="min-w-28">
              <SelectValue />
            </SelectTrigger>
            <SelectContent aria-label={t("permissions.settings.guardianReasoning")}>
              {guardianReasoningItems.map((entry) => (
                <SelectItem key={entry.value} value={entry.value}>
                  {entry.label}
                </SelectItem>
              ))}
            </SelectContent>
          </Select>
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
              <Select
                items={decisionItems}
                disabled={!connected}
                value={decision}
                onValueChange={(value) => {
                  if (value === "allow" || value === "deny") setDecision(value);
                }}
              >
                <SelectTrigger aria-label={t("permissions.settings.ruleDecisionLabel")}>
                  <SelectValue />
                </SelectTrigger>
                <SelectContent aria-label={t("permissions.settings.ruleDecisionLabel")}>
                  {decisionItems.map((entry) => (
                    <SelectItem key={entry.value} value={entry.value}>
                      {entry.label}
                    </SelectItem>
                  ))}
                </SelectContent>
              </Select>

              <Select
                items={scopeItems}
                disabled={!connected}
                value={ruleScope}
                onValueChange={(value) => {
                  if (value === "global" || value === "project") setRuleScope(value);
                }}
              >
                <SelectTrigger aria-label={t("permissions.settings.ruleScopeLabel")}>
                  <SelectValue />
                </SelectTrigger>
                <SelectContent aria-label={t("permissions.settings.ruleScopeLabel")}>
                  {scopeItems.map((entry) => (
                    <SelectItem key={entry.value} value={entry.value}>
                      {entry.label}
                    </SelectItem>
                  ))}
                </SelectContent>
              </Select>

              {ruleScope === "project" && projects.length > 0 && effectiveProjectId !== null && (
                <Select
                  items={projectItems}
                  disabled={!connected}
                  value={effectiveProjectId}
                  onValueChange={(value) => {
                    if (value !== null) setRuleProjectId(value as ProjectId);
                  }}
                >
                  <SelectTrigger aria-label={t("permissions.settings.ruleProjectLabel")} className="max-w-44">
                    <SelectValue />
                  </SelectTrigger>
                  <SelectContent aria-label={t("permissions.settings.ruleProjectLabel")}>
                    {projectItems.map((entry) => (
                      <SelectItem key={entry.value} value={entry.value}>
                        {entry.label}
                      </SelectItem>
                    ))}
                  </SelectContent>
                </Select>
              )}

              <Select
                items={patternKindItems}
                disabled={!connected}
                value={patternKind}
                onValueChange={(value) => {
                  if (value === "command" || value === "path") setPatternKind(value);
                }}
              >
                <SelectTrigger aria-label={t("permissions.settings.rulePatternKindLabel")}>
                  <SelectValue />
                </SelectTrigger>
                <SelectContent aria-label={t("permissions.settings.rulePatternKindLabel")}>
                  {patternKindItems.map((entry) => (
                    <SelectItem key={entry.value} value={entry.value}>
                      {entry.label}
                    </SelectItem>
                  ))}
                </SelectContent>
              </Select>

              {patternKind === "path" && (
                <Select
                  items={pathAccessItems}
                  disabled={!connected}
                  value={pathAccess}
                  onValueChange={(value) => {
                    if (value === "any" || value === "read" || value === "write") setPathAccess(value);
                  }}
                >
                  <SelectTrigger aria-label={t("permissions.settings.rulePathAccessLabel")}>
                    <SelectValue />
                  </SelectTrigger>
                  <SelectContent aria-label={t("permissions.settings.rulePathAccessLabel")}>
                    {pathAccessItems.map((entry) => (
                      <SelectItem key={entry.value} value={entry.value}>
                        {entry.label}
                      </SelectItem>
                    ))}
                  </SelectContent>
                </Select>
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

          {rules.length === 0 ? (
            <p className="text-xs text-muted-foreground">{t("permissions.settings.rulesEmpty")}</p>
          ) : (
            <div className="flex flex-col divide-y divide-border rounded-lg border border-border">
              {rules.map((rule) => {
                const projLabel =
                  rule.scope === "project" && rule.projectId !== null
                    ? (projectNameById.get(rule.projectId) ?? rule.projectId)
                    : null;
                return (
                  <div key={rule.id} className="flex items-center gap-2 px-3 py-2 text-xs">
                    <Badge variant={rule.decision === "allow" ? "secondary" : "destructive"}>
                      {t(`permissions.settings.ruleDecision.${rule.decision}`)}
                    </Badge>
                    <Badge variant="outline">
                      {projLabel !== null
                        ? `${t("permissions.settings.ruleScope.project")}: ${projLabel}`
                        : t(`permissions.settings.ruleScope.${rule.scope}`)}
                    </Badge>
                    <span className="font-mono text-muted-foreground">{rule.toolName}</span>
                    <span className="min-w-0 flex-1 truncate font-mono text-foreground">{formatRulePattern(rule)}</span>
                    <Button
                      type="button"
                      variant="ghost"
                      size="icon-xs"
                      disabled={!connected}
                      aria-label={t("permissions.settings.ruleDelete")}
                      onClick={() =>
                        void onRemoveRule(rule.id).catch(() => toast(t("permissions.settings.ruleRemoveFailed")))
                      }
                    >
                      <Trash2 className="size-3.5 text-muted-foreground" />
                    </Button>
                  </div>
                );
              })}
            </div>
          )}
        </div>
      </SettingGroup>

      <AlertDialog
        open={confirmMode !== null}
        onOpenChange={(nextOpen) => {
          if (!nextOpen) {
            setConfirmMode(null);
            setConfirmChecked(false);
          }
        }}
      >
        <AlertDialogContent>
          <AlertDialogHeader>
            <AlertDialogTitle>
              {confirmMode === "full_access"
                ? t("permissions.risk.title.full_access")
                : t("permissions.risk.title.auto_review")}
            </AlertDialogTitle>
            <AlertDialogDescription>
              {confirmMode === "full_access"
                ? t("permissions.risk.body.full_access")
                : t("permissions.risk.body.auto_review")}
            </AlertDialogDescription>
          </AlertDialogHeader>
          <div className="flex items-center gap-2.5 rounded-lg border border-border bg-muted px-3 py-2.5">
            <Checkbox
              id={confirmCheckboxId}
              checked={confirmChecked}
              onCheckedChange={(val) => setConfirmChecked(val === true)}
            />
            <Label
              htmlFor={confirmCheckboxId}
              className="cursor-pointer text-xs font-normal leading-snug text-foreground"
            >
              {t("permissions.risk.checkbox")}
            </Label>
          </div>
          <AlertDialogFooter>
            <AlertDialogCancel>{t("permissions.risk.cancel")}</AlertDialogCancel>
            <AlertDialogAction disabled={!confirmChecked} onClick={confirmDefaultMode}>
              {t("permissions.risk.confirm")}
            </AlertDialogAction>
          </AlertDialogFooter>
        </AlertDialogContent>
      </AlertDialog>
    </div>
  );
}
