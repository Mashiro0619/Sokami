// The new-session hero center (brand mark + interactive project greeting) and its attached composer context bar.

import type { ProjectId } from "@sokami/contracts";
import type { Translate } from "@sokami/desktop-i18n";
import type { Project } from "@sokami/host-projects/protocol";
import { Button } from "@sokami/ui-desktop/components/button";
import { Details } from "@sokami/ui-desktop/composed/details";
import { RowError } from "@sokami/ui-desktop/composed/row-error";
import { ChevronDown, Folder, Laptop, SquareTerminal } from "lucide-react";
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
    labelKey: "conversation.new.suggest.project.architecture.label",
    promptKey: "conversation.new.suggest.project.architecture.prompt",
  },
  {
    id: "review",
    labelKey: "conversation.new.suggest.project.review.label",
    promptKey: "conversation.new.suggest.project.review.prompt",
  },
  {
    id: "tests",
    labelKey: "conversation.new.suggest.project.tests.label",
    promptKey: "conversation.new.suggest.project.tests.prompt",
  },
  {
    id: "plan",
    labelKey: "conversation.new.suggest.project.plan.label",
    promptKey: "conversation.new.suggest.project.plan.prompt",
  },
] as const;

const GENERAL_SUGGESTIONS = [
  {
    id: "summarize",
    labelKey: "conversation.new.suggest.general.summarize.label",
    promptKey: "conversation.new.suggest.general.summarize.prompt",
  },
  {
    id: "compare",
    labelKey: "conversation.new.suggest.general.compare.label",
    promptKey: "conversation.new.suggest.general.compare.prompt",
  },
  {
    id: "script",
    labelKey: "conversation.new.suggest.general.script.label",
    promptKey: "conversation.new.suggest.general.script.prompt",
  },
  {
    id: "explain",
    labelKey: "conversation.new.suggest.general.explain.label",
    promptKey: "conversation.new.suggest.general.explain.prompt",
  },
] as const;

/** Minimal geometric emblem centered above the greeting. */
function BrandMark({ label }: { readonly label: string }) {
  return (
    <div className="flex flex-col items-center gap-2 select-none">
      <div
        aria-hidden="true"
        className="flex size-10 items-center justify-center rounded-2xl border border-border bg-card text-muted-foreground shadow-xs"
      >
        <SquareTerminal className="size-5" />
      </div>
      <span className="text-xs font-medium tracking-wider text-muted-foreground">{label}</span>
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
  onPickSuggestion,
}: NewSessionViewProps) {
  const current = projectId === null ? undefined : projects.find((project) => project.id === projectId);
  const suggestions = current !== undefined ? PROJECT_SUGGESTIONS : GENERAL_SUGGESTIONS;

  return (
    <div className="flex min-h-0 flex-1 flex-col items-center justify-center gap-3 px-6 pb-8">
      <BrandMark label={t("conversation.new.brand")} />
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
      {onPickSuggestion !== undefined ? (
        <section
          aria-label={t("conversation.new.suggestionsLabel")}
          data-slot="new-session-suggestions"
          className="mt-2 flex w-full max-w-[680px] min-w-0 justify-start overflow-x-auto scroll-fade-x no-scrollbar px-1 py-1 sm:justify-center"
        >
          <div className="flex w-max items-center gap-2">
            {suggestions.map((entry) => (
              <Button
                key={entry.id}
                type="button"
                variant="outline"
                size="sm"
                disabled={!connected}
                className="shrink-0 rounded-full text-xs font-normal text-muted-foreground hover:text-foreground"
                onClick={() => onPickSuggestion(t(entry.promptKey))}
              >
                {t(entry.labelKey)}
              </Button>
            ))}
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
