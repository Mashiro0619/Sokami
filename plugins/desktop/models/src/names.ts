// The default name of a new provider for each protocol, read from the dictionary.

import type { Translate } from "@sokami/desktop-i18n";
import type { DefaultNames } from "./form.ts";
import type {} from "./locales/zh-CN.ts";

/** The names in the language of `t`. */
export function defaultNames(t: Translate): DefaultNames {
  return {
    "openai-completions": t("models.protocol.defaultName.openai-completions"),
    "openai-responses": t("models.protocol.defaultName.openai-responses"),
    "anthropic-messages": t("models.protocol.defaultName.anthropic-messages"),
    "google-generative-ai": t("models.protocol.defaultName.google-generative-ai"),
  };
}
