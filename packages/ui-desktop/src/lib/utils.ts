// cn(): merges conditional class names; for conflicting Tailwind classes the later one wins.
// Registers Sokami's `@theme` `--text-*` font-size tokens (`src/styles/theme.css`) so `cn` classifies them
// under `font-size` instead of `text-color` (otherwise e.g. `text-ui-sm` strips `text-muted-foreground`).

import { createCn } from "cn/config";

export const CUSTOM_FONT_SIZE_TOKENS = ["ui-sm", "code", "prose"] as const;

export const cn = createCn({
  extend: {
    theme: {
      text: [...CUSTOM_FONT_SIZE_TOKENS],
    },
  },
});

/** True while an IME (e.g. Chinese/Japanese/Korean input method) is actively composing a keystroke. */
export function isImeComposing(event: {
  readonly isComposing?: boolean;
  readonly keyCode?: number;
  readonly nativeEvent?: { readonly isComposing?: boolean; readonly keyCode?: number };
}): boolean {
  return (
    event.isComposing === true ||
    event.nativeEvent?.isComposing === true ||
    event.keyCode === 229 ||
    event.nativeEvent?.keyCode === 229
  );
}
