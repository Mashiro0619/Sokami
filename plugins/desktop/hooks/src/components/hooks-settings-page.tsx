// Settings page for `@sokami/desktop-hooks`: Global/Project tabs, visual & JSON editing, Trust-by-Digest banner, test run & audit log.

import type { ProjectId } from "@sokami/contracts";
import type { Translate } from "@sokami/desktop-i18n";
import type { HookEventName, HookRule, HookRunRecord, HookSource, HookSourceGroup } from "@sokami/host-hooks/protocol";
import type { Source } from "@sokami/store";
import { Badge } from "@sokami/ui-desktop/components/badge";
import { Button } from "@sokami/ui-desktop/components/button";
import { Input } from "@sokami/ui-desktop/components/input";
import { Label } from "@sokami/ui-desktop/components/label";
import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from "@sokami/ui-desktop/components/select";
import { toast } from "@sokami/ui-desktop/components/sonner";
import { Switch } from "@sokami/ui-desktop/components/switch";
import { Textarea } from "@sokami/ui-desktop/components/textarea";
import { ToggleGroup, ToggleGroupItem } from "@sokami/ui-desktop/components/toggle-group";
import { SettingGroup, SettingRow } from "@sokami/ui-desktop/composed/setting-row";
import { cn } from "@sokami/ui-desktop/lib/utils";
import { Code2, FolderOpen, Play, Plus, RefreshCw, ShieldAlert, ShieldCheck, Trash2 } from "lucide-react";
import { useEffect, useState, useSyncExternalStore } from "react";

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
  readonly stateSource: Source<HooksViewState>;
  readonly connectedSource: Source<boolean>;
  onReload(): Promise<void>;
  onSetEnabled(enabled: boolean): Promise<void>;
  onSetCompatClaude(enabled: boolean): Promise<void>;
  onSaveGlobal(rules: HookRule[]): Promise<void>;
  onTrustProject(projectId: ProjectId, source: "project_sokami" | "project_claude", digest: string): Promise<void>;
  onRevokeTrust(projectId: ProjectId, source: "project_sokami" | "project_claude"): Promise<void>;
  onTestRun(rule: HookRule, source: HookSource): Promise<HookRunRecord>;
  onOpenFile(path: string): void;
}

export function HooksSettingsPage({
  t,
  stateSource,
  connectedSource,
  onReload,
  onSetEnabled,
  onSetCompatClaude,
  onSaveGlobal,
  onTrustProject,
  onRevokeTrust,
  onTestRun,
  onOpenFile,
}: HooksSettingsProps) {
  const state = useSyncExternalStore(stateSource.subscribe, stateSource.getSnapshot);
  const connected = useSyncExternalStore(connectedSource.subscribe, connectedSource.getSnapshot);

  const [tab, setTab] = useState<"global" | "project" | "runs">("global");
  const [adding, setAdding] = useState(false);
  const [jsonMode, setJsonMode] = useState(false);
  const [jsonDraft, setJsonDraft] = useState("[]");
  const [testingCmd, setTestingCmd] = useState<string | null>(null);
  const [lastTestRun, setLastTestRun] = useState<HookRunRecord | null>(null);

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

  const runAction = async (fn: () => Promise<void>): Promise<void> => {
    try {
      await fn();
    } catch (error) {
      toast(t("hooks.settings.actionFailed", { message: error instanceof Error ? error.message : String(error) }));
    }
  };

  const handleAddRule = async (): Promise<void> => {
    if (command.trim() === "") return;
    const timeoutNum = Number.parseInt(timeoutSec, 10);
    const nextRule: HookRule = {
      event,
      ...(matcher.trim() !== "" ? { matcher: matcher.trim() } : {}),
      command: command.trim(),
      ...(Number.isFinite(timeoutNum) && timeoutNum > 0 ? { timeoutSec: Math.min(120, timeoutNum) } : {}),
      ...(isAsync ? { async: true } : {}),
      ...(failClosed ? { failClosed: true } : {}),
      enabled: true,
      ...(note.trim() !== "" ? { note: note.trim() } : {}),
    };
    await runAction(async () => {
      await onSaveGlobal([...globalRules, nextRule]);
      toast(t("hooks.settings.saveSuccess"));
      setAdding(false);
      setMatcher("");
      setCommand("");
      setNote("");
      setIsAsync(false);
      setFailClosed(false);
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
    if (!jsonMode) {
      setJsonDraft(JSON.stringify(globalRules, null, 2));
      setJsonMode(true);
    } else {
      setJsonMode(false);
    }
  };

  const handleSaveJson = async (): Promise<void> => {
    let parsed: unknown;
    try {
      parsed = JSON.parse(jsonDraft);
    } catch {
      toast(t("hooks.settings.jsonInvalid"));
      return;
    }
    if (!Array.isArray(parsed)) {
      toast(t("hooks.settings.jsonInvalid"));
      return;
    }
    await runAction(async () => {
      await onSaveGlobal(parsed as HookRule[]);
      toast(t("hooks.settings.saveSuccess"));
      setJsonMode(false);
    });
  };

  const handleTest = async (rule: HookRule, source: HookSource): Promise<void> => {
    setTestingCmd(rule.command);
    try {
      const rec = await onTestRun(rule, source);
      setLastTestRun(rec);
      toast(t("hooks.settings.testDone", { outcome: rec.outcome, ms: rec.durationMs }));
    } catch (error) {
      toast(t("hooks.settings.actionFailed", { message: error instanceof Error ? error.message : String(error) }));
    } finally {
      setTestingCmd(null);
    }
  };

  return (
    <div className="flex flex-col gap-5">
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
        <ToggleGroup
          variant="outline"
          spacing={0}
          aria-label={t("hooks.settings.title")}
          value={[tab]}
          onValueChange={(value) => {
            const next = value[0];
            if (next === "global" || next === "project" || next === "runs") setTab(next);
          }}
        >
          <ToggleGroupItem value="global">{t("hooks.settings.tabGlobal")}</ToggleGroupItem>
          <ToggleGroupItem value="project">{t("hooks.settings.tabProject")}</ToggleGroupItem>
          <ToggleGroupItem value="runs">
            {t("hooks.settings.tabRuns", { count: state.recentRuns.length })}
          </ToggleGroupItem>
        </ToggleGroup>

        <div className="flex items-center gap-2">
          {tab === "global" ? (
            <>
              <Button type="button" size="sm" disabled={!connected} onClick={() => setAdding((v) => !v)}>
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
            <RefreshCw className={cn("size-3.5", state.loading && "animate-spin")} />
            {t("hooks.settings.refresh")}
          </Button>
        </div>
      </div>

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
          </div>
          {lastTestRun.stdoutPreview !== undefined ? (
            <pre className="mt-2 max-h-32 overflow-auto rounded-lg border border-border bg-background p-2.5 font-mono text-[11px]">
              {lastTestRun.stdoutPreview}
            </pre>
          ) : null}
          {lastTestRun.stderrPreview !== undefined ? (
            <pre className="mt-1.5 max-h-24 overflow-auto rounded-lg bg-destructive/10 p-2.5 font-mono text-[11px] text-destructive">
              {lastTestRun.stderrPreview}
            </pre>
          ) : null}
        </div>
      ) : null}

      {/* Global Tab */}
      {tab === "global" ? (
        <div className="flex flex-col gap-4">
          {adding && !jsonMode ? (
            <SettingGroup title={t("hooks.settings.addRule")}>
              <div className="flex flex-col gap-3.5 p-4">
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
                  <div className="flex items-center gap-2 text-xs">
                    <Switch checked={isAsync} onCheckedChange={setIsAsync} />
                    <span>{t("hooks.settings.fieldAsync")}</span>
                  </div>
                  <div className="flex items-center gap-2 text-xs">
                    <Switch checked={failClosed} onCheckedChange={setFailClosed} />
                    <span>{t("hooks.settings.fieldFailClosed")}</span>
                  </div>
                </div>
                <div className="flex justify-end gap-2 pt-1">
                  <Button type="button" variant="outline" size="sm" onClick={() => setAdding(false)}>
                    {t("hooks.settings.cancel")}
                  </Button>
                  <Button
                    type="button"
                    size="sm"
                    disabled={!connected || command.trim() === ""}
                    onClick={() => void handleAddRule()}
                  >
                    {t("hooks.settings.saveRule")}
                  </Button>
                </div>
              </div>
            </SettingGroup>
          ) : null}

          {jsonMode ? (
            <div className="flex flex-col gap-2.5">
              <Textarea
                rows={12}
                value={jsonDraft}
                onChange={(e) => setJsonDraft(e.target.value)}
                className="font-mono text-xs"
              />
              <div className="flex justify-end gap-2">
                <Button type="button" variant="outline" size="sm" onClick={() => setJsonMode(false)}>
                  {t("hooks.settings.cancel")}
                </Button>
                <Button type="button" size="sm" disabled={!connected} onClick={() => void handleSaveJson()}>
                  {t("hooks.settings.saveJson")}
                </Button>
              </div>
            </div>
          ) : globalRules.length === 0 ? (
            <div className="rounded-xl border border-dashed border-border px-4 py-8 text-center text-sm text-muted-foreground">
              {t("hooks.settings.emptyGlobal")}
            </div>
          ) : (
            <SettingGroup>
              <div className="divide-y divide-border">
                {globalRules.map((rule, idx) => (
                  <div
                    key={rule.id ?? `global:${idx}:${rule.event}:${rule.matcher ?? ""}:${rule.command}`}
                    className="flex items-center gap-4 px-4 py-3"
                  >
                    <div className="min-w-0 flex-1">
                      <div className="flex flex-wrap items-center gap-1.5">
                        <Badge variant="outline" className="font-mono text-[10px]">
                          {rule.event}
                        </Badge>
                        {rule.matcher !== undefined ? (
                          <Badge variant="secondary" className="font-mono text-[10px]">
                            /{rule.matcher}/
                          </Badge>
                        ) : null}
                        {rule.async === true ? (
                          <Badge variant="outline" className="text-[10px]">
                            {t("hooks.settings.asyncBadge")}
                          </Badge>
                        ) : null}
                        {rule.failClosed === true ? (
                          <Badge variant="destructive" className="text-[10px]">
                            {t("hooks.settings.failClosedBadge")}
                          </Badge>
                        ) : null}
                      </div>
                      <p className="mt-1 truncate font-mono text-xs text-foreground" title={rule.command}>
                        {rule.command}
                      </p>
                      {rule.note !== undefined ? (
                        <p className="mt-0.5 text-xs text-muted-foreground">{rule.note}</p>
                      ) : null}
                    </div>
                    <div className="flex shrink-0 items-center gap-1.5">
                      <Button
                        type="button"
                        variant="ghost"
                        size="icon-xs"
                        title={t("hooks.settings.testRun")}
                        aria-label={t("hooks.settings.testRun")}
                        disabled={!connected || testingCmd === rule.command}
                        onClick={() => void handleTest(rule, "global")}
                      >
                        <Play className="size-3.5 text-muted-foreground" />
                      </Button>
                      <Button
                        type="button"
                        variant="ghost"
                        size="icon-xs"
                        title={t("hooks.settings.deleteRule")}
                        aria-label={t("hooks.settings.deleteRule")}
                        disabled={!connected}
                        onClick={() => void handleDeleteRule(idx)}
                      >
                        <Trash2 className="size-3.5 text-muted-foreground hover:text-destructive" />
                      </Button>
                      <Switch
                        checked={rule.enabled !== false}
                        disabled={!connected}
                        onCheckedChange={(checked) => void handleToggleRule(idx, checked)}
                      />
                    </div>
                  </div>
                ))}
              </div>
            </SettingGroup>
          )}
        </div>
      ) : null}

      {/* Project Tab */}
      {tab === "project" ? (
        projectGroups.filter((g) => g.rules.length > 0).length === 0 ? (
          <div className="rounded-xl border border-dashed border-border px-4 py-8 text-center text-sm text-muted-foreground">
            {t("hooks.settings.emptyProject")}
          </div>
        ) : (
          <div className="flex flex-col gap-4">
            {projectGroups
              .filter((g) => g.rules.length > 0)
              .map((group) => (
                <SettingGroup key={group.source}>
                  <div className="flex flex-wrap items-center justify-between gap-2 px-4 py-3">
                    <div className="flex flex-wrap items-center gap-2">
                      <span className="text-sm font-medium">
                        {group.source === "project_claude"
                          ? t("hooks.settings.sourceProjectClaude")
                          : t("hooks.settings.sourceProjectSokami")}
                      </span>
                      <Badge variant={group.trusted ? "secondary" : "destructive"} className="text-[10px]">
                        {group.trusted ? t("hooks.settings.trustedBadge") : t("hooks.settings.untrustedBadge")}
                      </Badge>
                    </div>
                    <div className="flex items-center gap-1.5">
                      <Button
                        type="button"
                        variant="ghost"
                        size="icon-xs"
                        title={t("hooks.settings.openFile")}
                        aria-label={t("hooks.settings.openFile")}
                        onClick={() => onOpenFile(group.filePath)}
                      >
                        <FolderOpen className="size-3.5 text-muted-foreground" />
                      </Button>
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
                    <div className="border-t border-border bg-warning/10 px-4 py-2.5">
                      <div className="flex flex-wrap items-center justify-between gap-2">
                        <div className="flex items-start gap-2 text-xs">
                          <ShieldAlert className="mt-0.5 size-4 shrink-0 text-warning" />
                          <span>{t("hooks.settings.trustBanner", { digest: group.digest.slice(0, 12) })}</span>
                        </div>
                        <Button
                          type="button"
                          size="xs"
                          disabled={!connected}
                          onClick={() => {
                            const pid = state.projectId;
                            if (pid !== null) void runAction(() => onTrustProject(pid, group.source, group.digest));
                          }}
                        >
                          <ShieldCheck className="size-3.5" />
                          {t("hooks.settings.trustApprove")}
                        </Button>
                      </div>
                    </div>
                  ) : null}

                  <div className="divide-y divide-border border-t border-border">
                    {group.rules.map((rule, idx) => (
                      <div
                        key={rule.id ?? `${group.source}:${idx}:${rule.event}:${rule.matcher ?? ""}:${rule.command}`}
                        className="flex items-center gap-3 px-4 py-2.5"
                      >
                        <div className="min-w-0 flex-1">
                          <div className="flex items-center gap-1.5">
                            <Badge variant="outline" className="font-mono text-[10px]">
                              {rule.event}
                            </Badge>
                            {rule.matcher !== undefined ? (
                              <Badge variant="secondary" className="font-mono text-[10px]">
                                /{rule.matcher}/
                              </Badge>
                            ) : null}
                          </div>
                          <p className="mt-1 truncate font-mono text-xs" title={rule.command}>
                            {rule.command}
                          </p>
                        </div>
                        <Button
                          type="button"
                          variant="ghost"
                          size="icon-xs"
                          title={t("hooks.settings.testRun")}
                          aria-label={t("hooks.settings.testRun")}
                          disabled={!connected || !group.trusted}
                          onClick={() => void handleTest(rule, group.source)}
                        >
                          <Play className="size-3.5 text-muted-foreground" />
                        </Button>
                      </div>
                    ))}
                  </div>
                </SettingGroup>
              ))}
          </div>
        )
      ) : null}

      {/* Audit Runs Tab */}
      {tab === "runs" ? (
        state.recentRuns.length === 0 ? (
          <div className="rounded-xl border border-dashed border-border px-4 py-8 text-center text-sm text-muted-foreground">
            {t("hooks.settings.emptyRuns")}
          </div>
        ) : (
          <SettingGroup>
            <div className="divide-y divide-border">
              {state.recentRuns.map((run) => (
                <div key={run.id} className="flex flex-col gap-1 px-4 py-2.5 text-xs">
                  <div className="flex flex-wrap items-center gap-2">
                    <Badge
                      variant={run.outcome === "blocked" || run.outcome === "error" ? "destructive" : "secondary"}
                      className="text-[10px]"
                    >
                      {run.outcome}
                    </Badge>
                    <span className="font-mono font-medium">{run.event}</span>
                    {run.toolName !== undefined ? (
                      <Badge variant="outline" className="font-mono text-[10px]">
                        {run.toolName}
                      </Badge>
                    ) : null}
                    <span className="ml-auto font-mono tabular-nums text-muted-foreground">
                      exit={String(run.exitCode)} · {run.durationMs}ms
                    </span>
                  </div>
                  <div className="truncate font-mono text-[11px] text-muted-foreground">{run.command}</div>
                  {run.reason !== undefined ? <div className="text-destructive">{run.reason}</div> : null}
                </div>
              ))}
            </div>
          </SettingGroup>
        )
      ) : null}
    </div>
  );
}
