// Permissions & Guardian settings page registered into `settings.page` (`key: "permissions"`).

import type { ModelId, PermissionRuleId, ProjectId } from "@sokami/contracts";
import type { ConnectionState } from "@sokami/desktop-connection";
import type { SlotComponentProps } from "@sokami/desktop-slots";
import type { ModelProvider } from "@sokami/host-models/protocol";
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
import { toast } from "@sokami/ui-desktop/components/sonner";
import { Switch } from "@sokami/ui-desktop/components/switch";
import { SettingGroup, SettingRow } from "@sokami/ui-desktop/composed/setting-row";
import { Trash2 } from "lucide-react";
import { useEffect, useState } from "react";
import type { PermissionsStore } from "../store.ts";

export interface PermissionsSettingsInjected {
  sources: {
    connection: Source<ConnectionState>;
    providers: Source<readonly ModelProvider[]>;
    projects: Source<readonly Project[]>;
    guardianModel: Source<unknown>;
    guardianTimeoutMs: Source<unknown>;
    fullAccessDangerConfirm: Source<unknown>;
  };
  onSetDefaultMode(mode: PermissionMode): Promise<void>;
  onAcknowledgeRisk(mode: PermissionMode): void;
  onSetGuardianModel(modelId: ModelId | null): Promise<void>;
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
  }
}

export function PermissionsSettingsPage({
  t,
  useStore: usePermState,
  useConnection,
  useProviders,
  useProjects,
  useGuardianModel,
  useGuardianTimeoutMs,
  useFullAccessDangerConfirm,
  onSetDefaultMode,
  onAcknowledgeRisk,
  onSetGuardianModel,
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
  const guardianTimeoutMs = useGuardianTimeoutMs();
  const fullAccessDangerConfirm = useFullAccessDangerConfirm();

  const [ruleScope, setRuleScope] = useState<PermissionRuleScope>("global");
  const [ruleProjectId, setRuleProjectId] = useState<ProjectId | "">("");
  const [patternKind, setPatternKind] = useState<"command" | "path">("command");
  const [ruleInput, setRuleInput] = useState("");
  const [decision, setDecision] = useState<PermissionRuleDecision>("allow");
  const [ruleError, setRuleError] = useState<string | null>(null);
  const [confirmMode, setConfirmMode] = useState<"auto_review" | "full_access" | null>(null);
  const [confirmChecked, setConfirmChecked] = useState(false);

  const timeoutSec = typeof guardianTimeoutMs === "number" ? Math.round(guardianTimeoutMs / 1000) : 90;
  const [timeoutDraft, setTimeoutDraft] = useState(String(timeoutSec));
  useEffect(() => {
    setTimeoutDraft(String(timeoutSec));
  }, [timeoutSec]);

  const effectiveProjectId =
    ruleScope === "project" ? (ruleProjectId !== "" ? ruleProjectId : (projects[0]?.id ?? null)) : null;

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
      toolName = "write";
      pattern = { kind: "path_prefix", path: raw, access: "write" };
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
          description={t("permissions.settings.defaultModeHint")}
        >
          <select
            aria-label={t("permissions.settings.defaultMode")}
            disabled={!connected}
            value={defaultMode}
            onChange={(e) => handleDefaultModeChange(e.target.value as PermissionMode)}
            className="h-8 rounded-md border border-input bg-background px-2 text-xs text-foreground"
          >
            {MODES.map((m) => (
              <option key={m} value={m}>
                {t(`permissions.mode.${m}`)}
              </option>
            ))}
          </select>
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
        <SettingRow title={t("permissions.settings.guardianModel")}>
          <select
            aria-label={t("permissions.settings.guardianModel")}
            disabled={!connected}
            value={typeof guardianModel === "string" ? guardianModel : ""}
            onChange={(e) =>
              void onSetGuardianModel(e.target.value === "" ? null : (e.target.value as ModelId)).catch(() =>
                toast(t("permissions.settings.saveFailed")),
              )
            }
            className="h-8 max-w-56 rounded-md border border-input bg-background px-2 text-xs text-foreground"
          >
            <option value="">{t("permissions.settings.guardianModelDefault")}</option>
            {models.map((m) => (
              <option key={m.id} value={m.id}>
                {m.name}
              </option>
            ))}
          </select>
        </SettingRow>

        <SettingRow title={t("permissions.settings.guardianTimeout")}>
          <input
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
            className="h-8 w-24 rounded-md border border-input bg-background px-2 text-xs tabular-nums text-foreground"
          />
        </SettingRow>
      </SettingGroup>

      <SettingGroup title={t("permissions.settings.rulesSection")}>
        <div className="flex flex-col gap-3 px-4 py-3">
          <div className="flex flex-wrap items-center gap-2">
            <select
              aria-label={t("permissions.settings.ruleDecisionLabel")}
              disabled={!connected}
              value={decision}
              onChange={(e) => setDecision(e.target.value as PermissionRuleDecision)}
              className="h-8 rounded-md border border-input bg-background px-2 text-xs text-foreground"
            >
              <option value="allow">{t("permissions.settings.ruleDecision.allow")}</option>
              <option value="deny">{t("permissions.settings.ruleDecision.deny")}</option>
            </select>
            <select
              aria-label={t("permissions.settings.ruleScopeLabel")}
              disabled={!connected}
              value={ruleScope}
              onChange={(e) => setRuleScope(e.target.value as PermissionRuleScope)}
              className="h-8 rounded-md border border-input bg-background px-2 text-xs text-foreground"
            >
              <option value="global">{t("permissions.settings.ruleScope.global")}</option>
              {projects.length > 0 && <option value="project">{t("permissions.settings.ruleScope.project")}</option>}
            </select>
            {ruleScope === "project" && projects.length > 0 && (
              <select
                aria-label={t("permissions.settings.ruleProjectLabel")}
                disabled={!connected}
                value={effectiveProjectId ?? ""}
                onChange={(e) => setRuleProjectId(e.target.value as ProjectId)}
                className="h-8 max-w-40 rounded-md border border-input bg-background px-2 text-xs text-foreground"
              >
                {projects.map((p) => (
                  <option key={p.id} value={p.id}>
                    {p.name}
                  </option>
                ))}
              </select>
            )}
            <select
              aria-label={t("permissions.settings.rulePatternKindLabel")}
              disabled={!connected}
              value={patternKind}
              onChange={(e) => setPatternKind(e.target.value as "command" | "path")}
              className="h-8 rounded-md border border-input bg-background px-2 text-xs text-foreground"
            >
              <option value="command">{t("permissions.settings.rulePatternKind.command")}</option>
              <option value="path">{t("permissions.settings.rulePatternKind.path")}</option>
            </select>
            <input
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
              className="h-8 min-w-44 flex-1 rounded-md border border-input bg-background px-2.5 text-xs text-foreground placeholder:text-muted-foreground"
            />
            <Button
              type="button"
              size="xs"
              disabled={
                !connected || ruleInput.trim() === "" || (ruleScope === "project" && effectiveProjectId === null)
              }
              onClick={handleAdd}
            >
              {t("permissions.settings.addRuleButton")}
            </Button>
          </div>
          {ruleError !== null && (
            <p role="alert" className="text-xs text-destructive">
              {ruleError}
            </p>
          )}

          {rules.length === 0 ? (
            <p className="text-xs text-muted-foreground">{t("permissions.settings.rulesEmpty")}</p>
          ) : (
            <div className="flex flex-col divide-y divide-border rounded-md border border-border">
              {rules.map((rule) => {
                const projLabel =
                  rule.scope === "project" && rule.projectId !== null
                    ? (projectNameById.get(rule.projectId) ?? rule.projectId)
                    : null;
                return (
                  <div key={rule.id} className="flex items-center gap-2 px-2.5 py-2 text-xs">
                    <Badge
                      variant={rule.decision === "allow" ? "secondary" : "destructive"}
                      className="h-5 px-1.5 text-[11px]"
                    >
                      {t(`permissions.settings.ruleDecision.${rule.decision}`)}
                    </Badge>
                    <Badge variant="outline" className="h-5 px-1.5 text-[11px]">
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
          <label className="flex cursor-pointer items-center gap-2 rounded-md border border-border bg-muted/40 px-2.5 py-2 text-xs text-foreground">
            <input
              type="checkbox"
              checked={confirmChecked}
              onChange={(e) => setConfirmChecked(e.target.checked)}
              className="size-3.5 accent-primary"
            />
            <span>{t("permissions.risk.checkbox")}</span>
          </label>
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
