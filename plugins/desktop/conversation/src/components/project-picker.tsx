// The project picker menu used in the new-session hero greeting and in the attached composer context strip.

import type { ProjectId } from "@sokami/contracts";
import type { Translate } from "@sokami/desktop-i18n";
import type { Project } from "@sokami/host-projects/protocol";
import {
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuItem,
  DropdownMenuRadioGroup,
  DropdownMenuRadioItem,
  DropdownMenuSeparator,
  DropdownMenuTrigger,
} from "@sokami/ui-desktop/components/dropdown-menu";
import { Tooltip, TooltipContent, TooltipTrigger } from "@sokami/ui-desktop/components/tooltip";
import { Folder, MessageSquare, Plus, TriangleAlert } from "lucide-react";
import { type ReactElement, type RefObject, useRef } from "react";

/** The value of "no project" in the menu's radio group; project ids never look like this. */
const NONE = "";

export interface ProjectPickerMenuProps {
  projectId: ProjectId | null;
  projects: readonly Project[];
  connected: boolean;
  adding: boolean;
  align?: "start" | "center" | "end";
  side?: "top" | "bottom";
  t: Translate;
  onPick(projectId: ProjectId | null): void;
  onAdd(): void;
  onMenuOpen(): void;
  /** Renders the trigger element; receives a ref for focus restoration. */
  renderTrigger(ref: RefObject<HTMLButtonElement | null>, label: string): ReactElement;
}

/** Handles menu focus handoff cleanly: choosing a project moves focus to the composer; dismissing returns to trigger. */
export function ProjectPickerMenu({
  projectId,
  projects,
  connected,
  adding,
  align = "start",
  side = "top",
  t,
  onPick,
  onAdd,
  onMenuOpen,
  renderTrigger,
}: ProjectPickerMenuProps) {
  const trigger = useRef<HTMLButtonElement>(null);
  const chosen = useRef<(() => void) | null>(null);
  const handOver = useRef(false);
  const current = projectId === null ? undefined : projects.find((project) => project.id === projectId);
  const label =
    projectId === null ? t("conversation.new.noProject") : (current?.name ?? t("conversation.new.projectLabel"));

  return (
    <DropdownMenu
      onOpenChange={(open) => {
        if (!open) return;
        handOver.current = false;
        onMenuOpen();
      }}
      onOpenChangeComplete={(open) => {
        if (open) return;
        const action = chosen.current;
        chosen.current = null;
        action?.();
      }}
    >
      <DropdownMenuTrigger render={renderTrigger(trigger, label)} />
      <DropdownMenuContent
        side={side}
        align={align}
        className="max-h-80 w-auto max-w-80 min-w-52"
        finalFocus={() => (handOver.current ? false : trigger.current)}
      >
        <DropdownMenuRadioGroup
          value={projectId ?? NONE}
          onValueChange={(value: string) => {
            const next = projects.find((project) => project.id === value)?.id ?? null;
            handOver.current = true;
            chosen.current = () => onPick(next);
          }}
        >
          {projects.map((project) =>
            project.folderStatus === "missing" ? (
              <Tooltip key={project.id}>
                <TooltipTrigger render={<DropdownMenuRadioItem value={project.id} closeOnClick />}>
                  <Folder aria-hidden="true" className="size-3.5 shrink-0 text-muted-foreground" />
                  <span className="min-w-0 truncate">{project.name}</span>
                  <TriangleAlert aria-hidden="true" className="text-warning" />
                </TooltipTrigger>
                <TooltipContent side="right" className="break-all">
                  {t("conversation.new.folderMissing", { path: project.path })}
                </TooltipContent>
              </Tooltip>
            ) : (
              <DropdownMenuRadioItem key={project.id} value={project.id} closeOnClick>
                <Folder aria-hidden="true" className="size-3.5 shrink-0 text-muted-foreground" />
                <span className="min-w-0 truncate">{project.name}</span>
              </DropdownMenuRadioItem>
            ),
          )}
          <DropdownMenuRadioItem value={NONE} closeOnClick>
            <MessageSquare aria-hidden="true" className="size-3.5 shrink-0 text-muted-foreground" />
            <span>{t("conversation.new.noProject")}</span>
          </DropdownMenuRadioItem>
        </DropdownMenuRadioGroup>
        <DropdownMenuSeparator />
        <DropdownMenuItem
          disabled={!connected || adding}
          onClick={() => {
            chosen.current = onAdd;
          }}
        >
          <Plus aria-hidden="true" className="size-3.5" />
          {t("conversation.new.addProject")}
        </DropdownMenuItem>
      </DropdownMenuContent>
    </DropdownMenu>
  );
}
