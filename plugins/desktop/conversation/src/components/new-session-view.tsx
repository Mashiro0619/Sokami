// The new-session hero center (brand mark + interactive project greeting) and its attached composer context bar.

import type { ProjectId, SessionId } from "@sokami/contracts";
import type { Translate } from "@sokami/desktop-i18n";
import type { Project } from "@sokami/host-projects/protocol";
import type { SessionSummary } from "@sokami/host-sessions/protocol";
import { Button } from "@sokami/ui-desktop/components/button";
import { Details } from "@sokami/ui-desktop/composed/details";
import { RowError } from "@sokami/ui-desktop/composed/row-error";
import { SokamiLogo } from "@sokami/ui-desktop/composed/sokami-logo";
import {
  BookOpen,
  Box,
  ChevronDown,
  CircleAlert,
  FileText,
  FlaskConical,
  Folder,
  FolderOpen,
  FolderTree,
  GitCompareArrows,
  History,
  Laptop,
  ListTodo,
  MessageSquarePlus,
  Radio,
  Scale,
  Terminal,
} from "lucide-react";
import { type ReactNode, useMemo } from "react";
import type { ShownError } from "../errors.ts";
import { startPageTasks } from "../overview-helpers.ts";
import { ProjectPickerMenu } from "./project-picker.tsx";

export interface NewSessionViewProps {
  sessions: readonly SessionSummary[];
  setup: "provider" | "model" | null;
  attention: ReactNode;
  onSetupModel(): void;
  onOpenSession(id: SessionId): void;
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
  setup,
  sessions,
  attention,
  onSetupModel,
  onOpenSession,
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
  const { failed, running, recent } = useMemo(() => startPageTasks(sessions, projectId), [sessions, projectId]);
  const sessionButton = (session: SessionSummary, label: string, icon: ReactNode) => (
    <Button
      size="sm"
      variant="ghost"
      title={session.title}
      data-start-session={session.id}
      className="max-w-full min-w-0 justify-start gap-2 rounded-md px-2 font-normal"
      onClick={() => onOpenSession(session.id)}
    >
      {icon}
      <span className="shrink-0 text-xs text-muted-foreground">{label}</span>
      <span className="truncate text-sm">{session.title || t("conversation.header.untitled")}</span>
    </Button>
  );
  return (
    <div className="flex min-h-0 flex-1 flex-col items-center overflow-y-auto px-5 py-3">
      <div
        data-slot="new-session-start"
        className="my-auto flex w-full max-w-[640px] shrink-0 flex-col items-center gap-3"
      >
        <div className="flex max-w-full flex-wrap items-center justify-center gap-x-3 gap-y-2">
          <SokamiLogo className="h-5 w-auto shrink-0 text-foreground/80" />
          <h1 className="flex max-w-full flex-wrap items-baseline justify-center gap-x-1.5 text-center text-xl leading-snug font-medium tracking-tight text-foreground">
            {setup !== null ? (
              t("conversation.new.setup")
            ) : current === undefined ? (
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
                    <Button
                      ref={ref}
                      variant="link"
                      size="sm"
                      aria-label={t("conversation.new.projectPicker", { name: label })}
                      className="h-auto max-w-[min(280px,100%)] gap-1 rounded-sm px-0 py-0 text-xl font-medium"
                    >
                      <span className="truncate">{current.name}</span>
                      <ChevronDown aria-hidden="true" className="size-3.5 text-muted-foreground" />
                    </Button>
                  )}
                />
              </>
            )}
          </h1>
        </div>
        <div className="flex max-w-full flex-col items-center gap-1 empty:hidden">
          {attention}
          {failed
            ? sessionButton(
                failed,
                t(failed.lastTurn?.status === "failed" ? "conversation.new.failed" : "conversation.new.interrupted"),
                <CircleAlert aria-hidden="true" className="text-destructive" />,
              )
            : null}
          {running
            ? sessionButton(
                running,
                t("conversation.new.running"),
                <Radio aria-hidden="true" className="text-muted-foreground" />,
              )
            : null}
        </div>
        <div className="flex max-w-full flex-wrap items-center justify-center gap-2">
          {setup ? (
            <Button size="sm" disabled={!connected} onClick={onSetupModel}>
              <Box aria-hidden="true" />
              {t(setup === "provider" ? "conversation.new.addProvider" : "conversation.new.addModel")}
            </Button>
          ) : null}
          {current === undefined ? (
            <Button variant={setup ? "outline" : "default"} size="sm" disabled={!connected || adding} onClick={onAdd}>
              <FolderOpen aria-hidden="true" />
              {t("conversation.new.openProject")}
            </Button>
          ) : null}
          {!setup ? (
            <Button variant={current ? "default" : "outline"} size="sm" onClick={() => onPick(projectId)}>
              <MessageSquarePlus aria-hidden="true" />
              {t(current ? "conversation.new.task" : "conversation.new.standalone")}
            </Button>
          ) : null}
        </div>
        {recent
          ? sessionButton(
              recent,
              t("conversation.new.continue"),
              <History aria-hidden="true" className="text-muted-foreground" />,
            )
          : null}
        {!setup && onPickSuggestion !== undefined ? (
          <section
            aria-label={t("conversation.new.suggestionsLabel")}
            data-slot="new-session-suggestions"
            className="flex w-full min-w-0 flex-wrap items-center justify-center gap-x-1 gap-y-0.5"
          >
            {suggestions.map((entry) => {
              const Icon = entry.icon;
              return (
                <Button
                  key={entry.id}
                  type="button"
                  variant="ghost"
                  size="xs"
                  disabled={!connected}
                  className="h-7 gap-1.5 rounded-md px-2 text-xs font-normal text-muted-foreground hover:text-foreground"
                  onClick={() => onPickSuggestion(t(entry.promptKey))}
                >
                  <Icon aria-hidden="true" className="size-3.5" />
                  <span>{t(entry.labelKey)}</span>
                </Button>
              );
            })}
          </section>
        ) : null}
        {error === null ? null : (
          <div className="flex max-w-md flex-col items-center">
            <RowError className="mt-0">{t(error.message)}</RowError>
            {error.details === null ? null : <Details className="mt-1" text={error.details} />}
          </div>
        )}
      </div>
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
