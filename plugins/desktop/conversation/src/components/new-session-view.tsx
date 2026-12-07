// The new-session hero center (brand mark + interactive project greeting) and its attached composer context bar.

import type { ProjectId } from "@sokami/contracts";
import type { Translate } from "@sokami/desktop-i18n";
import type { Project } from "@sokami/host-projects/protocol";
import { Button } from "@sokami/ui-desktop/components/button";
import { Details } from "@sokami/ui-desktop/composed/details";
import { RowError } from "@sokami/ui-desktop/composed/row-error";
import { SokamiLogo } from "@sokami/ui-desktop/composed/sokami-logo";
import {
  BookOpen,
  ChevronDown,
  FileText,
  FlaskConical,
  Folder,
  FolderTree,
  GitCompareArrows,
  Laptop,
  ListTodo,
  Scale,
  Terminal,
} from "lucide-react";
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
  /** Fills the new-session composer with a starter suggestion prompt and focuses it. */
  onPickSuggestion?(prompt: string): void;
}

const PROJECT_SUGGESTIONS = [
  {
    id: "architecture",
    icon: FolderTree,
    labelKey: "conversation.new.suggest.project.architecture.label",
    promptKey: "conversation.new.suggest.project.architecture.prompt",
  },
  {
    id: "review",
    icon: GitCompareArrows,
    labelKey: "conversation.new.suggest.project.review.label",
    promptKey: "conversation.new.suggest.project.review.prompt",
  },
  {
    id: "tests",
    icon: FlaskConical,
    labelKey: "conversation.new.suggest.project.tests.label",
    promptKey: "conversation.new.suggest.project.tests.prompt",
  },
  {
    id: "plan",
    icon: ListTodo,
    labelKey: "conversation.new.suggest.project.plan.label",
    promptKey: "conversation.new.suggest.project.plan.prompt",
  },
] as const;

const GENERAL_SUGGESTIONS = [
  {
    id: "summarize",
    icon: FileText,
    labelKey: "conversation.new.suggest.general.summarize.label",
    promptKey: "conversation.new.suggest.general.summarize.prompt",
  },
  {
    id: "compare",
    icon: Scale,
    labelKey: "conversation.new.suggest.general.compare.label",
    promptKey: "conversation.new.suggest.general.compare.prompt",
  },
  {
    id: "script",
    icon: Terminal,
    labelKey: "conversation.new.suggest.general.script.label",
    promptKey: "conversation.new.suggest.general.script.prompt",
  },
  {
    id: "explain",
    icon: BookOpen,
    labelKey: "conversation.new.suggest.general.explain.label",
    promptKey: "conversation.new.suggest.general.explain.prompt",
  },
] as const;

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
  onPickSuggestion,
}: NewSessionViewProps) {
  const current = projectId === null ? undefined : projects.find((project) => project.id === projectId);
  const suggestions = current !== undefined ? PROJECT_SUGGESTIONS : GENERAL_SUGGESTIONS;

  return (
    <div className="flex min-h-0 flex-1 flex-col items-center justify-center gap-4 px-6 pb-8">
      <SokamiLogo className="h-7 w-auto text-foreground/95" />
      <h1 className="flex max-w-[680px] flex-wrap items-baseline justify-center gap-x-1.5 text-center text-[26px] leading-snug font-normal tracking-[-0.01em] text-foreground">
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
                  className="inline-flex max-w-[280px] cursor-pointer items-baseline truncate border-b border-dashed border-muted-foreground/50 pb-0.5 font-normal text-foreground transition-colors outline-none hover:border-foreground focus-visible:rounded-sm focus-visible:ring-2 focus-visible:ring-ring"
                >
                  <span className="truncate">{current.name}</span>
                </button>
              )}
            />
            <span>{t("conversation.new.greetingProjectSuffix")}</span>
          </>
        )}
      </h1>
      {onPickSuggestion !== undefined ? (
        <section
          aria-label={t("conversation.new.suggestionsLabel")}
          data-slot="new-session-suggestions"
          className="mt-1.5 flex w-full max-w-[720px] min-w-0 justify-start overflow-x-auto scroll-fade-x no-scrollbar px-1 py-1 sm:justify-center"
        >
          <div className="flex w-max items-center gap-2">
            {suggestions.map((entry) => {
              const Icon = entry.icon;
              return (
                <Button
                  key={entry.id}
                  type="button"
                  variant="secondary"
                  size="sm"
                  disabled={!connected}
                  className="h-8 shrink-0 gap-1.5 rounded-full bg-secondary/90 px-3.5 text-xs font-normal text-muted-foreground hover:bg-accent/70 hover:text-foreground dark:bg-secondary/55 dark:hover:bg-secondary"
                  onClick={() => onPickSuggestion(t(entry.promptKey))}
                >
                  <Icon
                    aria-hidden="true"
                    className="size-3.5 opacity-70 transition-opacity group-hover/button:opacity-100"
                  />
                  <span>{t(entry.labelKey)}</span>
                </Button>
              );
            })}
          </div>
        </section>
      ) : null}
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
            className="h-6 max-w-60 gap-1.5 rounded-md px-1.5 text-xs font-normal text-muted-foreground hover:bg-accent hover:text-foreground"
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
