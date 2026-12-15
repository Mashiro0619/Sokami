// Unified `Ctrl+K` Command Palette mounted in `shell.overlay`.

import type { ProjectId, SessionId } from "@sokami/contracts";
import type { CommandDescriptor, CommandState } from "@sokami/desktop-commands";
import type { Translate } from "@sokami/desktop-i18n";
import type { ModelChoice, ResolvedSelection } from "@sokami/desktop-models";
import type { CurrentState, Target } from "@sokami/desktop-sessions";
import type { SettingsPageMeta } from "@sokami/desktop-settings";
import type { SourceHook } from "@sokami/desktop-slots";
import type { ModelProvider, ReasoningLevel } from "@sokami/host-models/protocol";
import type { PermissionCapabilities, PermissionMode } from "@sokami/host-permissions/protocol";
import type { Project } from "@sokami/host-projects/protocol";
import type { SessionSummary } from "@sokami/host-sessions/protocol";
import { CommandDialog } from "@sokami/ui-desktop/components/command";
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
} from "lucide-react";
import { type ReactNode, useEffect, useMemo, useRef, useState } from "react";
import {
  COMMAND_ALIASES,
  FALLBACK_SEARCH_PREFIX,
  PERMISSION_ALIASES,
  type ResultGroup,
  SETTINGS_PAGE_ALIASES,
} from "../filter.ts";
import { type PaletteChoice, VirtualCommandList } from "./virtual-command-list.tsx";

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
  readonly usePermissions: SourceHook<Readonly<Record<string, PermissionCapabilities | null | undefined>>>;
  readonly useConnected: SourceHook<boolean>;
  listCommands(): readonly CommandDescriptor[];
  getSelection(target: Target): ResolvedSelection | null;
  onRunCommand(id: string): void;
  onOpenSettingsPage(page: string): void;
  onOpenSearch(initialQuery: string): void;
  onSelectModel(target: Target, choice: ModelChoice): void;
  onSetPermissionMode(sessionId: SessionId, mode: PermissionMode): void;
  onRenameSession(sessionId: SessionId): void;
  onToggleArchiveSession(sessionId: SessionId, archived: boolean): void;
  onExportSession(sessionId: SessionId): void;
  onOpenSession(sessionId: SessionId): void;
  onNewProjectSession(projectId: ProjectId): void;
  onClose(): void;
}

export function CommandPalette(props: CommandPaletteProps) {
  const open = props.useOpen();
  const [rendered, setRendered] = useState(open);
  const previousFocusRef = useRef<HTMLElement | null>(null);
  const actionExecutedRef = useRef(false);
  const wasOpenRef = useRef(false);

  useEffect(() => {
    if (open) {
      setRendered(true);
      wasOpenRef.current = true;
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

  if (!open && !rendered) return null;
  return (
    <CommandPaletteContent
      {...props}
      open={open}
      rendered={rendered}
      onRenderedChange={setRendered}
      onMarkActionExecuted={() => {
        actionExecutedRef.current = true;
      }}
    />
  );
}

function CommandPaletteContent({
  t,
  open,
  rendered,
  onRenderedChange,
  onMarkActionExecuted,
  useOpenCommand,
  useRegistry,
  useSessions,
  useCurrent,
  useProjects,
  useSettingsPages,
  useProviders,
  useConnected,
  usePermissions,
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
}: CommandPaletteProps & {
  readonly open: boolean;
  readonly rendered: boolean;
  onRenderedChange(value: boolean): void;
  onMarkActionExecuted(): void;
}) {
  const openCommand = useOpenCommand();
  // Subscribe to registry updates so newly registered commands and updated keybindings show immediately.
  useRegistry();
  const sessions = useSessions();
  const currentState = useCurrent();
  const projects = useProjects();
  const settingsPages = useSettingsPages();
  const providers = useProviders();
  const connected = useConnected();
  const permissionMap = usePermissions();

  const [query, setQuery] = useState("");

  useEffect(() => {
    if (open) setQuery("");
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
  const openShortcut = openCommand.keys[0] ?? "";

  const activeTarget = populated ? currentState.current : null;
  const activeSession =
    activeTarget?.kind === "session" ? sessions.find((s) => s.id === activeTarget.sessionId) : undefined;
  const activeSelection = activeTarget !== null ? getSelection(activeTarget) : null;
  const activeModel = activeSelection && "model" in activeSelection ? activeSelection.model : undefined;
  const activeModelId = activeModel?.id;
  const activeReasoning = activeSelection && "reasoning" in activeSelection ? activeSelection.reasoning : "off";
  const reasoningChoices: ReasoningLevel[] = activeModel?.reasoningLevels.length
    ? ["off", ...activeModel.reasoningLevels]
    : [];
  const hasSearchCommand = allRegisteredCommands.some((cmd) => cmd.id === "search.open");

  // The original title and workspace remain searchable without mounting invisible options.
  const allSessions = trimmedQuery !== "";
  const sessionChoices = useMemo<PaletteChoice[]>(() => {
    if (!populated) return [];
    const byProject = new Map(projects.map((project) => [project.id, project]));
    const choices: PaletteChoice[] = [];
    const duplicates = new Map<string, PaletteChoice>();
    const icon = <MessageSquare className="size-3.5 text-muted-foreground" aria-hidden="true" />;
    for (const session of sessions) {
      if (session.archivedAt !== undefined || session.kind === "subagent") continue;
      const project = session.projectId ? byProject.get(session.projectId) : session.removedProject;
      const title = session.title || t("palette.dialog.untitledSession");
      const source = project?.name ?? t("palette.dialog.standalone");
      const hint = session.worktree ? `${source} · ${session.worktree.branch}` : source;
      const item: PaletteChoice = {
        id: `session:${session.id}`,
        label: title,
        hint,
        icon,
        search:
          `${title} ${hint} ${session.worktree?.path ?? project?.path ?? ""} ${t("palette.dialog.kw.session")} ${(session.tags ?? []).join(" ")} ${session.id}`.toLowerCase(),
        ...(session.pinned ? { badge: t("palette.dialog.pinnedBadge") } : {}),
        run: () => onOpenSession(session.id),
      };
      const same = `${title}\0${hint}`;
      const previous = duplicates.get(same);
      if (previous) {
        previous.hint = `${hint} · ${previous.id.slice(-6)}`;
        item.hint = `${hint} · ${session.id.slice(-6)}`;
      } else duplicates.set(same, item);
      choices.push(item);
      if (!allSessions && choices.length === RECENT_SESSION_LIMIT) break;
    }
    return choices;
  }, [populated, allSessions, projects, sessions, t, onOpenSession]);
  const groups: ResultGroup<PaletteChoice>[] = [];
  if (populated) {
    groups.push({
      heading: t("palette.dialog.groupCommands"),
      choices: commands.map((cmd) => ({
        id: `command:${cmd.id}`,
        label: cmd.title,
        icon: commandIcon(cmd.id, cmd.category),
        search: `${cmd.title} ${cmd.id} ${cmd.keywords} ${COMMAND_ALIASES[cmd.id] ?? ""} ${shortcutLabel(cmd.keys.join(" "))}`,
        ...(cmd.keys[0] ? { shortcut: shortcutLabel(cmd.keys[0]) } : {}),
        run: () => onRunCommand(cmd.id),
      })),
    });
    if (activeSession && connected) {
      const archived = activeSession.archivedAt !== undefined;
      groups.push({
        heading: t("palette.dialog.groupSessionActions"),
        choices: [
          {
            id: "current:rename",
            label: t("palette.dialog.renameSession"),
            icon: <Pencil />,
            search: `${t("palette.dialog.kw.renameSession")} ${activeSession.title}`,
            run: () => onRenameSession(activeSession.id),
          },
          {
            id: "current:archive",
            label: t(archived ? "palette.dialog.unarchiveSession" : "palette.dialog.archiveSession"),
            icon: <Archive />,
            search: `${t("palette.dialog.kw.archiveSession")} ${activeSession.title}`,
            run: () => onToggleArchiveSession(activeSession.id, !archived),
          },
          {
            id: "current:export",
            label: t("palette.dialog.exportSession"),
            icon: <Download />,
            search: `${t("palette.dialog.kw.exportSession")} ${activeSession.title}`,
            run: () => onExportSession(activeSession.id),
          },
        ],
      });
    }
    groups.push({
      heading: t("palette.dialog.groupSessions"),
      choices: sessionChoices,
    });
    if (activeTarget && connected && activeSession?.executor == null) {
      groups.push({
        heading: t("palette.dialog.groupModels"),
        choices: providers.flatMap((provider) =>
          provider.models.map((model) => ({
            id: `model:${model.id}`,
            label: t("palette.dialog.switchModel", { name: model.name }),
            hint: provider.name,
            icon: <Cpu />,
            search: `${model.name} ${provider.name} ${model.modelId} ${model.id} ${t("palette.dialog.kw.model")}`,
            ...(model.id === activeModelId ? { badge: t("palette.dialog.currentBadge") } : {}),
            run: () => onSelectModel(activeTarget, { kind: "model", modelId: model.id }),
          })),
        ),
      });
      if (activeModel)
        groups.push({
          heading: t("palette.dialog.groupReasoning"),
          choices: reasoningChoices.map((level) => {
            const label = t(`palette.dialog.reasoning.${level}`);
            return {
              id: `reasoning:${level}`,
              label: t("palette.dialog.switchReasoning", { level: label }),
              icon: <Brain />,
              search: `${label} ${level} ${t("palette.dialog.kw.reasoning")}`,
              ...(level === activeReasoning ? { badge: t("palette.dialog.currentBadge") } : {}),
              run: () => onSelectModel(activeTarget, { kind: "reasoning", modelId: activeModel.id, reasoning: level }),
            };
          }),
        });
    }
    const permission = activeSession ? permissionMap[activeSession.id] : null;
    if (activeSession && connected && activeSession.executor == null && permission)
      groups.push({
        heading: t("palette.dialog.groupPermissions"),
        choices: permission.allowedModes.map((mode) => {
          const label = t(`palette.dialog.permission.${mode}`);
          return {
            id: `permission:${mode}`,
            label: t("palette.dialog.switchPermission", { mode: label }),
            icon: <Shield />,
            search: `${label} ${mode} ${t("palette.dialog.kw.permission")} ${PERMISSION_ALIASES[mode]}`,
            ...(mode === permission.mode ? { badge: t("palette.dialog.currentBadge") } : {}),
            run: () => onSetPermissionMode(activeSession.id, mode),
          };
        }),
      });
    groups.push({
      heading: t("palette.dialog.groupSettings"),
      choices: settingsPages.map((entry) => {
        const title = t(entry.meta.title);
        const kw = entry.meta.keywords ? t(entry.meta.keywords) : "";
        return {
          id: `settings:${entry.key}`,
          label: t("palette.dialog.settingsPrefix", { title }),
          icon: <Settings />,
          search: `${title} ${entry.key} ${kw} ${t("palette.dialog.kw.settings")} ${SETTINGS_PAGE_ALIASES[entry.key] ?? ""}`,
          run: () => onOpenSettingsPage(entry.key),
        };
      }),
    });
    groups.push({
      heading: t("palette.dialog.groupProjects"),
      choices: projects.map((project) => ({
        id: `project:${project.id}`,
        label: project.name,
        hint: project.path,
        icon: <Folder />,
        search: `${project.name} ${project.path} ${t("palette.dialog.kw.project")}`,
        run: () => onNewProjectSession(project.id),
      })),
    });
    if (trimmedQuery && hasSearchCommand)
      groups.push({
        heading: t("palette.dialog.groupSearch"),
        choices: [
          {
            id: "search-all",
            label: t("palette.dialog.searchAll", { query: trimmedQuery }),
            icon: <Search />,
            search: FALLBACK_SEARCH_PREFIX,
            run: () => onOpenSearch(trimmedQuery),
          },
        ],
      });
  }
  const runSafely = (fn: () => void): void => {
    onMarkActionExecuted();
    onClose();
    // Defer execution until after Dialog closes so commands that focus inputs or open another modal keep focus.
    setTimeout(fn, 0);
  };

  return (
    <CommandDialog
      open={open}
      topLevelOverlay
      onOpenChangeComplete={(nextOpen) => {
        if (!nextOpen) onRenderedChange(false);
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
      <VirtualCommandList groups={groups} query={query} onQuery={setQuery} onChoose={runSafely} t={t}>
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
      </VirtualCommandList>
    </CommandDialog>
  );
}
