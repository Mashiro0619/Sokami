// The slots the input area declares, and what their entries are given.

import type { Target } from "@sokami/desktop-sessions";

/** What an item in the attached context tray above the input card is given. */
export interface ComposerHeaderProps {
  readonly target: Target;
  /** `hero` in the new-session view, `docked` below a conversation. */
  readonly layout: "hero" | "docked";
}

/** What a control of the control row is given. */
export interface ComposerControlProps {
  readonly target: Target;
}

/** What a notice above the input area is given. */
export interface ComposerNoticeProps {
  readonly target: Target;
  /**
   * Moves the focus to the text area. For a button that leads to another view: the notice may be gone on the
   * way back, and the focus returns to what had it when the workbench was left.
   */
  focusInput(): void;
}

declare module "@sokami/desktop-slots" {
  interface SlotMap {
    "composer.header": { kind: "list"; props: ComposerHeaderProps };
    "composer.controls": { kind: "list"; props: ComposerControlProps };
    "composer.notice": { kind: "list"; props: ComposerNoticeProps };
  }
}

/** The slots the input area renders. */
export const COMPOSER_CHILDREN = {
  "composer.header": "list",
  "composer.controls": "list",
  "composer.notice": "list",
} as const;
