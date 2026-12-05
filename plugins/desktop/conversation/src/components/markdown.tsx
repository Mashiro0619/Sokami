// Binds shared `@sokami/ui-desktop/composed/markdown` to the shared `i18n.markdown.*` keys.

import type { Translate } from "@sokami/desktop-i18n";
import { Markdown as BaseMarkdown, type MarkdownProps, markdownLabels } from "@sokami/ui-desktop/composed/markdown";
import { useMemo } from "react";

export function Markdown({ t, ...rest }: Omit<MarkdownProps, "labels"> & { readonly t: Translate }) {
  const labels = useMemo(() => markdownLabels(t), [t]);
  return <BaseMarkdown {...rest} labels={labels} />;
}
