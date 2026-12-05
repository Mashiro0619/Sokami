// The settings of the desktop plugin `shell`, and saving the sidebar / workbench layout state into them.

import type { Locale } from "@sokami/desktop-i18n";
import { businessCode, CONNECTION_CLOSED } from "@sokami/rpc";
import type { Source } from "@sokami/store";
import { z } from "zod";
import { ASIDE_WIDTH, BOTTOM_HEIGHT, type ShellViewStore, SIDEBAR_WIDTH, type TerminalDock } from "./view-store.ts";

declare module "@sokami/contracts" {
  interface SettingValues {
    "view.shell.sidebarWidth": number;
    "view.shell.sidebarCollapsed": boolean;
    "view.shell.asideWidth": number;
    "view.shell.asideOpen": boolean;
    "view.shell.bottomHeight": number;
    "view.shell.bottomOpen": boolean;
    "view.shell.terminalDock": TerminalDock;
    "view.shell.locale": Locale;
  }
}

/** The declarations of the sidebar & workbench layout keys. */
export const sidebarSettings = {
  width: {
    key: "view.shell.sidebarWidth",
    schema: z.number().int().min(SIDEBAR_WIDTH.min).max(SIDEBAR_WIDTH.max),
    default: SIDEBAR_WIDTH.initial,
  },
  collapsed: { key: "view.shell.sidebarCollapsed", schema: z.boolean(), default: false },
  asideWidth: {
    key: "view.shell.asideWidth",
    schema: z.number().int().min(ASIDE_WIDTH.min).max(ASIDE_WIDTH.max),
    default: ASIDE_WIDTH.initial,
  },
  asideOpen: { key: "view.shell.asideOpen", schema: z.boolean(), default: false },
  bottomHeight: {
    key: "view.shell.bottomHeight",
    schema: z.number().int().min(BOTTOM_HEIGHT.min).max(BOTTOM_HEIGHT.max),
    default: BOTTOM_HEIGHT.initial,
  },
  bottomOpen: { key: "view.shell.bottomOpen", schema: z.boolean(), default: false },
  terminalDock: { key: "view.shell.terminalDock", schema: z.enum(["bottom", "aside"]), default: "bottom" as const },
  locale: { key: "view.shell.locale", schema: z.enum(["zh-CN", "en-US"]), default: "zh-CN" as const },
} as const;

/** One saved value: its source in ctx.settings and how to write it. */
export interface SavedValue<T> {
  readonly key: string;
  /** `undefined` until the settings have been read. */
  readonly source: Source<T | undefined>;
  write(value: T): Promise<void>;
}

export interface PersistenceOptions {
  store: ShellViewStore;
  width: SavedValue<number>;
  collapsed: SavedValue<boolean>;
  asideWidth?: SavedValue<number>;
  asideOpen?: SavedValue<boolean>;
  bottomHeight?: SavedValue<number>;
  bottomOpen?: SavedValue<boolean>;
  terminalDock?: SavedValue<TerminalDock>;
  logWarn(message: string, fields: Record<string, unknown>): void;
}

/**
 * Applies each saved value once, when it first arrives, and from then on writes every change of the view store.
 * The view store leads while the application runs; the settings are only for the next start. Returns the undo.
 */
export function createSidebarPersistence(options: PersistenceOptions): () => void {
  const { store, width, collapsed, asideWidth, asideOpen, bottomHeight, bottomOpen, terminalDock, logWarn } = options;

  const save = <T>(saved: SavedValue<T>, value: T): void => {
    saved.write(value).catch((error: unknown) => {
      const code = businessCode(error);
      // Not connected: the next change of the same value writes again.
      if (code === CONNECTION_CLOSED) return;
      logWarn("sidebar state not saved", { key: saved.key, code: code ?? String(error) });
    });
  };

  /** Follows one field of the view store and its saved value; returns the undo. */
  const follow = <T>(saved: SavedValue<T>, read: () => T, apply: (value: T) => void): (() => void) => {
    let arrived = false;
    /** The user changed the field before the saved value arrived. */
    let touched = false;
    let applying = false;
    let last = read();

    const onSaved = (): void => {
      if (arrived) return;
      const value = saved.source.getSnapshot();
      if (value === undefined) return;
      arrived = true;
      if (touched) {
        save(saved, read());
        return;
      }
      applying = true;
      apply(value);
      applying = false;
      last = read();
    };
    const offStore = store.subscribe(() => {
      const value = read();
      if (Object.is(value, last)) return;
      last = value;
      if (applying) return;
      if (arrived) save(saved, value);
      else touched = true;
    });
    const offSaved = saved.source.subscribe(onSaved);
    onSaved();
    return () => {
      offStore();
      offSaved();
    };
  };

  const cleanups: (() => void)[] = [
    follow(
      width,
      () => store.getSnapshot().sidebarWidth,
      (value) => store.actions.setSidebarWidth(value),
    ),
    follow(
      collapsed,
      () => store.getSnapshot().sidebarCollapsed,
      (value) => store.actions.setSidebarCollapsed(value),
    ),
  ];
  if (asideWidth !== undefined) {
    cleanups.push(
      follow(
        asideWidth,
        () => store.getSnapshot().asideWidth,
        (value) => store.actions.setAsideWidth(value),
      ),
    );
  }
  if (asideOpen !== undefined) {
    cleanups.push(
      follow(
        asideOpen,
        () => store.getSnapshot().asideOpen,
        (value) => store.actions.setAsideOpen(value),
      ),
    );
  }
  if (bottomHeight !== undefined) {
    cleanups.push(
      follow(
        bottomHeight,
        () => store.getSnapshot().bottomHeight,
        (value) => store.actions.setBottomHeight(value),
      ),
    );
  }
  if (bottomOpen !== undefined) {
    cleanups.push(
      follow(
        bottomOpen,
        () => store.getSnapshot().bottomOpen,
        (value) => store.actions.setBottomOpen(value),
      ),
    );
  }
  if (terminalDock !== undefined) {
    cleanups.push(
      follow(
        terminalDock,
        () => store.getSnapshot().terminalDock,
        (value) => store.actions.setTerminalDock(value),
      ),
    );
  }

  return () => {
    for (const off of cleanups) off();
  };
}
