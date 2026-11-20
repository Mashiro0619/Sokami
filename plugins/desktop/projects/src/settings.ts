// The setting `view.projects.collapsed`, and the saving of the collapse state into it.

import { isId, type ProjectId } from "@sokami/contracts";
import { businessCode, CONNECTION_CLOSED } from "@sokami/rpc";
import type { Source } from "@sokami/store";
import { z } from "zod";
import type { ProjectsViewStore } from "./view-store.ts";

declare module "@sokami/contracts" {
  interface SettingValues {
    "view.projects.collapsed": ProjectId[];
  }
}

/** The key of the saved collapse state. */
export const COLLAPSED_KEY = "view.projects.collapsed";

export const collapsedSchema = z.array(z.custom<ProjectId>((value) => isId("prj", value))).max(1000);

export interface CollapsedPersistenceOptions {
  store: ProjectsViewStore;
  /** The saved value; `undefined` until the settings have been read. */
  saved: Source<ProjectId[] | undefined>;
  /** `ctx.settings.status`. */
  settingsStatus: Source<"loading" | "ready" | "failed">;
  write(ids: ProjectId[]): Promise<void>;
  /** The ids of the registered projects, or `null` while the list has not been read. */
  registered(): readonly ProjectId[] | null;
  logWarn(message: string, fields: Record<string, unknown>): void;
}

/**
 * Applies the saved value once, when it first arrives, and from then on writes every change of `collapsed`.
 * The view store leads while the application runs; the setting is only for the next start. Returns the undo.
 */
export function createCollapsedPersistence(options: CollapsedPersistenceOptions): () => void {
  const { store, saved, settingsStatus, logWarn } = options;
  let arrived = false;
  /** The user collapsed or expanded something before the saved value arrived. */
  let touched = false;
  let applying = false;
  let last = store.getSnapshot().collapsed;

  const save = (): void => {
    const registered = options.registered();
    const collapsed = store.getSnapshot().collapsed;
    const ids = registered === null ? [...collapsed] : collapsed.filter((id) => registered.includes(id));
    options.write(ids).catch((error: unknown) => {
      const code = businessCode(error);
      // Not connected: the next change writes again.
      if (code === CONNECTION_CLOSED) return;
      logWarn("project collapse state not saved", { code: code ?? String(error) });
    });
  };

  const onSaved = (): void => {
    if (arrived) return;
    const value = saved.getSnapshot();
    if (value === undefined) return;
    arrived = true;
    if (touched) {
      // The settings could not be read at first and the user went on: what they did stands.
      save();
      return;
    }
    applying = true;
    store.actions.replaceCollapsed(value);
    applying = false;
    last = store.getSnapshot().collapsed;
  };
  const onStatus = (): void => {
    // Nothing to wait for any more: everything shows expanded until the settings can be read.
    if (settingsStatus.getSnapshot() === "failed") store.actions.markCollapsedLoaded();
  };
  const offStore = store.subscribe(() => {
    const collapsed = store.getSnapshot().collapsed;
    if (collapsed === last) return;
    last = collapsed;
    if (applying) return;
    if (arrived) save();
    else touched = true;
  });
  const offSaved = saved.subscribe(onSaved);
  const offStatus = settingsStatus.subscribe(onStatus);
  onSaved();
  onStatus();
  return () => {
    offStore();
    offSaved();
    offStatus();
  };
}
