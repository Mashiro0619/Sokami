// Desktop plugin `projects`: the project group of the sidebar and the client model of projects, ctx.projects.

import type { Context } from "@deepseek-ai/cordis";
import type { ProjectId } from "@sokami/contracts";
import { toast } from "@sokami/ui-desktop/components/sonner";
import { z } from "zod";
import { createProjectsCommands } from "./commands.ts";
import { ProjectsSection } from "./components/projects-section.tsx";
import { SECTION_CHILDREN, type SectionInjected } from "./entries.ts";
import { zhCN } from "./locales/zh-CN.ts";
import { createProjectsModel } from "./model.ts";
import { ProjectsService } from "./service.ts";
import { COLLAPSED_KEY, collapsedSchema, createCollapsedPersistence } from "./settings.ts";
import type {} from "./slots.ts";
import { createProjectsViewStore } from "./view-store.ts";

export type { ProjectsState, ProjectsStatus } from "./model.ts";
export type { ProjectsClient } from "./types.ts";

declare module "@deepseek-ai/cordis" {
  interface Context {
    projects: ProjectsService;
  }
}

export const name = "projects";
export const inject = ["host", "slots", "i18n", "commands", "native", "settings"];

export const Config = z.strictObject({});

/** Creates the model and the view store, provides the service, and registers the commands and the project group. */
export function apply(ctx: Context, _config: z.output<typeof Config>): void {
  const logger = ctx.logger;
  const host = ctx.host;
  const native = ctx.native;
  const settings = ctx.settings;
  const i18n = ctx.i18n;
  ctx.i18n.register("zh-CN", zhCN);

  const connected = (): boolean => host.connection.getSnapshot().state === "connected";
  const model = createProjectsModel({
    request: (method, params) => host.request(method, params),
    connected,
    pickFolder: () => native.dialog.pickFolder({ title: i18n.t("projects.add.dialogTitle") }),
    now: () => performance.now(),
    logWarn: (message, fields) => logger.warn(message, fields),
  });
  const store = createProjectsViewStore();
  const service = new ProjectsService(ctx, model, store);

  // Notifications first, then the read: nothing that happens in between is missed.
  host.onNotification("project/updated", ({ project }) => model.applyUpdated(project));
  host.onNotification("project/removed", ({ projectId }) => model.applyRemoved(projectId));
  host.onConnected(() => model.reload());
  ctx.effect(() => {
    const onFocus = (): void => model.reloadIfStale();
    window.addEventListener("focus", onFocus);
    return () => window.removeEventListener("focus", onFocus);
  });

  // What the view store knows about a project goes when the project does.
  ctx.effect(() => {
    let known = new Set<ProjectId>(model.list().map((project) => project.id));
    return model.listSource.subscribe(() => {
      const now = new Set<ProjectId>(model.list().map((project) => project.id));
      for (const id of known) if (!now.has(id)) store.actions.dropProject(id);
      known = now;
    });
  });

  settings.define(COLLAPSED_KEY, { schema: collapsedSchema, default: [] });
  ctx.effect(() =>
    createCollapsedPersistence({
      store,
      saved: settings.source(COLLAPSED_KEY),
      settingsStatus: settings.status,
      write: (ids) => settings.set(COLLAPSED_KEY, ids),
      registered: () =>
        model.stateSource.getSnapshot().status === "ready" ? model.list().map((project) => project.id) : null,
      logWarn: (message, fields) => logger.warn(message, fields),
    }),
  );

  const commands = createProjectsCommands({
    model,
    store,
    connected,
    pickAndAdd: () => service.pickAndAdd(),
    showInSidebar: (id, options) => service.showInSidebar(id, options),
    pickRelocation: (projectName) =>
      native.dialog.pickFolder({ title: i18n.t("projects.relocate.dialogTitle", { name: projectName }) }),
    showItemInFolder: (path) => native.shell.showItemInFolder(path),
    notifyExists: () => void toast(i18n.t("projects.add.exists")),
  });
  ctx.commands.register({
    id: "projects.add",
    title: "projects.command.add",
    enabled: commands.addEnabled,
    watch: [host.connection, model.stateSource],
    run: commands.add,
  });
  ctx.commands.register({
    id: "projects.rename",
    title: "projects.command.rename",
    keys: ["F2"],
    enabled: commands.renameEnabled,
    watch: [host.connection, store],
    run: commands.rename,
  });
  ctx.commands.register({
    id: "projects.reveal",
    title: "projects.command.reveal",
    enabled: commands.revealEnabled,
    watch: [model.listSource],
    requiresArgs: true,
    allowCustomKeybinding: false,
    run: commands.reveal,
  });
  ctx.commands.register({
    id: "projects.relocate",
    title: "projects.command.relocate",
    enabled: commands.connectedEnabled,
    watch: [host.connection],
    requiresArgs: true,
    allowCustomKeybinding: false,
    run: commands.relocate,
  });
  ctx.commands.register({
    id: "projects.remove",
    title: "projects.command.remove",
    enabled: commands.connectedEnabled,
    watch: [host.connection],
    requiresArgs: true,
    allowCustomKeybinding: false,
    run: commands.remove,
  });

  const newSessionCommand = ctx.commands.state("sessions.new");
  ctx.slots.register(
    {
      name: "workbench.sidebar.section",
      id: "projects",
      order: 10,
      children: SECTION_CHILDREN,
      store,
      inject: (): SectionInjected => ({
        sources: {
          projects: model.listSource,
          model: model.stateSource,
          connection: host.connection,
          newSessionCommand,
        },
        onNewSession: (projectId) => void ctx.commands.run("sessions.new", { projectId }),
        onAdd: () => void ctx.commands.run("projects.add"),
        onRename: (projectId) => void ctx.commands.run("projects.rename", { projectId }),
        onReveal: (projectId) => void ctx.commands.run("projects.reveal", { projectId }),
        onRelocate: (projectId) => void ctx.commands.run("projects.relocate", { projectId }),
        onRemove: (projectId) => void ctx.commands.run("projects.remove", { projectId }),
        onSubmitRename: commands.submitRename,
        onConfirmRemove: commands.confirmRemove,
        onRetry: () => void model.reload(),
        onDismissError: (target) => store.actions.clearRowError(target),
      }),
    },
    ProjectsSection,
  );
}
