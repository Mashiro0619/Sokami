// Unified `Ctrl+K` Command Palette mounted in `shell.overlay`.

import type { ProjectId, SessionId } from "@sokami/contracts";
import type { CommandDescriptor, CommandState } from "@sokami/desktop-commands";
import type { Translate } from "@sokami/desktop-i18n";
import type { Project } from "@sokami/host-projects/protocol";
import type { SessionSummary } from "@sokami/host-sessions/protocol";
import type { Source } from "@sokami/store";
import {
  Command,
  CommandEmpty,
  CommandGroup,
  CommandInput,
  CommandItem,
  CommandList,
  CommandSeparator,
  CommandShortcut,
} from "@sokami/ui-desktop/components/command";
import { Dialog, DialogContent, DialogDescription, DialogTitle } from "@sokami/ui-desktop/components/dialog";
import { Kbd } from "@sokami/ui-desktop/components/kbd";
import { Folder, MessageSquare, Terminal } from "lucide-react";
import { useEffect, useRef, useState, useSyncExternalStore } from "react";

export interface CommandPaletteProps {
  readonly t: Translate;
  readonly openSource: Source<boolean>;
  readonly openCommandSource: Source<CommandState>;
  readonly registrySource: Source<number>;
  readonly sessionsSource: Source<readonly SessionSummary[]>;
  readonly projectsSource: Source<readonly Project[]>;
  listCommands(): readonly CommandDescriptor[];
  onRunCommand(id: string): void;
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
  projectsSource,
  listCommands,
  onRunCommand,
  onOpenSession,
  onNewProjectSession,
  onClose,
}: CommandPaletteProps) {
  const open = useSyncExternalStore(openSource.subscribe, openSource.getSnapshot);
  const openCommand = useSyncExternalStore(openCommandSource.subscribe, openCommandSource.getSnapshot);
  // Subscribe to registry updates so newly registered commands and updated keybindings show immediately.
  useSyncExternalStore(registrySource.subscribe, registrySource.getSnapshot);
  const sessions = useSyncExternalStore(sessionsSource.subscribe, sessionsSource.getSnapshot);
  const projects = useSyncExternalStore(projectsSource.subscribe, projectsSource.getSnapshot);

  const [query, setQuery] = useState("");
  const composingRef = useRef(false);

  useEffect(() => {
    if (open) setQuery("");
  }, [open]);

  if (!open) return null;

  const commands = listCommands().filter((cmd) => cmd.id !== "palette.open" && !cmd.requiresArgs && cmd.enabled);
  const recentSessions = sessions.filter((s) => s.archivedAt === undefined && s.kind !== "subagent").slice(0, 12);
  const openShortcut = openCommand.keys[0] ?? "";

  const runSafely = (fn: () => void): void => {
    if (composingRef.current) return;
    onClose();
    fn();
  };

  return (
    <Dialog
      open={open}
      onOpenChange={(nextOpen) => {
        if (!nextOpen) onClose();
      }}
    >
      <DialogContent className="w-[min(640px,calc(100vw-2rem))] max-w-none gap-0 overflow-hidden p-0 sm:max-w-none">
        <DialogTitle className="sr-only">{t("palette.dialog.title")}</DialogTitle>
        <DialogDescription className="sr-only">{t("palette.dialog.placeholder")}</DialogDescription>

        <Command
          shouldFilter
          onCompositionStart={() => {
            composingRef.current = true;
          }}
          onCompositionEnd={() => {
            composingRef.current = false;
          }}
        >
          <CommandInput
            autoFocus
            value={query}
            onValueChange={setQuery}
            placeholder={t("palette.dialog.placeholder")}
          />
          <CommandList>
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
                      <Kbd className="text-[10px]">{cmd.keys[0]}</Kbd>
                    </CommandShortcut>
                  ) : null}
                </CommandItem>
              ))}
            </CommandGroup>

            {recentSessions.length > 0 ? (
              <>
                <CommandSeparator />
                <CommandGroup heading={t("palette.dialog.groupSessions")}>
                  {recentSessions.map((session) => (
                    <CommandItem
                      key={session.id}
                      value={`session ${session.title} ${(session.tags ?? []).join(" ")} ${session.id}`}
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

            {projects.length > 0 ? (
              <>
                <CommandSeparator />
                <CommandGroup heading={t("palette.dialog.groupProjects")}>
                  {projects.map((project) => (
                    <CommandItem
                      key={project.id}
                      value={`project ${project.name} ${project.path}`}
                      onSelect={() => runSafely(() => onNewProjectSession(project.id))}
                    >
                      <Folder className="size-3.5 text-muted-foreground" />
                      <span className="truncate">{project.name}</span>
                      <CommandShortcut className="max-w-44 truncate">{project.path}</CommandShortcut>
                    </CommandItem>
                  ))}
                </CommandGroup>
              </>
            ) : null}
          </CommandList>
          <div className="flex items-center justify-between border-t border-border bg-muted/20 px-3.5 py-2 text-[11px] text-muted-foreground">
            <span>{t("palette.dialog.footerHint")}</span>
            {openShortcut !== "" ? <Kbd className="text-[10px]">{openShortcut}</Kbd> : null}
          </div>
        </Command>
      </DialogContent>
    </Dialog>
  );
}
