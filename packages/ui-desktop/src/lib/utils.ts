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
