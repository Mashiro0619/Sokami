// Unified `Ctrl+K` Command Palette mounted in `shell.overlay`.

import type { ModelId, ProjectId, SessionId } from "@sokami/contracts";
import type { CommandDescriptor, CommandState } from "@sokami/desktop-commands";
import type { Translate } from "@sokami/desktop-i18n";
import type { ResolvedSelection } from "@sokami/desktop-models";
import type { CurrentState, Target } from "@sokami/desktop-sessions";
import type { SettingsPageMeta } from "@sokami/desktop-settings";
import type { ModelProvider, ReasoningLevel } from "@sokami/host-models/protocol";
import type { PermissionMode } from "@sokami/host-permissions/protocol";
import type { Project } from "@sokami/host-projects/protocol";
import type { SessionSummary } from "@sokami/host-sessions/protocol";
import type { Source } from "@sokami/store";
import {
  Command,
  CommandDialog,
  CommandEmpty,
  CommandGroup,
  CommandInput,
  CommandItem,
  CommandList,
  CommandSeparator,
  CommandShortcut,
} from "@sokami/ui-desktop/components/command";
import { Kbd } from "@sokami/ui-desktop/components/kbd";
import {
  Archive,
  Brain,
  Cpu,
  Download,
  Folder,
  MessageSquare,
  Pencil,
  Search,
  Settings,
  Shield,
  Terminal,
} from "lucide-react";
import { useEffect, useRef, useState, useSyncExternalStore } from "react";

const PERMISSION_MODES: readonly PermissionMode[] = ["plan", "ask", "workspace_auto", "auto_review", "full_access"];

const RECENT_SESSION_LIMIT = 12;

export interface CommandPaletteProps {
  readonly t: Translate;
  readonly openSource: Source<boolean>;
  readonly openCommandSource: Source<CommandState>;
  readonly registrySource: Source<number>;
  readonly sessionsSource: Source<readonly SessionSummary[]>;
  readonly currentSource: Source<CurrentState>;
  readonly projectsSource: Source<readonly Project[]>;
  readonly settingsPagesSource: Source<readonly { readonly key: string; readonly meta: SettingsPageMeta }[]>;
  readonly providersSource: Source<readonly ModelProvider[]>;
  readonly connectedSource: Source<boolean>;
  listCommands(): readonly CommandDescriptor[];
  getSelection(target: Target): ResolvedSelection | null;
  onRunCommand(id: string): void;
  onOpenSettingsPage(page: string): void;
  onOpenSearch(initialQuery: string): void;
  onSelectModel(target: Target, modelId: ModelId, reasoning: ReasoningLevel): void;
  onSetPermissionMode(sessionId: SessionId, mode: PermissionMode): void;
  onRenameSession(sessionId: SessionId): void;
  onToggleArchiveSession(sessionId: SessionId, archived: boolean): void;
  onExportSession(sessionId: SessionId): void;
  onOpenSession(sessionId: SessionId): void;
  onNewProjectSession(projectId: ProjectId): void;
  onClose(): void;
}

export function CommandPalette({
  t,
  openSource,
  openCommandSource,
  registrySource,
  sessionsSource,
  currentSource,
  projectsSource,
  settingsPagesSource,
  providersSource,
  connectedSource,
  listCommands,
  getSelection,
  onRunCommand,
  onOpenSettingsPage,
  onOpenSearch,
  onSelectModel,
  onSetPermissionMode,
  onRenameSession,
  onToggleArchiveSession,
  onExportSession,
  onOpenSession,
  onNewProjectSession,
  onClose,
}: CommandPaletteProps) {
  const open = useSyncExternalStore(openSource.subscribe, openSource.getSnapshot);
  const openCommand = useSyncExternalStore(openCommandSource.subscribe, openCommandSource.getSnapshot);
  // Subscribe to registry updates so newly registered commands and updated keybindings show immediately.
  useSyncExternalStore(registrySource.subscribe, registrySource.getSnapshot);
  const sessions = useSyncExternalStore(sessionsSource.subscribe, sessionsSource.getSnapshot);
  const currentState = useSyncExternalStore(currentSource.subscribe, currentSource.getSnapshot);
  const projects = useSyncExternalStore(projectsSource.subscribe, projectsSource.getSnapshot);
  const settingsPages = useSyncExternalStore(settingsPagesSource.subscribe, settingsPagesSource.getSnapshot);
  const providers = useSyncExternalStore(providersSource.subscribe, providersSource.getSnapshot);
  const connected = useSyncExternalStore(connectedSource.subscribe, connectedSource.getSnapshot);

  const [query, setQuery] = useState("");
  const composingRef = useRef(false);

  useEffect(() => {
    if (open) setQuery("");
  }, [open]);

  if (!open) return null;

  const trimmedQuery = query.trim();
  const commands = listCommands().filter(
    (cmd) =>
      cmd.id !== "palette.open" &&
      cmd.id !== "palette.close" &&
      cmd.id !== "search.close" &&
      !cmd.requiresArgs &&
      cmd.enabled,
  );
  const allRootSessions = sessions.filter((s) => s.archivedAt === undefined && s.kind !== "subagent");
  // When empty query, keep the initial list compact (12 newest); when searching, feed ALL sessions to cmdk!
  const visibleSessions = trimmedQuery === "" ? allRootSessions.slice(0, RECENT_SESSION_LIMIT) : allRootSessions;
  const openShortcut = openCommand.keys[0] ?? "";

  const activeTarget = currentState.current;
  const activeSession =
    activeTarget?.kind === "session" ? sessions.find((s) => s.id === activeTarget.sessionId) : undefined;
  const allModels = providers.flatMap((p) => p.models);
  const activeSelection = activeTarget !== null ? getSelection(activeTarget) : null;
  const activeModelId = activeSelection !== null && "modelId" in activeSelection ? activeSelection.modelId : null;
  const activeReasoning =
    activeSelection !== null && "reasoning" in activeSelection ? activeSelection.reasoning : ("off" as ReasoningLevel);
  const activeModel = activeModelId !== null ? allModels.find((m) => m.id === activeModelId) : undefined;
  const reasoningChoices = activeModel?.reasoningLevels ?? [];
  const hasSearchCommand = listCommands().some((cmd) => cmd.id === "search.open");

  const runSafely = (fn: () => void): void => {
    if (composingRef.current) return;
    onClose();
    // Defer execution until after Dialog closes so commands that focus inputs or open another modal keep focus.
    setTimeout(fn, 0);
  };

  return (
    <CommandDialog
      open={open}
      finalFocus={false}
      onOpenChange={(nextOpen) => {
        if (!nextOpen) onClose();
      }}
      title={t("palette.dialog.title")}
      description={t("palette.dialog.placeholder")}
      className="top-1/2 w-[min(640px,calc(100vw-2rem))] max-w-none -translate-y-1/2 gap-0 sm:max-w-none"
    >
      <Command
        shouldFilter
        onCompositionStart={() => {
          composingRef.current = true;
        }}
        onCompositionEnd={() => {
          composingRef.current = false;
        }}
      >
        <CommandInput autoFocus value={query} onValueChange={setQuery} placeholder={t("palette.dialog.placeholder")} />
        <CommandList className="max-h-96">
          <CommandEmpty>{t("palette.dialog.empty")}</CommandEmpty>

          <CommandGroup heading={t("palette.dialog.groupCommands")}>
            {commands.map((cmd) => (
              <CommandItem
                key={cmd.id}
                value={`${cmd.title} ${cmd.id} ${cmd.keywords} ${cmd.keys.join(" ")}`}
                onSelect={() => runSafely(() => onRunCommand(cmd.id))}
              >
                <Terminal className="size-3.5 text-muted-foreground" />
                <span className="truncate">{cmd.title}</span>
                {cmd.keys[0] !== undefined ? (
                  <CommandShortcut>
                    <Kbd>{cmd.keys[0]}</Kbd>
                  </CommandShortcut>
                ) : null}
              </CommandItem>
            ))}
          </CommandGroup>

          {activeSession !== undefined && connected ? (
            <>
              <CommandSeparator />
              <CommandGroup heading={t("palette.dialog.groupSessionActions")}>
                <CommandItem
                  value={`rename session 重命名 当前会话 ${activeSession.title}`}
                  onSelect={() => runSafely(() => onRenameSession(activeSession.id))}
                >
                  <Pencil className="size-3.5 text-muted-foreground" />
                  <span className="truncate">{t("palette.dialog.renameSession")}</span>
                </CommandItem>
                <CommandItem
                  value={`archive unarchive session 归档 取消归档 当前会话 ${activeSession.title}`}
                  onSelect={() =>
                    runSafely(() => onToggleArchiveSession(activeSession.id, activeSession.archivedAt === undefined))
                  }
                >
                  <Archive className="size-3.5 text-muted-foreground" />
                  <span className="truncate">
                    {activeSession.archivedAt === undefined
                      ? t("palette.dialog.archiveSession")
                      : t("palette.dialog.unarchiveSession")}
                  </span>
                </CommandItem>
                <CommandItem
                  value={`export markdown session 导出 当前会话 ${activeSession.title}`}
                  onSelect={() => runSafely(() => onExportSession(activeSession.id))}
                >
                  <Download className="size-3.5 text-muted-foreground" />
                  <span className="truncate">{t("palette.dialog.exportSession")}</span>
                </CommandItem>
              </CommandGroup>
            </>
          ) : null}

          {visibleSessions.length > 0 ? (
            <>
              <CommandSeparator />
              <CommandGroup heading={t("palette.dialog.groupSessions")}>
                {visibleSessions.map((session) => (
                  <CommandItem
                    key={session.id}
                    value={`session 会话 ${session.title} ${(session.tags ?? []).join(" ")} ${session.id}`}
                    onSelect={() => runSafely(() => onOpenSession(session.id))}
                  >
                    <MessageSquare className="size-3.5 text-muted-foreground" />
                    <span className="truncate">{session.title || t("palette.dialog.untitledSession")}</span>
                    {session.pinned ? <CommandShortcut>{t("palette.dialog.pinnedBadge")}</CommandShortcut> : null}
                  </CommandItem>
                ))}
              </CommandGroup>
            </>
          ) : null}

          {activeTarget !== null && allModels.length > 0 && connected ? (
            <>
              <CommandSeparator />
              <CommandGroup heading={t("palette.dialog.groupModels")}>
                {allModels.map((model) => {
                  const isCurrent = model.id === activeModelId;
                  const nextReasoning: ReasoningLevel =
                    activeReasoning !== "off" && model.reasoningLevels.includes(activeReasoning)
                      ? activeReasoning
                      : (model.reasoningLevels[0] ?? "off");
                  return (
                    <CommandItem
                      key={`mdl:${model.id}`}
                      value={`model switch 模型 切换模型 ${model.name} ${model.modelId}`}
                      onSelect={() => runSafely(() => onSelectModel(activeTarget, model.id, nextReasoning))}
                    >
                      <Cpu className="size-3.5 text-muted-foreground" />
                      <span className="truncate">{t("palette.dialog.switchModel", { name: model.name })}</span>
                      {isCurrent ? <CommandShortcut>{t("palette.dialog.currentBadge")}</CommandShortcut> : null}
                    </CommandItem>
                  );
                })}
              </CommandGroup>
            </>
          ) : null}

          {activeTarget !== null && activeModel !== undefined && reasoningChoices.length > 1 && connected ? (
            <>
              <CommandSeparator />
              <CommandGroup heading={t("palette.dialog.groupReasoning")}>
                {reasoningChoices.map((level) => (
                  <CommandItem
                    key={`rsn:${level}`}
                    value={`reasoning thinking 思考 推理 档位 ${level}`}
                    onSelect={() => runSafely(() => onSelectModel(activeTarget, activeModel.id, level))}
                  >
                    <Brain className="size-3.5 text-muted-foreground" />
                    <span className="truncate">{t("palette.dialog.switchReasoning", { level })}</span>
                    {level === activeReasoning ? (
                      <CommandShortcut>{t("palette.dialog.currentBadge")}</CommandShortcut>
                    ) : null}
                  </CommandItem>
                ))}
              </CommandGroup>
            </>
          ) : null}

          {activeSession !== undefined && connected ? (
            <>
              <CommandSeparator />
              <CommandGroup heading={t("palette.dialog.groupPermissions")}>
                {PERMISSION_MODES.map((mode) => {
                  const label = t(`palette.dialog.permission.${mode}`);
                  return (
                    <CommandItem
                      key={`perm:${mode}`}
                      value={`permission mode 权限 模式 ${mode} ${label}`}
                      onSelect={() => runSafely(() => onSetPermissionMode(activeSession.id, mode))}
                    >
                      <Shield className="size-3.5 text-muted-foreground" />
                      <span className="truncate">{t("palette.dialog.switchPermission", { mode: label })}</span>
                    </CommandItem>
                  );
                })}
              </CommandGroup>
            </>
          ) : null}

          {settingsPages.length > 0 ? (
            <>
              <CommandSeparator />
              <CommandGroup heading={t("palette.dialog.groupSettings")}>
                {settingsPages.map((entry) => {
                  const title = t(entry.meta.title);
                  const kw = entry.meta.keywords !== undefined ? t(entry.meta.keywords) : "";
                  return (
                    <CommandItem
                      key={`cfg:${entry.key}`}
                      value={`settings 设置 ${entry.key} ${title} ${kw}`}
                      onSelect={() => runSafely(() => onOpenSettingsPage(entry.key))}
                    >
                      <Settings className="size-3.5 text-muted-foreground" />
                      <span className="truncate">{t("palette.dialog.settingsPrefix", { title })}</span>
                    </CommandItem>
                  );
                })}
              </CommandGroup>
            </>
          ) : null}

          {projects.length > 0 ? (
            <>
              <CommandSeparator />
              <CommandGroup heading={t("palette.dialog.groupProjects")}>
                {projects.map((project) => (
                  <CommandItem
                    key={project.id}
                    value={`project 项目 新建 ${project.name} ${project.path}`}
                    onSelect={() => runSafely(() => onNewProjectSession(project.id))}
                  >
                    <Folder className="size-3.5 text-muted-foreground" />
                    <span className="truncate">{project.name}</span>
                    <CommandShortcut className="max-w-44 truncate tracking-normal">{project.path}</CommandShortcut>
                  </CommandItem>
                ))}
              </CommandGroup>
            </>
          ) : null}

          {trimmedQuery !== "" && hasSearchCommand ? (
            <>
              <CommandSeparator />
              <CommandGroup heading={t("palette.dialog.groupSearch")}>
                <CommandItem
                  forceMount
                  value={`__fallback_search__ ${trimmedQuery}`}
                  onSelect={() => runSafely(() => onOpenSearch(trimmedQuery))}
                >
                  <Search className="size-3.5 text-muted-foreground" />
                  <span className="truncate">{t("palette.dialog.searchAll", { query: trimmedQuery })}</span>
                </CommandItem>
              </CommandGroup>
            </>
          ) : null}
        </CommandList>
        <div className="-mx-1 -mb-1 flex items-center justify-between border-t border-border bg-muted/20 px-3.5 py-2 text-xs text-muted-foreground">
          <span>{t("palette.dialog.footerHint")}</span>
          {openShortcut !== "" ? <Kbd>{openShortcut}</Kbd> : null}
        </div>
      </Command>
    </CommandDialog>
  );
}
