// The two settings of the desktop plugin `shell`, and the saving of the sidebar's state into them.

import { businessCode, CONNECTION_CLOSED } from "@sokami/rpc";
import type { Source } from "@sokami/store";
import { z } from "zod";
import { type ShellViewStore, SIDEBAR_WIDTH } from "./view-store.ts";

declare module "@sokami/contracts" {
  interface SettingValues {
    "view.shell.sidebarWidth": number;
    "view.shell.sidebarCollapsed": boolean;
  }
}

/** The declarations of the two keys. */
export const sidebarSettings = {
  width: {
    key: "view.shell.sidebarWidth",
    schema: z.number().int().min(SIDEBAR_WIDTH.min).max(SIDEBAR_WIDTH.max),
    default: SIDEBAR_WIDTH.initial,
  },
  collapsed: { key: "view.shell.sidebarCollapsed", schema: z.boolean(), default: false },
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
  logWarn(message: string, fields: Record<string, unknown>): void;
}

/**
 * Applies each saved value once, when it first arrives, and from then on writes every change of the view store.
 * The view store leads while the application runs; the settings are only for the next start. Returns the undo.
 */
export function createSidebarPersistence({ store, width, collapsed, logWarn }: PersistenceOptions): () => void {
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

  const offWidth = follow(
    width,
    () => store.getSnapshot().sidebarWidth,
    (value) => store.actions.setSidebarWidth(value),
  );
  const offCollapsed = follow(
    collapsed,
    () => store.getSnapshot().sidebarCollapsed,
    (value) => store.actions.setSidebarCollapsed(value),
  );
  return () => {
    offWidth();
    offCollapsed();
  };
}
