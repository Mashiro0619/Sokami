// What the main area shows for the current place.

import type { ProjectId, SessionId } from "@sokami/contracts";
import type { CurrentState } from "@sokami/desktop-sessions";

/** The view of the main area. */
export type MainView =
  /** The last opened session has not been restored yet: nothing is drawn. */
  | { readonly kind: "none" }
  | { readonly kind: "new"; readonly projectId: ProjectId | null }
  | {
      readonly kind: "session";
      readonly sessionId: SessionId;
      /** `loading`: the subscription has not answered and there is nothing to show yet. */
      readonly content: "ready" | "loading" | "error";
    };

/** Works the view out from the place and the state of its content. */
export function mainView({ current, view }: CurrentState): MainView {
  if (current === null) return { kind: "none" };
  if (current.kind === "new") return { kind: "new", projectId: current.projectId };
  // The view of a session follows its place within the same notification; without one it is still to come.
  const content = view === null || view.sessionId !== current.sessionId ? "loading" : view.status;
  return { kind: "session", sessionId: current.sessionId, content };
}

/** How the input area is laid out in a view; `null` where it is not drawn. */
export function composerLayout(view: MainView): "hero" | "docked" | null {
  if (view.kind === "new") return "hero";
  if (view.kind === "session" && view.content !== "error") return "docked";
  return null;
}
