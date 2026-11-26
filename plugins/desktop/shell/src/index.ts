// Desktop plugin `shell`: the window frame. Registers the root component and its views, and provides ctx.shell.

import { type Context, Service } from "@deepseek-ai/cordis";
import { createStore, type Source } from "@sokami/store";
import { z } from "zod";
import { LICENSE, PROJECT_URL } from "./about.ts";
import { TOGGLE_SIDEBAR } from "./commands.ts";
import { AboutPage } from "./components/about-page.tsx";
import { ShellRoot } from "./components/root.tsx";
import { SidebarToggle } from "./components/sidebar-toggle.tsx";
import { Workbench } from "./components/workbench.tsx";
import {
  type AboutInjected,
  ROOT_CHILDREN,
  type RootInjected,
  SIDEBAR_TOGGLE_ID,
  type SidebarToggleInjected,
  WORKBENCH_CHILDREN,
  type WorkbenchInjected,
} from "./entries.ts";
import { zhCN } from "./locales/zh-CN.ts";
import { createShellModel } from "./model.ts";
import { createRestartControl } from "./restart.ts";
import { createSidebarPersistence, sidebarSettings } from "./settings.ts";
import type {} from "./slots.ts";
import type { ShellService, ShellView } from "./types.ts";
import { createShellViewStore } from "./view-store.ts";

export type { ShellService, ShellView } from "./types.ts";

declare module "@deepseek-ai/cordis" {
  interface Context {
    shell: ShellService;
  }
}

export const name = "shell";
export const inject = ["slots", "i18n", "commands", "host", "native"];

export const Config = z.strictObject({});

/** The window is narrow below this width: the sidebar no longer takes part in the layout. */
const WIDE_QUERY = "(min-width: 900px)";

class Shell extends Service implements ShellService {
  readonly view: Source<ShellView>;
  readonly sidebarVisible: Source<boolean>;
  private readonly switchView: (view: ShellView) => void;

  constructor(
    ctx: Context,
    view: Source<ShellView>,
    sidebarVisible: Source<boolean>,
    switchView: (view: ShellView) => void,
  ) {
    super(ctx, "shell");
    this.view = view;
    this.sidebarVisible = sidebarVisible;
    this.switchView = switchView;
  }

  showView(view: ShellView): void {
    this.switchView(view);
  }
}

/** Creates the state, provides the service, and registers the command and the components. */
export function apply(ctx: Context, _config: z.output<typeof Config>): void {
  const logger = ctx.logger;
  const host = ctx.host;
  const native = ctx.native;
  ctx.i18n.register("zh-CN", zhCN);

  const store = createShellViewStore();
  const narrow = createStore(false);
  ctx.effect(() => {
    const wide = window.matchMedia(WIDE_QUERY);
    const sync = (): void => narrow.set(!wide.matches);
    sync();
    wide.addEventListener("change", sync);
    return () => wide.removeEventListener("change", sync);
  });
  const model = createShellModel({ narrow, store });
  ctx.effect(() => () => model.dispose());

  /** What had the focus in the workbench when another view took its place. */
  let focusBeforeLeaving: Element | null = null;
  const showView = (view: ShellView): void => {
    if (model.view.getSnapshot() === "workbench" && view !== "workbench") focusBeforeLeaving = document.activeElement;
    model.showView(view);
  };
  const onWorkbenchShown = (): void => {
    const target = focusBeforeLeaving;
    focusBeforeLeaving = null;
    // The body is what "nothing has the focus" looks like: giving it back would leave the keyboard nowhere.
    if (target instanceof HTMLElement && target !== document.body && target.isConnected) target.focus();
    else document.getElementById(SIDEBAR_TOGGLE_ID)?.focus();
  };
  new Shell(ctx, model.view, model.sidebarVisible, showView);

  ctx.commands.register({
    id: TOGGLE_SIDEBAR,
    title: "shell.command.toggleSidebar",
    keys: ["Ctrl+B"],
    enabled: () => model.view.getSnapshot() === "workbench",
    watch: [model.view],
    run: () => model.toggleSidebar(),
  });

  // An Esc no control has handled closes the sidebar overlay. On the document: after the controls' own handlers,
  // before the dispatch of commands on the window, and also when the focus is on the body.
  ctx.effect(() => {
    const onKeyDown = (event: KeyboardEvent): void => {
      if (event.key !== "Escape" || event.defaultPrevented || event.isComposing) return;
      if (!narrow.getSnapshot() || !store.getSnapshot().overlayOpen) return;
      event.preventDefault();
      store.actions.setOverlayOpen(false);
    };
    document.addEventListener("keydown", onKeyDown);
    return () => document.removeEventListener("keydown", onKeyDown);
  });

  const restart = createRestartControl({
    store,
    connection: host.connection,
    restart: () => host.restart(),
    logError: (message, fields) => logger.error(message, fields),
  });
  ctx.effect(() => () => restart.dispose());

  ctx.slots.register(
    {
      name: "root",
      children: ROOT_CHILDREN,
      store,
      inject: (): RootInjected => ({
        sources: { view: model.view, narrow, connection: host.connection },
        onRestart: restart.request,
        onReload: () => location.reload(),
        onWorkbenchShown,
      }),
    },
    ShellRoot,
  );
  ctx.slots.register(
    {
      name: "shell.view",
      key: "workbench",
      children: WORKBENCH_CHILDREN,
      store,
      inject: (): WorkbenchInjected => ({
        onSidebarResize: (width) => store.actions.setSidebarWidth(width),
        dismissSidebar: model.dismissSidebar,
      }),
    },
    Workbench,
  );
  const toggle = ctx.commands.state(TOGGLE_SIDEBAR);
  ctx.slots.register(
    {
      name: "shell.titlebar.start",
      id: "sidebar-toggle",
      order: 10,
      store,
      inject: (): SidebarToggleInjected => ({
        sources: { toggle },
        onToggle: () => void ctx.commands.run(TOGGLE_SIDEBAR),
      }),
    },
    SidebarToggle,
  );

  ctx.slots.register(
    {
      name: "settings.page",
      key: "about",
      order: 30,
      meta: { title: "shell.about.title", icon: "Info" },
      store,
      inject: (): AboutInjected => ({
        appVersion: native.appVersion,
        license: LICENSE,
        projectUrl: PROJECT_URL,
        onOpenFolder: (which) => {
          // A rejection is a defect in the code; there are no words for it in the interface.
          native.shell
            .openFolder(which)
            .catch((error: unknown) => logger.error("open folder failed", { which, error }));
        },
        onPickHomeFolder: () => native.dialog.pickFolder({ title: ctx.i18n.t("shell.about.pickHomeTitle") }),
        onInspectHomeTarget: (target) => native.storage.inspectTarget(target),
        onChangeHome: (options) => native.storage.changeHome(options),
        onOpenProject: () =>
          PROJECT_URL === null
            ? Promise.reject(new Error("no project address"))
            : native.shell.openExternal(PROJECT_URL),
      }),
    },
    AboutPage,
  );

  let loaded = true;
  ctx.effect(() => () => {
    loaded = false;
  });
  native.paths().then(
    (paths) => {
      // A result that arrives after the plugin was unloaded is dropped.
      if (loaded) store.actions.setPaths(paths);
    },
    (error: unknown) => logger.error("native paths failed", { error }),
  );

  // The saving of the sidebar's state needs ctx.settings, and the desktop `settings` needs ctx.shell: a child
  // plugin of the same name waits for `settings` without holding `shell` back. Its failure is not part of the
  // verdict of assembly, so it is caught here: the sidebar works, it is just not saved in this run.
  ctx.plugin({
    name,
    inject: ["settings"],
    apply(child: Context): void {
      try {
        const settings = child.settings;
        const { width, collapsed } = sidebarSettings;
        settings.define(width.key, { schema: width.schema, default: width.default });
        settings.define(collapsed.key, { schema: collapsed.schema, default: collapsed.default });
        const undo = createSidebarPersistence({
          store,
          width: {
            key: width.key,
            source: settings.source(width.key),
            write: (value) => settings.set(width.key, value),
          },
          collapsed: {
            key: collapsed.key,
            source: settings.source(collapsed.key),
            write: (value) => settings.set(collapsed.key, value),
          },
          logWarn: (message, fields) => logger.warn(message, fields),
        });
        child.effect(() => undo);
      } catch (error) {
        logger.error("sidebar state persistence disabled", { error });
      }
    },
  });
}
