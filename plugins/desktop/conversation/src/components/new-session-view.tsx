// The upper part of the new-session view: the greeting and the project picker. The input area follows it.

import type { ProjectId } from "@sokami/contracts";
import type { Translate } from "@sokami/desktop-i18n";
import type { Project } from "@sokami/host-projects/protocol";
import { Button } from "@sokami/ui-desktop/components/button";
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
import { Details } from "@sokami/ui-desktop/composed/details";
import { RowError } from "@sokami/ui-desktop/composed/row-error";
import { ChevronDown, Folder, TriangleAlert } from "lucide-react";
import { useRef } from "react";
import type { ShownError } from "../errors.ts";

/** The value of "no project" in the menu's radio group; project ids never look like this. */
const NONE = "";

export interface NewSessionViewProps {
  projectId: ProjectId | null;
  /** The registered projects in the sidebar's order; empty until the list has been read. */
  projects: readonly Project[];
  connected: boolean;
  /** A folder is being picked or added. */
  adding: boolean;
  /** The failed "add project", until the menu is opened again. */
  error: ShownError | null;
  t: Translate;
  onPick(projectId: ProjectId | null): void;
  onAdd(): void;
  /** The menu was opened: the error of the last attempt has been seen. */
  onMenuOpen(): void;
}

/** The group stands a little above the middle; when the height runs out it moves up, and nothing scrolls. */
export function NewSessionView({
  projectId,
  projects,
  connected,
  adding,
  error,
  t,
  onPick,
  onAdd,
  onMenuOpen,
}: NewSessionViewProps) {
  const trigger = useRef<HTMLButtonElement>(null);
  // A chosen item acts once the menu has closed: a menu that is still closing would take the focus back
  // from whatever the action gives it to. The radio items close the menu themselves (`closeOnClick`): by
  // default a radio item leaves it open, and the choice would wait until the menu is dismissed otherwise.
  const chosen = useRef<(() => void) | null>(null);
  // A project was chosen: its action sends the focus to the input area, so the closing menu must not hand
  // it back to the picker afterwards. Stays set until the next opening.
  const handOver = useRef(false);
  const current = projectId === null ? undefined : projects.find((project) => project.id === projectId);
  const label =
    projectId === null ? t("conversation.new.noProject") : (current?.name ?? t("conversation.new.projectLabel"));

  return (
    <>
      <div className="min-h-6 flex-[2]" />
      <div className="flex shrink-0 flex-col items-center gap-3 px-6 pb-4">
        <h1 className="text-center text-2xl text-foreground">{t("conversation.new.greeting")}</h1>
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
          <DropdownMenuTrigger
            render={
              <Button
                ref={trigger}
                variant="ghost"
                className="max-w-full"
                aria-label={t("conversation.new.projectPicker", { name: label })}
              />
            }
          >
            <Folder />
            <span className="min-w-0 truncate">{label}</span>
            <ChevronDown />
          </DropdownMenuTrigger>
          <DropdownMenuContent
            align="center"
            className="max-h-80 w-auto max-w-80 min-w-56"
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
                      <span className="min-w-0 truncate">{project.name}</span>
                      <TriangleAlert aria-hidden="true" className="text-warning" />
                    </TooltipTrigger>
                    <TooltipContent side="right" className="break-all">
                      {t("conversation.new.folderMissing", { path: project.path })}
                    </TooltipContent>
                  </Tooltip>
                ) : (
                  <DropdownMenuRadioItem key={project.id} value={project.id} closeOnClick>
                    <span className="min-w-0 truncate">{project.name}</span>
                  </DropdownMenuRadioItem>
                ),
              )}
              <DropdownMenuRadioItem value={NONE} closeOnClick>
                {t("conversation.new.noProject")}
              </DropdownMenuRadioItem>
            </DropdownMenuRadioGroup>
            <DropdownMenuSeparator />
            <DropdownMenuItem
              disabled={!connected || adding}
              onClick={() => {
                chosen.current = onAdd;
              }}
            >
              {t("conversation.new.addProject")}
            </DropdownMenuItem>
          </DropdownMenuContent>
        </DropdownMenu>
        {error === null ? null : (
          <div className="flex max-w-full flex-col items-center">
            <RowError className="mt-0">{t(error.message)}</RowError>
            {error.details === null ? null : <Details className="mt-1" text={error.details} />}
          </div>
        )}
      </div>
    </>
  );
}
