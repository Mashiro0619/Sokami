// Settings page for `@sokami/desktop-hooks`: Global/Project tabs, visual & JSON editing, Trust-by-Digest banner, test run & audit log.

import type { ProjectId } from "@sokami/contracts";
import type { Translate } from "@sokami/desktop-i18n";
import type { SourceHook } from "@sokami/desktop-slots";
import type { HookEventName, HookRule, HookRunRecord, HookSource, HookSourceGroup } from "@sokami/host-hooks/protocol";
import { Badge } from "@sokami/ui-desktop/components/badge";
import { Button } from "@sokami/ui-desktop/components/button";
import {
  CodeBlock,
  CodeBlockActions,
  CodeBlockContent,
  CodeBlockCopyButton,
} from "@sokami/ui-desktop/components/code-block";
import { Empty, EmptyDescription, EmptyHeader } from "@sokami/ui-desktop/components/empty";
import { Input } from "@sokami/ui-desktop/components/input";
import { Label } from "@sokami/ui-desktop/components/label";
import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from "@sokami/ui-desktop/components/select";
import { toast } from "@sokami/ui-desktop/components/sonner";
import { Switch } from "@sokami/ui-desktop/components/switch";
import { Tabs, TabsList, TabsTrigger } from "@sokami/ui-desktop/components/tabs";
import { Textarea } from "@sokami/ui-desktop/components/textarea";
import { Tooltip, TooltipContent, TooltipTrigger } from "@sokami/ui-desktop/components/tooltip";
import { ConfirmDialog } from "@sokami/ui-desktop/composed/confirm-dialog";
import { IconActionButton } from "@sokami/ui-desktop/composed/icon-action-button";
import { RowError } from "@sokami/ui-desktop/composed/row-error";
import { SettingGroup, SettingRow } from "@sokami/ui-desktop/composed/setting-row";
import { TrustBanner } from "@sokami/ui-desktop/composed/trust-banner";
import { useLasting } from "@sokami/ui-desktop/hooks/use-lasting";
import { cn } from "@sokami/ui-desktop/lib/utils";
import { Code2, FolderOpen, Pencil, Play, Plus, RefreshCw, Trash2, X } from "lucide-react";
import { useEffect, useRef, useState } from "react";

const ALL_EVENTS: readonly HookEventName[] = [
  "SessionStart",
  "UserPromptSubmit",
  "PreToolUse",
  "PostToolUse",
  "PostToolUseFailure",
  "PermissionRequest",
  "Stop",
  "PreCompact",
];

const EVENT_ITEMS = ALL_EVENTS.map((ev) => ({ value: ev, label: ev }));

export interface HooksViewState {
  readonly loading: boolean;
  readonly enabled: boolean;
  readonly compatClaudeSettings: boolean;
  readonly projectId: ProjectId | null;
  readonly groups: readonly HookSourceGroup[];
  readonly recentRuns: readonly HookRunRecord[];
}

export interface HooksSettingsProps {
  readonly t: Translate;
  readonly useState: SourceHook<HooksViewState>;
  readonly useConnected: SourceHook<boolean>;
  onDirtyChange?(dirty: boolean): void;
  onReload(): Promise<void>;
  onSetEnabled(enabled: boolean): Promise<void>;
  onSetCompatClaude(enabled: boolean): Promise<void>;
  onSaveGlobal(rules: HookRule[]): Promise<void>;
  onTrustGlobal(digest: string): Promise<void>;
  onTrustProject(projectId: ProjectId, source: "project_sokami" | "project_claude", digest: string): Promise<void>;
  onRevokeTrust(projectId: ProjectId, source: "project_sokami" | "project_claude"): Promise<void>;
  onTestRun(rule: HookRule, source: HookSource): Promise<HookRunRecord>;
  onOpenFile(path: string): void;
}

export function HooksSettingsPage({
  t,
  useState: useHooksState,
  useConnected,
  onDirtyChange,
  onReload,
  onSetEnabled,
  onSetCompatClaude,
  onSaveGlobal,
  onTrustGlobal,
  onTrustProject,
  onRevokeTrust,
  onTestRun,
  onOpenFile,
}: HooksSettingsProps) {
  const state = useHooksState();
  const connected = useConnected();

  const [tab, setTab] = useState<"global" | "project" | "runs">("global");
  const [adding, setAdding] = useState(false);
  const [editingRule, setEditingRule] = useState<HookRule | null>(null);
  const [editingRuleId, setEditingRuleId] = useState<string | null>(null);
  const [editingFallbackIdx, setEditingFallbackIdx] = useState<number | null>(null);
  const [jsonMode, setJsonMode] = useState(false);
  const [jsonDraft, setJsonDraft] = useState("[]");
  const [testingKey, setTestingKey] = useState<string | null>(null);
  const [lastTestRun, setLastTestRun] = useState<HookRunRecord | null>(null);
  const [deleteTarget, setDeleteTarget] = useState<{ readonly idx: number; readonly command: string } | null>(null);
  const [pendingDiscard, setPendingDiscard] = useState<(() => void) | null>(null);

  // New rule form
  const [event, setEvent] = useState<HookEventName>("PreToolUse");
  const [matcher, setMatcher] = useState("");
  const [command, setCommand] = useState("");
  const [timeoutSec, setTimeoutSec] = useState("15");
  const [isAsync, setIsAsync] = useState(false);
  const [failClosed, setFailClosed] = useState(false);
  const [note, setNote] = useState("");

  useEffect(() => {
    if (connected) void onReload();
  }, [connected, onReload]);

  const globalGroup = state.groups.find((g) => g.source === "global");
  const globalRules = globalGroup?.rules ?? [];
  const projectGroups = state.groups.filter(
    (g): g is HookSourceGroup & { source: "project_sokami" | "project_claude" } =>
      g.source === "project_sokami" || g.source === "project_claude",
  );

  const [actionError, setActionError] = useState<string | null>(null);
  const loadingSlow = useLasting(state.loading);

  const runAction = async (fn: () => Promise<void>): Promise<void> => {
    setActionError(null);
    try {
      await fn();
    } catch (error) {
      setActionError(
        t("hooks.settings.actionFailed", { message: error instanceof Error ? error.message : String(error) }),
      );
    }
  };

  const resetRuleForm = (): void => {
    setEditingRule(null);
    setEditingRuleId(null);
    setEditingFallbackIdx(null);
    setEvent("PreToolUse");
    setMatcher("");
    setCommand("");
    setTimeoutSec("15");
    setIsAsync(false);
    setFailClosed(false);
    setNote("");
  };

  const openEditRule = (idx: number, rule: HookRule): void => {
    setEditingRule(rule);
    setEditingRuleId(rule.id ?? null);
    setEditingFallbackIdx(idx);
    setEvent(rule.event);
    setMatcher(rule.matcher ?? "");
    setCommand(rule.command);
    setTimeoutSec(String(rule.timeoutSec ?? 15));
    setIsAsync(rule.async === true);
    setFailClosed(rule.failClosed === true);
    setNote(rule.note ?? "");
    setJsonMode(false);
    setAdding(true);
  };

  const handleAddRule = async (): Promise<void> => {
    if (command.trim() === "") return;
    const timeoutNum = Number.parseInt(timeoutSec, 10);
    const resolvedIdx = (() => {
      if (editingRuleId !== null) {
        const byId = globalRules.findIndex((r) => r.id === editingRuleId);
        if (byId !== -1) return byId;
      }
      if (editingRule !== null) {
        const byRef = globalRules.indexOf(editingRule);
        if (byRef !== -1) return byRef;
        const byFields = globalRules.findIndex(
          (r) =>
            r.event === editingRule.event &&
            r.command === editingRule.command &&
            (r.matcher ?? "") === (editingRule.matcher ?? "") &&
            (r.note ?? "") === (editingRule.note ?? ""),
        );
        if (byFields !== -1) return byFields;
      }
      if (editingFallbackIdx !== null && editingFallbackIdx >= 0 && editingFallbackIdx < globalRules.length) {
        return editingFallbackIdx;
      }
      return -1;
    })();
    const existing = resolvedIdx !== -1 ? globalRules[resolvedIdx] : undefined;
    const nextRule: HookRule = {
      ...(existing?.id !== undefined ? { id: existing.id } : editingRuleId !== null ? { id: editingRuleId } : {}),
      event,
      ...(matcher.trim() !== "" ? { matcher: matcher.trim() } : {}),
      command: command.trim(),
      ...(Number.isFinite(timeoutNum) && timeoutNum > 0 ? { timeoutSec: Math.min(120, timeoutNum) } : {}),
      ...(isAsync ? { async: true } : {}),
      ...(failClosed ? { failClosed: true } : {}),
      enabled: existing?.enabled ?? editingRule?.enabled ?? true,
      ...(note.trim() !== "" ? { note: note.trim() } : {}),
    };
    const nextList =
      resolvedIdx !== -1 ? globalRules.map((r, i) => (i === resolvedIdx ? nextRule : r)) : [...globalRules, nextRule];
    await runAction(async () => {
      await onSaveGlobal(nextList);
      toast(t("hooks.settings.saveSuccess"));
      setAdding(false);
      resetRuleForm();
    });
  };

  const handleToggleRule = async (idx: number, enabled: boolean): Promise<void> => {
    const next = globalRules.map((r, i) => (i === idx ? { ...r, enabled } : r));
    await runAction(() => onSaveGlobal(next));
  };

  const handleDeleteRule = async (idx: number): Promise<void> => {
    const next = globalRules.filter((_, i) => i !== idx);
    await runAction(() => onSaveGlobal(next));
  };

  const handleToggleJsonMode = (): void => {
    guardDiscard(() => {
      setActionError(null);
      if (!jsonMode) {
        setAdding(false);
        resetRuleForm();
        setJsonDraft(JSON.stringify(globalRules, null, 2));
        setJsonMode(true);
      } else {
        setJsonMode(false);
      }
    });
  };

  const handleSaveJson = async (): Promise<void> => {
    let parsed: unknown;
    try {
      parsed = JSON.parse(jsonDraft);
    } catch {
      setActionError(t("hooks.settings.jsonInvalid"));
      return;
    }
    if (!Array.isArray(parsed)) {
      setActionError(t("hooks.settings.jsonInvalid"));
      return;
    }
    await runAction(async () => {
      await onSaveGlobal(parsed as HookRule[]);
      toast(t("hooks.settings.saveSuccess"));
      setJsonMode(false);
    });
  };

  const isRuleFormDirty =
    adding &&
    !jsonMode &&
    (editingRule === null
      ? event !== "PreToolUse" ||
        matcher !== "" ||
        command !== "" ||
        timeoutSec !== "15" ||
        isAsync ||
        failClosed ||
        note !== ""
      : event !== editingRule.event ||
        matcher !== (editingRule.matcher ?? "") ||
        command !== editingRule.command ||
        timeoutSec !== String(editingRule.timeoutSec ?? 15) ||
        isAsync !== (editingRule.async === true) ||
        failClosed !== (editingRule.failClosed === true) ||
        note !== (editingRule.note ?? ""));
  const isJsonDirty = jsonMode && jsonDraft !== JSON.stringify(globalRules, null, 2);
  const pageDirty = isRuleFormDirty || isJsonDirty;
  const formRef = useRef<HTMLFormElement>(null);
  const jsonFormRef = useRef<HTMLFormElement>(null);

  useEffect(() => {
    onDirtyChange?.(pageDirty);
  }, [pageDirty, onDirtyChange]);
  useEffect(
    () => () => {
      onDirtyChange?.(false);
    },
    [onDirtyChange],
  );
  // biome-ignore lint/correctness/useExhaustiveDependencies: re-focus the first visible field when switching which rule is edited.
  useEffect(() => {
    if (!adding || jsonMode) return;
    const frame = requestAnimationFrame(() => {
      formRef.current?.scrollIntoView({ block: "nearest", behavior: "smooth" });
      formRef.current
        ?.querySelector<HTMLElement>(
          'input:not(:disabled):not([type="hidden"]):not([aria-hidden="true"]):not([tabindex="-1"]), textarea:not(:disabled)',
        )
        ?.focus();
    });
    return () => cancelAnimationFrame(frame);
  }, [adding, jsonMode, editingRule]);
  useEffect(() => {
    if (!jsonMode) return;
    const frame = requestAnimationFrame(() => {
      jsonFormRef.current?.querySelector<HTMLElement>("textarea:not(:disabled)")?.focus();
    });
    return () => cancelAnimationFrame(frame);
  }, [jsonMode]);

  const guardDiscard = (action: () => void): void => {
    if (pageDirty) {
      setPendingDiscard(() => action);
      return;
    }
    action();
  };

  const ruleKeyOf = (rule: HookRule, idx: number, source: HookSource): string =>
    rule.id !== undefined ? `${source}:id:${rule.id}` : `${source}:${idx}:${rule.event}:${rule.command}`;

  const handleTest = async (rule: HookRule, idx: number, source: HookSource): Promise<void> => {
    const key = ruleKeyOf(rule, idx, source);
    setTestingKey(key);
    try {
      const rec = await onTestRun(rule, source);
      setLastTestRun(rec);
      toast(t("hooks.settings.testDone", { outcome: rec.outcome, ms: rec.durationMs }));
    } catch (error) {
      if (!connected) return;
      toast.error(
        t("hooks.settings.actionFailed", { message: error instanceof Error ? error.message : String(error) }),
      );
    } finally {
      setTestingKey(null);
    }
  };

  const nonEmptyProjectGroups = projectGroups.filter((g) => g.rules.length > 0);

  const renderRuleRow = (rule: HookRule, idx: number, source: HookSource, editable: boolean, testDisabled: boolean) => {
    const testBtn = (
      <IconActionButton
        tooltip={t("hooks.settings.testRun")}
        size="icon-xs"
        disabled={testDisabled}
        onClick={() => void handleTest(rule, idx, source)}
      >
        <Play className="size-3.5 text-muted-foreground" />
      </IconActionButton>
    );
    return (
      <div
        key={rule.id ?? `${source}:${idx}:${rule.event}:${rule.matcher ?? ""}:${rule.command}`}
        className={`flex items-center px-4 ${editable ? "gap-4 py-3" : "gap-3 py-2.5"}`}
      >
        <div className="min-w-0 flex-1">
          <div className={`flex items-center gap-1.5 ${editable ? "flex-wrap" : ""}`}>
            <Badge variant="outline" className="font-mono">
              {rule.event}
            </Badge>
            {rule.matcher !== undefined ? (
              <Badge variant="secondary" className="font-mono">
                /{rule.matcher}/
              </Badge>
            ) : null}
            {rule.async === true ? <Badge variant="outline">{t("hooks.settings.asyncBadge")}</Badge> : null}
            {rule.failClosed === true ? (
              <Badge variant="destructive">{t("hooks.settings.failClosedBadge")}</Badge>
            ) : null}
          </div>
          <Tooltip>
            <TooltipTrigger
              render={<p className={`mt-1 truncate font-mono text-xs ${editable ? "text-foreground" : ""}`} />}
            >
              {rule.command}
            </TooltipTrigger>
            <TooltipContent className="max-w-md font-mono break-all">{rule.command}</TooltipContent>
          </Tooltip>
          {rule.note !== undefined ? <p className="mt-0.5 text-xs text-muted-foreground">{rule.note}</p> : null}
        </div>
        {editable ? (
          <div className="flex shrink-0 items-center gap-1.5">
            {testBtn}
            <IconActionButton
              tooltip={t("hooks.settings.editAction")}
              size="icon-xs"
              disabled={!connected}
              onClick={() => guardDiscard(() => openEditRule(idx, rule))}
            >
              <Pencil className="size-3.5 text-muted-foreground" />
            </IconActionButton>
            <IconActionButton
              tooltip={t("hooks.settings.deleteRule")}
              size="icon-xs"
              className="text-muted-foreground hover:text-destructive"
              disabled={!connected}
              onClick={() => setDeleteTarget({ idx, command: rule.command })}
            >
              <Trash2 className="size-3.5" />
            </IconActionButton>
            <Switch
              aria-label={rule.command}
              checked={rule.enabled !== false}
              disabled={!connected}
              onCheckedChange={(checked) => void handleToggleRule(idx, checked)}
            />
          </div>
        ) : (
          testBtn
        )}
      </div>
    );
  };

  return (
    <section aria-label={t("hooks.settings.title")} className="flex flex-col gap-5">
      <p className="text-sm text-muted-foreground">{t("hooks.settings.subtitle")}</p>

      {/* Top toggles using official SettingGroup / SettingRow */}
      <SettingGroup>
        <SettingRow title={t("hooks.settings.enabledTitle")} description={t("hooks.settings.enabledDesc")}>
          <Switch
            aria-label={t("hooks.settings.enabledTitle")}
            checked={state.enabled}
            disabled={!connected}
            onCheckedChange={(checked) => void runAction(() => onSetEnabled(checked))}
          />
        </SettingRow>
        <SettingRow title={t("hooks.settings.compatClaudeTitle")} description={t("hooks.settings.compatClaudeDesc")}>
          <Switch
            aria-label={t("hooks.settings.compatClaudeTitle")}
            checked={state.compatClaudeSettings}
            disabled={!connected}
            onCheckedChange={(checked) => void runAction(() => onSetCompatClaude(checked))}
          />
        </SettingRow>
      </SettingGroup>

      {/* Tab strip & actions */}
      <div className="flex flex-wrap items-center justify-between gap-2">
        <Tabs
          value={tab}
          onValueChange={(next) => {
            if (next === "global" || next === "project" || next === "runs") {
              if (next === tab) return;
              guardDiscard(() => {
                setAdding(false);
                resetRuleForm();
                setJsonMode(false);
                setTab(next);
              });
            }
          }}
        >
          <TabsList aria-label={t("hooks.settings.title")}>
            <TabsTrigger value="global">{t("hooks.settings.tabGlobal")}</TabsTrigger>
            <TabsTrigger value="project">{t("hooks.settings.tabProject")}</TabsTrigger>
            <TabsTrigger value="runs">{t("hooks.settings.tabRuns", { count: state.recentRuns.length })}</TabsTrigger>
          </TabsList>
        </Tabs>

        <div className="flex items-center gap-2">
          {tab === "global" ? (
            <>
              <Button
                type="button"
                size="sm"
                disabled={!connected}
                onClick={() => {
                  if (adding && editingRule === null && !jsonMode) {
                    guardDiscard(() => {
                      setAdding(false);
                      resetRuleForm();
                    });
                  } else {
                    guardDiscard(() => {
                      setActionError(null);
                      resetRuleForm();
                      setJsonMode(false);
                      setAdding(true);
                    });
                  }
                }}
              >
                <Plus className="size-3.5" />
                {t("hooks.settings.addRule")}
              </Button>
              <Button type="button" variant="outline" size="sm" disabled={!connected} onClick={handleToggleJsonMode}>
                <Code2 className="size-3.5" />
                {jsonMode ? t("hooks.settings.visualMode") : t("hooks.settings.jsonMode")}
              </Button>
            </>
          ) : null}
          <Button
            type="button"
            variant="outline"
            size="sm"
            disabled={!connected || state.loading}
            onClick={() => void onReload()}
          >
            <RefreshCw className={cn("size-3.5", loadingSlow && "animate-spin")} />
            {t("hooks.settings.refresh")}
          </Button>
        </div>
      </div>

      {actionError !== null ? <RowError>{actionError}</RowError> : null}

      {/* Live Test Run Output Card */}
      {lastTestRun !== null ? (
        <div className="rounded-xl border border-border bg-muted/30 p-3.5 text-xs">
          <div className="flex flex-wrap items-center gap-2">
            <Badge variant={lastTestRun.outcome === "blocked" ? "destructive" : "secondary"}>
              {lastTestRun.outcome}
            </Badge>
            <span className="font-mono">{lastTestRun.event}</span>
            <span className="tabular-nums text-muted-foreground">
              exit={String(lastTestRun.exitCode)} · {lastTestRun.durationMs}ms
            </span>
            <IconActionButton
              tooltip={t("hooks.settings.dismissTestRun")}
              size="icon-xs"
              className="ml-auto text-muted-foreground hover:text-foreground"
              onClick={() => setLastTestRun(null)}
            >
              <X className="size-3.5" />
            </IconActionButton>
          </div>
          {lastTestRun.stdoutPreview !== undefined ? (
            <CodeBlock size="sm" className="mt-2">
              <CodeBlockActions>
                <CodeBlockCopyButton
                  value={lastTestRun.stdoutPreview}
                  copyLabel={t("hooks.settings.copyOutput")}
                  copiedLabel={t("hooks.settings.copied")}
                />
              </CodeBlockActions>
              <CodeBlockContent wrap className="max-h-32">
                {lastTestRun.stdoutPreview}
              </CodeBlockContent>
            </CodeBlock>
          ) : null}
          {lastTestRun.stderrPreview !== undefined ? (
            <CodeBlock size="sm" variant="destructive" className="mt-1.5">
              <CodeBlockActions>
                <CodeBlockCopyButton
                  value={lastTestRun.stderrPreview}
                  copyLabel={t("hooks.settings.copyOutput")}
                  copiedLabel={t("hooks.settings.copied")}
                />
              </CodeBlockActions>
              <CodeBlockContent wrap className="max-h-24">
                {lastTestRun.stderrPreview}
              </CodeBlockContent>
            </CodeBlock>
          ) : null}
        </div>
      ) : null}

      {/* Global Tab */}
      {tab === "global" ? (
        <div className="flex flex-col gap-4">
          {globalGroup !== undefined && globalRules.length > 0 && !globalGroup.trusted ? (
            <TrustBanner
              message={t("hooks.settings.globalTrustBanner", { digest: globalGroup.digest.slice(0, 12) })}
              actionLabel={t("hooks.settings.trustApprove")}
              actionDisabled={!connected}
              onAction={() => void runAction(() => onTrustGlobal(globalGroup.digest))}
            />
          ) : null}
          {adding && !jsonMode ? (
            <SettingGroup title={editingRule !== null ? t("hooks.settings.editRule") : t("hooks.settings.addRule")}>
              <form
                ref={formRef}
                onSubmit={(e) => e.preventDefault()}
                className="flex flex-col gap-3.5 p-4"
                onKeyDown={(e) => {
                  if (e.defaultPrevented || e.nativeEvent.isComposing || e.keyCode === 229) return;
                  if (e.key !== "Escape") return;
                  if (!(e.target instanceof Node) || !e.currentTarget.contains(e.target)) return;
                  e.preventDefault();
                  e.stopPropagation();
                  guardDiscard(() => {
                    setAdding(false);
                    resetRuleForm();
                  });
                }}
              >
                <div className="grid grid-cols-1 gap-3 sm:grid-cols-2">
                  <div className="flex flex-col gap-1.5">
                    <Label htmlFor="hook-form-event" className="text-xs text-muted-foreground">
                      {t("hooks.settings.fieldEvent")}
                    </Label>
                    <Select
                      items={EVENT_ITEMS}
                      value={event}
                      onValueChange={(value) => {
                        const found = ALL_EVENTS.find((ev) => ev === value);
                        if (found !== undefined) setEvent(found);
                      }}
                    >
                      <SelectTrigger id="hook-form-event" className="w-full font-mono text-xs">
                        <SelectValue />
                      </SelectTrigger>
                      <SelectContent align="start" aria-label={t("hooks.settings.fieldEvent")}>
                        {EVENT_ITEMS.map((entry) => (
                          <SelectItem key={entry.value} value={entry.value} className="font-mono text-xs">
                            {entry.label}
                          </SelectItem>
                        ))}
                      </SelectContent>
                    </Select>
                  </div>
                  <div className="flex flex-col gap-1.5">
                    <Label htmlFor="hook-form-matcher" className="text-xs text-muted-foreground">
                      {t("hooks.settings.fieldMatcher")}
                    </Label>
                    <Input
                      id="hook-form-matcher"
                      value={matcher}
                      onChange={(e) => setMatcher(e.target.value)}
                      placeholder="shell|write|edit"
                      className="font-mono text-xs"
                    />
                  </div>
                </div>
                <div className="flex flex-col gap-1.5">
                  <Label htmlFor="hook-form-cmd" className="text-xs text-muted-foreground">
                    {t("hooks.settings.fieldCommand")}
                  </Label>
                  <Input
                    id="hook-form-cmd"
                    value={command}
                    onChange={(e) => setCommand(e.target.value)}
                    placeholder={t("hooks.settings.fieldCommandPlaceholder")}
                    className="font-mono text-xs"
                  />
                </div>
                <div className="grid grid-cols-1 gap-3 sm:grid-cols-2">
                  <div className="flex flex-col gap-1.5">
                    <Label htmlFor="hook-form-timeout" className="text-xs text-muted-foreground">
                      {t("hooks.settings.fieldTimeout")}
                    </Label>
                    <Input
                      id="hook-form-timeout"
                      type="number"
                      min={1}
                      max={120}
                      value={timeoutSec}
                      onChange={(e) => setTimeoutSec(e.target.value)}
                      className="font-mono text-xs tabular-nums"
                    />
                  </div>
                  <div className="flex flex-col gap-1.5">
                    <Label htmlFor="hook-form-note" className="text-xs text-muted-foreground">
                      {t("hooks.settings.fieldNote")}
                    </Label>
                    <Input
                      id="hook-form-note"
                      value={note}
                      onChange={(e) => setNote(e.target.value)}
                      className="text-sm"
                    />
                  </div>
                </div>
                <div className="flex flex-wrap items-center gap-6 pt-0.5">
                  <div className="flex items-center gap-2">
                    <Switch id="hook-form-async" checked={isAsync} onCheckedChange={setIsAsync} />
                    <Label htmlFor="hook-form-async" className="text-xs font-normal">
                      {t("hooks.settings.fieldAsync")}
                    </Label>
                  </div>
                  <div className="flex items-center gap-2">
                    <Switch id="hook-form-fail-closed" checked={failClosed} onCheckedChange={setFailClosed} />
                    <Label htmlFor="hook-form-fail-closed" className="text-xs font-normal">
                      {t("hooks.settings.fieldFailClosed")}
                    </Label>
                  </div>
                </div>
                <div className="flex justify-end gap-2 pt-1">
                  <Button
                    type="button"
                    variant="outline"
                    size="sm"
                    onClick={() =>
                      guardDiscard(() => {
                        setAdding(false);
                        resetRuleForm();
                      })
                    }
                  >
                    {t("hooks.settings.cancel")}
                  </Button>
                  <Button
                    type="button"
                    size="sm"
                    disabled={!connected || command.trim() === ""}
                    onClick={() => void handleAddRule()}
                  >
                    {editingRule !== null ? t("hooks.settings.updateRule") : t("hooks.settings.saveRule")}
                  </Button>
                </div>
              </form>
            </SettingGroup>
          ) : null}

          {jsonMode ? (
            <form
              ref={jsonFormRef}
              onSubmit={(e) => e.preventDefault()}
              className="flex flex-col gap-2.5"
              onKeyDown={(e) => {
                if (e.defaultPrevented || e.nativeEvent.isComposing || e.keyCode === 229) return;
                if (e.key !== "Escape") return;
                if (!(e.target instanceof Node) || !e.currentTarget.contains(e.target)) return;
                e.preventDefault();
                e.stopPropagation();
                guardDiscard(() => setJsonMode(false));
              }}
            >
              <Textarea
                rows={12}
                value={jsonDraft}
                onChange={(e) => {
                  setJsonDraft(e.target.value);
                  if (actionError !== null) setActionError(null);
                }}
                className="min-h-56 font-mono text-xs"
              />
              <div className="flex justify-end gap-2">
                <Button
                  type="button"
                  variant="outline"
                  size="sm"
                  onClick={() => guardDiscard(() => setJsonMode(false))}
                >
                  {t("hooks.settings.cancel")}
                </Button>
                <Button
                  type="button"
                  size="sm"
                  disabled={!connected || !isJsonDirty}
                  onClick={() => void handleSaveJson()}
                >
                  {t("hooks.settings.saveJson")}
                </Button>
              </div>
            </form>
          ) : globalRules.length === 0 ? (
            adding ? null : (
              <Empty className="border border-dashed">
                <EmptyHeader>
                  <EmptyDescription>{t("hooks.settings.emptyGlobal")}</EmptyDescription>
                </EmptyHeader>
              </Empty>
            )
          ) : (
            <SettingGroup>
              <div className="divide-y divide-border">
                {globalRules.map((rule, idx) =>
                  renderRuleRow(
                    rule,
                    idx,
                    "global",
                    true,
                    !connected || globalGroup?.trusted === false || testingKey === ruleKeyOf(rule, idx, "global"),
                  ),
                )}
              </div>
            </SettingGroup>
          )}
        </div>
      ) : null}

      {/* Project Tab */}
      {tab === "project" ? (
        nonEmptyProjectGroups.length === 0 ? (
          <Empty className="border border-dashed">
            <EmptyHeader>
              <EmptyDescription>{t("hooks.settings.emptyProject")}</EmptyDescription>
            </EmptyHeader>
          </Empty>
        ) : (
          <div className="flex flex-col gap-4">
            {nonEmptyProjectGroups.map((group) => (
              <SettingGroup key={group.source}>
                <div className="flex flex-wrap items-center justify-between gap-2 px-4 py-3">
                  <div className="flex flex-wrap items-center gap-2">
                    <span className="text-sm font-medium">
                      {group.source === "project_claude"
                        ? t("hooks.settings.sourceProjectClaude")
                        : t("hooks.settings.sourceProjectSokami")}
                    </span>
                    <Badge variant={group.trusted ? "secondary" : "destructive"}>
                      {group.trusted ? t("hooks.settings.trustedBadge") : t("hooks.settings.untrustedBadge")}
                    </Badge>
                  </div>
                  <div className="flex items-center gap-1.5">
                    <IconActionButton
                      tooltip={t("hooks.settings.openFile")}
                      size="icon-xs"
                      onClick={() => onOpenFile(group.filePath)}
                    >
                      <FolderOpen className="size-3.5 text-muted-foreground" />
                    </IconActionButton>
                    {group.trusted && state.projectId !== null ? (
                      <Button
                        type="button"
                        variant="outline"
                        size="xs"
                        disabled={!connected}
                        onClick={() => {
                          const pid = state.projectId;
                          if (pid !== null) void runAction(() => onRevokeTrust(pid, group.source));
                        }}
                      >
                        {t("hooks.settings.trustRevoke")}
                      </Button>
                    ) : null}
                  </div>
                </div>

                {!group.trusted && state.projectId !== null ? (
                  <div className="border-t border-border p-3">
                    <TrustBanner
                      message={t("hooks.settings.trustBanner", { digest: group.digest.slice(0, 12) })}
                      actionLabel={t("hooks.settings.trustApprove")}
                      actionDisabled={!connected}
                      onAction={() => {
                        const pid = state.projectId;
                        if (pid !== null) void runAction(() => onTrustProject(pid, group.source, group.digest));
                      }}
                    />
                  </div>
                ) : null}

                <div className="divide-y divide-border border-t border-border">
                  {group.rules.map((rule, idx) =>
                    renderRuleRow(
                      rule,
                      idx,
                      group.source,
                      false,
                      !connected || !group.trusted || testingKey === ruleKeyOf(rule, idx, group.source),
                    ),
                  )}
                </div>
              </SettingGroup>
            ))}
          </div>
        )
      ) : null}

      {/* Audit Runs Tab */}
      {tab === "runs" ? (
        state.recentRuns.length === 0 ? (
          <Empty className="border border-dashed">
            <EmptyHeader>
              <EmptyDescription>{t("hooks.settings.emptyRuns")}</EmptyDescription>
            </EmptyHeader>
          </Empty>
        ) : (
          <SettingGroup>
            <div className="divide-y divide-border">
              {state.recentRuns.map((run) => (
                <div key={run.id} className="flex flex-col gap-1 px-4 py-2.5 text-xs">
                  <div className="flex flex-wrap items-center gap-2">
                    <Badge variant={run.outcome === "blocked" || run.outcome === "error" ? "destructive" : "secondary"}>
                      {run.outcome}
                    </Badge>
                    <span className="font-mono font-medium">{run.event}</span>
                    {run.toolName !== undefined ? (
                      <Badge variant="outline" className="font-mono">
                        {run.toolName}
                      </Badge>
                    ) : null}
                    <span className="ml-auto font-mono tabular-nums text-muted-foreground">
                      exit={String(run.exitCode)} · {run.durationMs}ms
                    </span>
                  </div>
                  <div className="truncate font-mono text-xs text-muted-foreground">{run.command}</div>
                  {run.reason !== undefined ? <div className="text-destructive">{run.reason}</div> : null}
                  {run.stdoutPreview !== undefined && run.stdoutPreview !== "" ? (
                    <div className="mt-1 flex flex-col gap-1">
                      <span className="font-mono text-xs text-muted-foreground">{t("hooks.settings.stdoutLabel")}</span>
                      <CodeBlock size="sm">
                        <CodeBlockActions>
                          <CodeBlockCopyButton
                            value={run.stdoutPreview}
                            copyLabel={t("hooks.settings.copyOutput")}
                            copiedLabel={t("hooks.settings.copied")}
                          />
                        </CodeBlockActions>
                        <CodeBlockContent wrap className="max-h-28 break-all">
                          {run.stdoutPreview}
                        </CodeBlockContent>
                      </CodeBlock>
                    </div>
                  ) : null}
                  {run.stderrPreview !== undefined && run.stderrPreview !== "" ? (
                    <div className="mt-1 flex flex-col gap-1">
                      <span className="font-mono text-xs text-destructive">{t("hooks.settings.stderrLabel")}</span>
                      <CodeBlock size="sm" variant="destructive">
                        <CodeBlockActions>
                          <CodeBlockCopyButton
                            value={run.stderrPreview}
                            copyLabel={t("hooks.settings.copyOutput")}
                            copiedLabel={t("hooks.settings.copied")}
                          />
                        </CodeBlockActions>
                        <CodeBlockContent wrap className="max-h-28 break-all">
                          {run.stderrPreview}
                        </CodeBlockContent>
                      </CodeBlock>
                    </div>
                  ) : null}
                </div>
              ))}
            </div>
          </SettingGroup>
        )
      ) : null}
      <ConfirmDialog
        open={deleteTarget !== null}
        onOpenChange={(open) => {
          if (!open) setDeleteTarget(null);
        }}
        title={t("hooks.settings.deleteConfirmTitle")}
        description={t("hooks.settings.deleteConfirmBody", { command: deleteTarget?.command ?? "" })}
        cancelLabel={t("hooks.settings.deleteConfirmCancel")}
        confirmLabel={t("hooks.settings.deleteConfirmAction")}
        confirmVariant="destructive"
        onConfirm={() => {
          if (deleteTarget === null) return;
          return handleDeleteRule(deleteTarget.idx);
        }}
      />
      <ConfirmDialog
        open={pendingDiscard !== null}
        onOpenChange={(open) => {
          if (!open) setPendingDiscard(null);
        }}
        title={t("hooks.settings.discardConfirmTitle")}
        description={t("hooks.settings.discardConfirmBody")}
        cancelLabel={t("hooks.settings.cancel")}
        confirmLabel={t("hooks.settings.discardConfirmAction")}
        confirmVariant="destructive"
        onConfirm={() => {
          const action = pendingDiscard;
          setPendingDiscard(null);
          action?.();
        }}
      />
    </section>
  );
}
