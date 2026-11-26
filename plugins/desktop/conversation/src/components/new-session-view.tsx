// The new-session hero center (brand mark + interactive project greeting) and its attached composer context bar.

import type { ProjectId } from "@sokami/contracts";
import type { Translate } from "@sokami/desktop-i18n";
import type { Project } from "@sokami/host-projects/protocol";
import { Button } from "@sokami/ui-desktop/components/button";
import { Details } from "@sokami/ui-desktop/composed/details";
import { RowError } from "@sokami/ui-desktop/composed/row-error";
import { ChevronDown, Folder, Laptop } from "lucide-react";
import type { ShownError } from "../errors.ts";
import { ProjectPickerMenu } from "./project-picker.tsx";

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

/** Minimal geometric emblem centered above the greeting. */
function BrandMark() {
  return (
    <div
      aria-hidden="true"
      className="flex size-10 items-center justify-center rounded-2xl border border-border/80 bg-card/70 text-muted-foreground shadow-xs"
    >
      <svg
        aria-hidden="true"
        viewBox="0 0 24 24"
        fill="none"
        className="size-5"
        stroke="currentColor"
        strokeWidth="1.75"
      >
        <path d="M8 9l3 3-3 3" strokeLinecap="round" strokeLinejoin="round" />
        <path d="M13 15h3" strokeLinecap="round" />
        <rect x="3" y="4" width="18" height="16" rx="4" />
      </svg>
    </div>
  );
}

/** Centered hero area above the bottom-anchored two-layer composer dock. */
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
  const current = projectId === null ? undefined : projects.find((project) => project.id === projectId);

  return (
    <div className="flex min-h-0 flex-1 flex-col items-center justify-center gap-4 px-6 pb-8">
      <BrandMark />
      <h1 className="flex max-w-[680px] flex-wrap items-baseline justify-center gap-x-1.5 text-center text-2xl font-medium tracking-tight text-foreground">
        {current === undefined ? (
          t("conversation.new.greeting")
        ) : (
          <>
            <span>{t("conversation.new.greetingProjectPrefix")}</span>
            <ProjectPickerMenu
              projectId={projectId}
              projects={projects}
              connected={connected}
              adding={adding}
              side="bottom"
              align="center"
              t={t}
              onPick={onPick}
              onAdd={onAdd}
              onMenuOpen={onMenuOpen}
              renderTrigger={(ref, label) => (
                <button
                  ref={ref}
                  type="button"
                  aria-label={t("conversation.new.projectPicker", { name: label })}
                  className="inline-flex max-w-[280px] cursor-pointer items-baseline truncate border-b border-dashed border-muted-foreground/50 pb-0.5 text-foreground transition-colors outline-none hover:border-foreground focus-visible:rounded-sm focus-visible:ring-2 focus-visible:ring-ring"
                >
                  <span className="truncate">{current.name}</span>
                </button>
              )}
            />
            <span>{t("conversation.new.greetingProjectSuffix")}</span>
          </>
        )}
      </h1>
      {error === null ? null : (
        <div className="flex max-w-md flex-col items-center">
          <RowError className="mt-0">{t(error.message)}</RowError>
          {error.details === null ? null : <Details className="mt-1" text={error.details} />}
        </div>
      )}
    </div>
  );
}

export interface NewSessionContextBarProps {
  projectId: ProjectId | null;
  projects: readonly Project[];
  connected: boolean;
  adding: boolean;
  t: Translate;
  onPick(projectId: ProjectId | null): void;
  onAdd(): void;
  onMenuOpen(): void;
}

/** Attached top context strip for the new-session composer: local environment and project selector. */
export function NewSessionContextBar({
  projectId,
  projects,
  connected,
  adding,
  t,
  onPick,
  onAdd,
  onMenuOpen,
}: NewSessionContextBarProps) {
  return (
    <>
      <span className="inline-flex h-6 items-center gap-1.5 px-1.5 text-xs text-muted-foreground select-none">
        <Laptop aria-hidden="true" className="size-3.5 shrink-0" />
        <span>{t("conversation.new.local")}</span>
      </span>
      <ProjectPickerMenu
        projectId={projectId}
        projects={projects}
        connected={connected}
        adding={adding}
        side="top"
        align="start"
        t={t}
        onPick={onPick}
        onAdd={onAdd}
        onMenuOpen={onMenuOpen}
        renderTrigger={(ref, label) => (
          <Button
            ref={ref}
            variant="ghost"
            size="xs"
            aria-label={t("conversation.new.projectPicker", { name: label })}
            className="h-6 max-w-60 gap-1.5 rounded-md px-1.5 text-xs font-normal text-muted-foreground hover:bg-background/70 hover:text-foreground"
          >
            <Folder aria-hidden="true" className="size-3.5 shrink-0" />
            <span className="min-w-0 truncate">{label}</span>
            <ChevronDown aria-hidden="true" className="size-3 shrink-0 opacity-70" />
          </Button>
        )}
      />
    </>
  );
}
