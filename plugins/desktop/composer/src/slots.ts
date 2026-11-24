// The two slots the input area declares, and what their entries are given.

import type { Target } from "@sokami/desktop-sessions";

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
    "composer.controls": { kind: "list"; props: ComposerControlProps };
    "composer.notice": { kind: "list"; props: ComposerNoticeProps };
  }
}

/** The slots the input area renders. */
export const COMPOSER_CHILDREN = {
  "composer.controls": "list",
  "composer.notice": "list",
} as const;
