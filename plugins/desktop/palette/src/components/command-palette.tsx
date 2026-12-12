// Unified `Ctrl+K` Command Palette mounted in `shell.overlay`.

import type { ModelId, ProjectId, SessionId } from "@sokami/contracts";
import type { CommandDescriptor, CommandState } from "@sokami/desktop-commands";
import type { Translate } from "@sokami/desktop-i18n";
import type { ResolvedSelection } from "@sokami/desktop-models";
import type { CurrentState, Target } from "@sokami/desktop-sessions";
import type { SettingsPageMeta } from "@sokami/desktop-settings";
import type { SourceHook } from "@sokami/desktop-slots";
import type { ModelProtocol, ModelProvider, ReasoningLevel } from "@sokami/host-models/protocol";
import type { PermissionMode } from "@sokami/host-permissions/protocol";
import type { Project } from "@sokami/host-projects/protocol";
import type { SessionSummary } from "@sokami/host-sessions/protocol";
import { Badge } from "@sokami/ui-desktop/components/badge";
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
import { InputGroupButton } from "@sokami/ui-desktop/components/input-group";
import { Kbd, KbdGroup } from "@sokami/ui-desktop/components/kbd";
import { primaryModifier, shortcutLabel } from "@sokami/ui-desktop/lib/keyboard";
import {
  Archive,
  Brain,
  Columns2,
  Cpu,
  Download,
  FileCode2,
  Folder,
  GitCompare,
  Keyboard,
  LayoutGrid,
  LayoutPanelLeft,
  MessageSquare,
  MessageSquarePlus,
  PanelLeft,
  PanelRight,
  Pencil,
  Search,
  Send,
  Settings,
  Shield,
  SquareTerminal,
  Terminal,
  X,
} from "lucide-react";
import { type ReactNode, useEffect, useRef, useState } from "react";
import {
  COMMAND_ALIASES,
  FALLBACK_SEARCH_PREFIX,
  filterPaletteItem,
  PERMISSION_ALIASES,
  SETTINGS_PAGE_ALIASES,
} from "../filter.ts";

const PERMISSION_MODES: readonly PermissionMode[] = ["plan", "ask", "workspace_auto", "auto_review", "full_access"];

const RECENT_SESSION_LIMIT = 12;

function commandIcon(id: string, category: string): ReactNode {
  const cls = "size-3.5 text-muted-foreground";
  switch (id) {
    case "shell.toggleSidebar":
      return <PanelLeft className={cls} aria-hidden="true" />;
    case "shell.toggleAside":
      return <PanelRight className={cls} aria-hidden="true" />;
    case "shell.toggleBottom":
      return <SquareTerminal className={cls} aria-hidden="true" />;
    case "sessions.toggleOverview":
      return <LayoutGrid className={cls} aria-hidden="true" />;
    case "sessions.new":
      return <MessageSquarePlus className={cls} aria-hidden="true" />;
    case "sessions.closeSplit":
      return <Columns2 className={cls} aria-hidden="true" />;
    default:
      break;
  }
  if (id.includes("split") || id.includes("Split")) return <Columns2 className={cls} aria-hidden="true" />;
  switch (category) {
    case "shell":
      return <LayoutPanelLeft className={cls} aria-hidden="true" />;
    case "settings":
      return <Settings className={cls} aria-hidden="true" />;
    case "sessions":
    case "conversation":
      return <MessageSquare className={cls} aria-hidden="true" />;
    case "projects":
      return <Folder className={cls} aria-hidden="true" />;
    case "composer":
      return <Send className={cls} aria-hidden="true" />;
    case "models":
      return <Cpu className={cls} aria-hidden="true" />;
    case "panel":
      return <PanelRight className={cls} aria-hidden="true" />;
    case "changes":
      return <GitCompare className={cls} aria-hidden="true" />;
    case "files":
      return <FileCode2 className={cls} aria-hidden="true" />;
    case "search":
      return <Search className={cls} aria-hidden="true" />;
    case "palette":
      return <Keyboard className={cls} aria-hidden="true" />;
    default:
      return <Terminal className={cls} aria-hidden="true" />;
  }
}

export interface CommandPaletteProps {
  readonly t: Translate;
  readonly useOpen: SourceHook<boolean>;
  readonly useOpenCommand: SourceHook<CommandState>;
  readonly useRegistry: SourceHook<number>;
  readonly useSessions: SourceHook<readonly SessionSummary[]>;
  readonly useCurrent: SourceHook<CurrentState>;
  readonly useProjects: SourceHook<readonly Project[]>;
  readonly useSettingsPages: SourceHook<readonly { readonly key: string; readonly meta: SettingsPageMeta }[]>;
  readonly useProviders: SourceHook<readonly ModelProvider[]>;
  readonly useConnected: SourceHook<boolean>;
  listCommands(): readonly CommandDescriptor[];
  getSelection(target: Target): ResolvedSelection | null;
  onRunCommand(id: string): void;
  onOpenSettingsPage(page: string): void;
  onOpenSearch(initialQuery: string): void;
  onSelectModel(target: Target, modelId: ModelId, reasoning: ReasoningLevel, protocol?: ModelProtocol | null): void;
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
  useOpen,
  useOpenCommand,
  useRegistry,
  useSessions,
  useCurrent,
  useProjects,
  useSettingsPages,
  useProviders,
  useConnected,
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
  const open = useOpen();
  const openCommand = useOpenCommand();
  // Subscribe to registry updates so newly registered commands and updated keybindings show immediately.
  useRegistry();
  const sessions = useSessions();
  const currentState = useCurrent();
  const projects = useProjects();
  const settingsPages = useSettingsPages();
  const providers = useProviders();
  const connected = useConnected();

  const [query, setQuery] = useState("");
  const [rendered, setRendered] = useState(open);
  const inputRef = useRef<HTMLInputElement>(null);
  const composingRef = useRef(false);
  const previousFocusRef = useRef<HTMLElement | null>(null);
  const actionExecutedRef = useRef(false);
  const wasOpenRef = useRef(false);

  useEffect(() => {
    composingRef.current = false;
    if (open) {
      setRendered(true);
      wasOpenRef.current = true;
      setQuery("");
      actionExecutedRef.current = false;
      const activeEl = document.activeElement;
      previousFocusRef.current = activeEl instanceof HTMLElement ? activeEl : null;
    } else if (wasOpenRef.current) {
      wasOpenRef.current = false;
      if (!actionExecutedRef.current) {
        const prev = previousFocusRef.current;
        previousFocusRef.current = null;
        if (prev?.isConnected && prev !== document.body) {
          requestAnimationFrame(() => prev.focus());
        }
      } else {
        previousFocusRef.current = null;
      }
    }
  }, [open]);

  const populated = open || rendered;
  const trimmedQuery = populated ? query.trim() : "";
  const allRegisteredCommands = populated ? listCommands() : [];
  const commands = populated
    ? allRegisteredCommands.filter(
        (cmd) =>
          cmd.id !== "palette.open" &&
          cmd.id !== "palette.close" &&
          cmd.id !== "search.close" &&
          !cmd.requiresArgs &&
          cmd.enabled,
      )
    : [];
  const allRootSessions = populated ? sessions.filter((s) => s.archivedAt === undefined && s.kind !== "subagent") : [];
  // When empty query, keep the initial list compact (12 newest); when searching, feed ALL sessions to cmdk!
  const visibleSessions = trimmedQuery === "" ? allRootSessions.slice(0, RECENT_SESSION_LIMIT) : allRootSessions;
  const openShortcut = openCommand.keys[0] ?? "";

  const activeTarget = populated ? currentState.current : null;
  const activeSession =
    activeTarget?.kind === "session" ? sessions.find((s) => s.id === activeTarget.sessionId) : undefined;
  const allModels = populated ? providers.flatMap((p) => p.models) : [];
  const activeSelection = activeTarget !== null ? getSelection(activeTarget) : null;
  const activeModelId = activeSelection !== null && "modelId" in activeSelection ? activeSelection.modelId : null;
  const activeProtocol =
    activeSelection !== null && "protocol" in activeSelection
      ? (activeSelection.protocol as ModelProtocol | null)
      : undefined;
  const activeReasoning =
    activeSelection !== null && "reasoning" in activeSelection ? activeSelection.reasoning : ("off" as ReasoningLevel);
  const activeModel = activeModelId !== null ? allModels.find((m) => m.id === activeModelId) : undefined;
  const reasoningChoices = activeModel?.reasoningLevels ?? [];
  const hasSearchCommand = allRegisteredCommands.some((cmd) => cmd.id === "search.open");

  const runSafely = (fn: () => void): void => {
    if (composingRef.current) return;
    actionExecutedRef.current = true;
    onClose();
    // Defer execution until after Dialog closes so commands that focus inputs or open another modal keep focus.
    setTimeout(fn, 0);
  };

  return (
    <CommandDialog
      open={open}
      topLevelOverlay
      onOpenChangeComplete={(nextOpen) => {
        if (!nextOpen) setRendered(false);
      }}
      finalFocus={false}
      onOpenChange={(nextOpen) => {
        if (!nextOpen) onClose();
      }}
      onKeyDown={(event) => {
        if (primaryModifier(event) && !event.altKey && event.key.toLowerCase() === "a") {
          const target = event.target;
          const editable =
            target instanceof HTMLInputElement ||
            target instanceof HTMLTextAreaElement ||
            (target instanceof HTMLElement && target.isContentEditable);
          if (!editable) event.preventDefault();
        }
      }}
      title={t("palette.dialog.title")}
      description={t("palette.dialog.placeholder")}
      className="top-[max(44px,12dvh)] flex max-h-[calc(100dvh-max(60px,16dvh))] w-[min(640px,calc(100vw-2rem))] max-w-none translate-y-0 flex-col gap-0 shadow-2xl sm:max-w-none"
    >
      <Command
        shouldFilter
        filter={filterPaletteItem}
        onCompositionStart={() => {
          composingRef.current = true;
        }}
        onCompositionEnd={() => {
          composingRef.current = false;
        }}
      >
        <CommandInput
          ref={inputRef}
          autoFocus
          value={query}
          onValueChange={setQuery}
          endAddon={
            query !== "" ? (
              <InputGroupButton
                type="button"
                size="icon-xs"
                variant="ghost"
                aria-label={t("palette.dialog.clearQuery")}
                onClick={() => {
                  setQuery("");
                  inputRef.current?.focus();
                }}
              >
                <X className="size-3.5" aria-hidden="true" />
              </InputGroupButton>
            ) : undefined
          }
          onKeyDown={(event) => {
            if (event.nativeEvent.isComposing || event.keyCode === 229) return;
            if (event.key === "Escape" && query !== "") {
              event.preventDefault();
              event.stopPropagation();
              setQuery("");
            }
          }}
          placeholder={t("palette.dialog.placeholder")}
        />
        <CommandList className="max-h-[min(28rem,calc(100dvh-11rem))]">
          <CommandEmpty>{t("palette.dialog.empty")}</CommandEmpty>

          <CommandGroup heading={t("palette.dialog.groupCommands")}>
            {commands.map((cmd) => (
              <CommandItem
                key={cmd.id}
                value={`${cmd.title} ${cmd.id} ${cmd.keywords} ${COMMAND_ALIASES[cmd.id] ?? ""} ${shortcutLabel(cmd.keys.join(" "))}`}
                onSelect={() => runSafely(() => onRunCommand(cmd.id))}
              >
                {commandIcon(cmd.id, cmd.category)}
                <span className="truncate">{cmd.title}</span>
                {cmd.keys[0] !== undefined ? (
                  <CommandShortcut>
                    <KbdGroup>
                      {shortcutLabel(cmd.keys[0])
                        .split("+")
                        .map((part) => (
                          <Kbd key={part}>{part}</Kbd>
                        ))}
                    </KbdGroup>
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
                  value={`${t("palette.dialog.kw.renameSession")} ${activeSession.title}`}
                  onSelect={() => runSafely(() => onRenameSession(activeSession.id))}
                >
                  <Pencil className="size-3.5 text-muted-foreground" aria-hidden="true" />
                  <span className="truncate">{t("palette.dialog.renameSession")}</span>
                </CommandItem>
                <CommandItem
                  value={`${t("palette.dialog.kw.archiveSession")} ${activeSession.title}`}
                  onSelect={() =>
                    runSafely(() => onToggleArchiveSession(activeSession.id, activeSession.archivedAt === undefined))
                  }
                >
                  <Archive className="size-3.5 text-muted-foreground" aria-hidden="true" />
                  <span className="truncate">
                    {activeSession.archivedAt === undefined
                      ? t("palette.dialog.archiveSession")
                      : t("palette.dialog.unarchiveSession")}
                  </span>
                </CommandItem>
                <CommandItem
                  value={`${t("palette.dialog.kw.exportSession")} ${activeSession.title}`}
                  onSelect={() => runSafely(() => onExportSession(activeSession.id))}
                >
                  <Download className="size-3.5 text-muted-foreground" aria-hidden="true" />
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
                    value={`${t("palette.dialog.kw.session")} ${session.title} ${(session.tags ?? []).join(" ")} ${session.id}`}
                    onSelect={() => runSafely(() => onOpenSession(session.id))}
                  >
                    <MessageSquare className="size-3.5 text-muted-foreground" aria-hidden="true" />
                    <span className="truncate">{session.title || t("palette.dialog.untitledSession")}</span>
                    {session.pinned ? (
                      <Badge data-slot="command-shortcut" variant="secondary" className="ml-auto shrink-0 font-normal">
                        {t("palette.dialog.pinnedBadge")}
                      </Badge>
                    ) : null}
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
                      value={`${t("palette.dialog.kw.model")} ${model.name} ${model.modelId} ${model.id}`}
                      onSelect={() => runSafely(() => onSelectModel(activeTarget, model.id, nextReasoning))}
                    >
                      <Cpu className="size-3.5 text-muted-foreground" aria-hidden="true" />
                      <span className="truncate">{t("palette.dialog.switchModel", { name: model.name })}</span>
                      {isCurrent ? (
                        <Badge
                          data-slot="command-shortcut"
                          variant="secondary"
                          className="ml-auto shrink-0 font-normal"
                        >
                          {t("palette.dialog.currentBadge")}
                        </Badge>
                      ) : null}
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
                {reasoningChoices.map((level) => {
                  const levelLabel = t(`palette.dialog.reasoning.${level}`);
                  return (
                    <CommandItem
                      key={`rsn:${level}`}
                      value={`${t("palette.dialog.kw.reasoning")} ${level} ${levelLabel}`}
                      onSelect={() =>
                        runSafely(() => onSelectModel(activeTarget, activeModel.id, level, activeProtocol))
                      }
                    >
                      <Brain className="size-3.5 text-muted-foreground" aria-hidden="true" />
                      <span className="truncate">{t("palette.dialog.switchReasoning", { level: levelLabel })}</span>
                      {level === activeReasoning ? (
                        <Badge
                          data-slot="command-shortcut"
                          variant="secondary"
                          className="ml-auto shrink-0 font-normal"
                        >
                          {t("palette.dialog.currentBadge")}
                        </Badge>
                      ) : null}
                    </CommandItem>
                  );
                })}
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
                      value={`${t("palette.dialog.kw.permission")} ${mode} ${label} ${PERMISSION_ALIASES[mode]}`}
                      onSelect={() => runSafely(() => onSetPermissionMode(activeSession.id, mode))}
                    >
                      <Shield className="size-3.5 text-muted-foreground" aria-hidden="true" />
                      <span className="truncate">{t("palette.dialog.switchPermission", { mode: label })}</span>
                    </CommandItem>
                  );
                })}
              </CommandGroup>
            </>
          ) : null}

          {populated && settingsPages.length > 0 ? (
            <>
              <CommandSeparator />
              <CommandGroup heading={t("palette.dialog.groupSettings")}>
                {settingsPages.map((entry) => {
                  const title = t(entry.meta.title);
                  const kw = entry.meta.keywords !== undefined ? t(entry.meta.keywords) : "";
                  return (
                    <CommandItem
                      key={`cfg:${entry.key}`}
                      value={`${t("palette.dialog.kw.settings")} ${entry.key} ${title} ${kw} ${SETTINGS_PAGE_ALIASES[entry.key] ?? ""}`}
                      onSelect={() => runSafely(() => onOpenSettingsPage(entry.key))}
                    >
                      <Settings className="size-3.5 text-muted-foreground" aria-hidden="true" />
                      <span className="truncate">{t("palette.dialog.settingsPrefix", { title })}</span>
                    </CommandItem>
                  );
                })}
              </CommandGroup>
            </>
          ) : null}

          {populated && projects.length > 0 ? (
            <>
              <CommandSeparator />
              <CommandGroup heading={t("palette.dialog.groupProjects")}>
                {projects.map((project) => (
                  <CommandItem
                    key={project.id}
                    value={`${t("palette.dialog.kw.project")} ${project.name} ${project.path}`}
                    onSelect={() => runSafely(() => onNewProjectSession(project.id))}
                  >
                    <Folder className="size-3.5 text-muted-foreground" aria-hidden="true" />
                    <span className="truncate">{project.name}</span>
                    <CommandShortcut className="max-w-44 truncate tracking-normal">{project.path}</CommandShortcut>
                  </CommandItem>
                ))}
              </CommandGroup>
            </>
          ) : null}

          {trimmedQuery !== "" && hasSearchCommand ? (
            <CommandGroup
              heading={t("palette.dialog.groupSearch")}
              className="border-border [[data-slot=command-group]:not([hidden])~&]:mt-1 [[data-slot=command-group]:not([hidden])~&]:border-t [[data-slot=command-group]:not([hidden])~&]:pt-1"
            >
              <CommandItem
                value={`${FALLBACK_SEARCH_PREFIX} ${trimmedQuery}`}
                onSelect={() => runSafely(() => onOpenSearch(trimmedQuery))}
              >
                <Search className="size-3.5 text-muted-foreground" aria-hidden="true" />
                <span className="truncate">{t("palette.dialog.searchAll", { query: trimmedQuery })}</span>
              </CommandItem>
            </CommandGroup>
          ) : null}
        </CommandList>
        <div className="-mx-1 -mb-1 flex items-center justify-between border-t border-border bg-muted/20 px-3.5 py-2 text-xs text-muted-foreground">
          <div className="flex flex-wrap items-center gap-2.5">
            <span className="inline-flex items-center gap-1">
              <KbdGroup>
                <Kbd>↑</Kbd>
                <Kbd>↓</Kbd>
              </KbdGroup>
              <span>{t("palette.dialog.navSelect")}</span>
            </span>
            <span className="inline-flex items-center gap-1">
              <Kbd>Enter</Kbd>
              <span>{t("palette.dialog.navRun")}</span>
            </span>
            <span className="inline-flex items-center gap-1">
              <Kbd>Esc</Kbd>
              <span>{t("palette.dialog.navClose")}</span>
            </span>
          </div>
          {openShortcut !== "" ? (
            <KbdGroup>
              {openShortcut.split("+").map((part) => (
                <Kbd key={part}>{part}</Kbd>
              ))}
            </KbdGroup>
          ) : null}
        </div>
      </Command>
    </CommandDialog>
  );
}
