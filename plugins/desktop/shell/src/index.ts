// Desktop plugin `shell`: the window frame. Registers the root component and its views, and provides ctx.shell.

import { type Context, Service } from "@deepseek-ai/cordis";
import { createStore, type Source } from "@sokami/store";
import { z } from "zod";
import { LICENSE, PROJECT_URL } from "./about.ts";
import { TOGGLE_ASIDE, TOGGLE_BOTTOM, TOGGLE_SIDEBAR } from "./commands.ts";
import { AboutPage } from "./components/about-page.tsx";
import { ShellRoot } from "./components/root.tsx";
import { SidebarToggle } from "./components/sidebar-toggle.tsx";
import { Workbench } from "./components/workbench.tsx";
import { WorkbenchToggles } from "./components/workbench-toggles.tsx";
import {
  type AboutInjected,
  ROOT_CHILDREN,
  type RootInjected,
  SIDEBAR_TOGGLE_ID,
  type SidebarToggleInjected,
  WORKBENCH_CHILDREN,
  type WorkbenchInjected,
  type WorkbenchTogglesInjected,
} from "./entries.ts";
import { zhCN } from "./locales/zh-CN.ts";
import { createShellModel } from "./model.ts";
import { createRestartControl } from "./restart.ts";
import { createSidebarPersistence, sidebarSettings } from "./settings.ts";
import type {} from "./slots.ts";
import type { ShellService, ShellView, TerminalDock } from "./types.ts";
import { createShellViewStore } from "./view-store.ts";

export type { ShellService, ShellView, TerminalDock } from "./types.ts";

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
  readonly asideOpen: Source<boolean>;
  readonly bottomOpen: Source<boolean>;
  readonly terminalDock: Source<TerminalDock>;
  private readonly ops: {
    showView(view: ShellView): void;
    setAsideOpen(open: boolean): void;
    toggleAside(): void;
    setBottomOpen(open: boolean): void;
    toggleBottom(): void;
    setTerminalDock(dock: TerminalDock): void;
    registerAsideTerminalToggle(handler: () => void): () => void;
    setAsideTerminalActive(active: boolean): void;
  };

  constructor(
    ctx: Context,
    sources: {
      view: Source<ShellView>;
      sidebarVisible: Source<boolean>;
      asideOpen: Source<boolean>;
      bottomOpen: Source<boolean>;
      terminalDock: Source<TerminalDock>;
    },
    ops: Shell["ops"],
  ) {
    super(ctx, "shell");
    this.view = sources.view;
    this.sidebarVisible = sources.sidebarVisible;
    this.asideOpen = sources.asideOpen;
    this.bottomOpen = sources.bottomOpen;
    this.terminalDock = sources.terminalDock;
    this.ops = ops;
  }

  showView(view: ShellView): void {
    this.ops.showView(view);
  }

  setAsideOpen(open: boolean): void {
    this.ops.setAsideOpen(open);
  }

  toggleAside(): void {
    this.ops.toggleAside();
  }

  setBottomOpen(open: boolean): void {
    this.ops.setBottomOpen(open);
  }

  toggleBottom(): void {
    this.ops.toggleBottom();
  }

  setTerminalDock(dock: TerminalDock): void {
    this.ops.setTerminalDock(dock);
  }

  registerAsideTerminalToggle(handler: () => void): () => void {
    return this.ops.registerAsideTerminalToggle(handler);
  }

  setAsideTerminalActive(active: boolean): void {
    this.ops.setAsideTerminalActive(active);
  }
}

function presenceSource<T>(entries: Source<readonly T[]>): { source: Source<boolean>; dispose(): void } {
  const store = createStore(entries.getSnapshot().length > 0);
  const dispose = entries.subscribe(() => store.set(entries.getSnapshot().length > 0));
  return { source: store, dispose };
}

/** Creates the state, provides the service, and registers the commands and the components. */
export function apply(ctx: Context, _config: z.output<typeof Config>): void {
  const logger = ctx.logger;
  const host = ctx.host;
  const native = ctx.native;
  ctx.i18n.register("zh-CN", zhCN);

  const store = createShellViewStore();
  const narrow = createStore(false);
  const asideOverlay = createStore(false);
  ctx.effect(() => {
    const wide = window.matchMedia(WIDE_QUERY);
    const sync = (): void => {
      const isNarrow = !wide.matches;
      narrow.set(isNarrow);
      if (isNarrow) asideOverlay.set(true);
    };
    sync();
    wide.addEventListener("change", sync);
    return () => wide.removeEventListener("change", sync);
  });
  const model = createShellModel({ narrow, asideOverlay, store });
  ctx.effect(() => () => model.dispose());

  const asidePresence = presenceSource(ctx.slots.entries("workbench.aside"));
  const bottomPresence = presenceSource(ctx.slots.entries("workbench.bottom"));
  ctx.effect(() => () => {
    asidePresence.dispose();
    bottomPresence.dispose();
  });

  /** What had the focus in the workbench when another view took its place. */
  let focusBeforeLeaving: Element | null = null;
  const showView = (view: ShellView): void => {
    if (model.view.getSnapshot() === "workbench" && view !== "workbench") focusBeforeLeaving = document.activeElement;
    model.showView(view);
  };
  const onWorkbenchShown = (): void => {
    const target = focusBeforeLeaving;
    focusBeforeLeaving = null;
    if (target instanceof HTMLElement && target !== document.body && target.isConnected) target.focus();
    else document.getElementById(SIDEBAR_TOGGLE_ID)?.focus();
  };
  let asideTerminalToggle: (() => void) | null = null;
  const asideTerminalActive = createStore(false);

  new Shell(
    ctx,
    {
      view: model.view,
      sidebarVisible: model.sidebarVisible,
      asideOpen: model.asideOpen,
      bottomOpen: model.bottomOpen,
      terminalDock: model.terminalDock,
    },
    {
      showView,
      setAsideOpen: (open) => model.setAsideOpen(open),
      toggleAside: () => model.toggleAside(),
      setBottomOpen: (open) => model.setBottomOpen(open),
      toggleBottom: () => model.toggleBottom(),
      setTerminalDock: (dock) => model.setTerminalDock(dock),
      registerAsideTerminalToggle: (handler) => {
        asideTerminalToggle = handler;
        return () => {
          if (asideTerminalToggle === handler) asideTerminalToggle = null;
        };
      },
      setAsideTerminalActive: (active) => {
        asideTerminalActive.set(active);
      },
    },
  );

  ctx.commands.register({
    id: TOGGLE_SIDEBAR,
    title: "shell.command.toggleSidebar",
    keys: ["Ctrl+B"],
    enabled: () => model.view.getSnapshot() === "workbench",
    watch: [model.view],
    run: () => model.toggleSidebar(),
  });
  ctx.commands.register({
    id: TOGGLE_ASIDE,
    title: "shell.command.toggleAside",
    keys: ["Ctrl+Shift+B"],
    enabled: () => model.view.getSnapshot() === "workbench" && asidePresence.source.getSnapshot(),
    watch: [model.view, asidePresence.source],
    run: () => model.toggleAside(),
  });
  ctx.commands.register({
    id: TOGGLE_BOTTOM,
    title: "shell.command.toggleBottom",
    keys: ["Ctrl+`"],
    enabled: () => {
      if (model.view.getSnapshot() !== "workbench") return false;
      return model.terminalDock.getSnapshot() === "aside"
        ? asidePresence.source.getSnapshot()
        : bottomPresence.source.getSnapshot();
    },
    watch: [model.view, model.terminalDock, bottomPresence.source, asidePresence.source],
    run: () => {
      if (model.terminalDock.getSnapshot() === "aside") {
        if (asideTerminalToggle !== null) asideTerminalToggle();
        else model.toggleAside();
        return;
      }
      model.toggleBottom();
    },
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
        stageArtifact: (request) => native.artifacts.stage(request),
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
        sources: {
          hasAside: asidePresence.source,
          hasBottom: bottomPresence.source,
        },
        onSidebarResize: (width) => store.actions.setSidebarWidth(width),
        onAsideResize: (width) => store.actions.setAsideWidth(width),
        onBottomResize: (height) => store.actions.setBottomHeight(height),
        onAsideOverlayChange: (overlay) => asideOverlay.set(overlay),
        dismissSidebar: model.dismissSidebar,
        closeAside: model.closeAside,
        closeBottom: model.closeBottom,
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

  const asideCommand = ctx.commands.state(TOGGLE_ASIDE);
  const bottomCommand = ctx.commands.state(TOGGLE_BOTTOM);
  ctx.slots.register(
    {
      name: "workbench.main.actions",
      id: "workbench-toggles",
      order: 50,
      store,
      inject: (): WorkbenchTogglesInjected => ({
        sources: {
          asideCommand,
          bottomCommand,
          asideOpen: model.asideOpen,
          hasAside: asidePresence.source,
          hasBottom: bottomPresence.source,
          asideTerminalActive,
        },
        onToggleAside: () => void ctx.commands.run(TOGGLE_ASIDE),
        onToggleBottom: () => void ctx.commands.run(TOGGLE_BOTTOM),
      }),
    },
    WorkbenchToggles,
  );

  ctx.slots.register(
    {
      name: "settings.page",
      key: "about",
      order: 99,
      meta: { title: "shell.about.title", icon: "Info", keywords: "shell.about.keywords" },
      store,
      inject: (): AboutInjected => ({
        appVersion: native.appVersion,
        license: LICENSE,
        projectUrl: PROJECT_URL,
        onOpenFolder: (which) => {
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
      if (loaded) store.actions.setPaths(paths);
    },
    (error: unknown) => logger.error("native paths failed", { error }),
  );

  ctx.plugin({
    name,
    inject: ["settings"],
    apply(child: Context): void {
      try {
        const settings = child.settings;
        const { width, collapsed, asideWidth, asideOpen, bottomHeight, bottomOpen, terminalDock } = sidebarSettings;
        settings.define(width.key, { schema: width.schema, default: width.default });
        settings.define(collapsed.key, { schema: collapsed.schema, default: collapsed.default });
        settings.define(asideWidth.key, { schema: asideWidth.schema, default: asideWidth.default });
        settings.define(asideOpen.key, { schema: asideOpen.schema, default: asideOpen.default });
        settings.define(bottomHeight.key, { schema: bottomHeight.schema, default: bottomHeight.default });
        settings.define(bottomOpen.key, { schema: bottomOpen.schema, default: bottomOpen.default });
        settings.define(terminalDock.key, { schema: terminalDock.schema, default: terminalDock.default });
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
          asideWidth: {
            key: asideWidth.key,
            source: settings.source(asideWidth.key),
            write: (value) => settings.set(asideWidth.key, value),
          },
          asideOpen: {
            key: asideOpen.key,
            source: settings.source(asideOpen.key),
            write: (value) => settings.set(asideOpen.key, value),
          },
          bottomHeight: {
            key: bottomHeight.key,
            source: settings.source(bottomHeight.key),
            write: (value) => settings.set(bottomHeight.key, value),
          },
          bottomOpen: {
            key: bottomOpen.key,
            source: settings.source(bottomOpen.key),
            write: (value) => settings.set(bottomOpen.key, value),
          },
          terminalDock: {
            key: terminalDock.key,
            source: settings.source(terminalDock.key),
            write: (value) => settings.set(terminalDock.key, value),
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
