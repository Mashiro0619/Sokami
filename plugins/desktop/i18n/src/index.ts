// Desktop plugin `i18n`: dictionaries, messages by key, and the formatting of times and numbers. Provides ctx.i18n.

import { type Context, Service } from "@deepseek-ai/cordis";
import type { Source } from "@sokami/store";
import { z } from "zod";
import { createCore, type I18nCore } from "./core.ts";
import { enUS } from "./locales/en-US.ts";
import { zhCN } from "./locales/zh-CN.ts";
import type { Dictionary, I18n, Locale, Translate } from "./types.ts";

export type {
  Dictionary,
  I18n,
  Locale,
  Message,
  MessageKey,
  MessageParams,
  Messages,
  PluralForms,
  Translate,
} from "./types.ts";

declare module "@deepseek-ai/cordis" {
  interface Context {
    i18n: I18n;
  }
}

export const name = "i18n";

export const Config = z.strictObject({});

class I18nService extends Service implements I18n {
  private readonly core: I18nCore;
  readonly t: Translate;
  readonly locale: Source<Locale>;
  readonly setLocale: (next: Locale) => void;
  readonly formatRelativeTime: I18n["formatRelativeTime"];
  readonly formatDuration: I18n["formatDuration"];

  constructor(ctx: Context, core: I18nCore) {
    super(ctx, "i18n");
    this.core = core;
    this.t = core.t;
    this.locale = core.locale;
    this.setLocale = (next: Locale): void => {
      if (next !== "zh-CN" && next !== "en-US") {
        ctx.logger.warn("ignored unsupported locale", { locale: String(next) });
        return;
      }
      // Sync `<html lang>` BEFORE notifying synchronous `locale` subscribers so DOM & store stay consistent.
      if (typeof document !== "undefined" && document.documentElement !== null) {
        document.documentElement.lang = next;
      }
      this.core.setLocale(next);
    };
    this.formatRelativeTime = core.formatRelativeTime;
    this.formatDuration = core.formatDuration;
  }

  register(locale: Locale, dictionary: Dictionary): () => void {
    const core = this.core;
    // `this.ctx` is the caller's context: its fiber carries the caller's plugin name.
    const plugin = this.ctx.fiber.name;
    return this.ctx.effect(() => core.register(plugin, locale, dictionary));
  }
}

/** Creates the dictionaries, registers the plugin's own words and provides the service. */
export function apply(ctx: Context, _config: z.output<typeof Config>): void {
  const logger = ctx.logger;
  const initialLocale: Locale =
    typeof document !== "undefined" && document.documentElement?.lang === "en-US" ? "en-US" : "zh-CN";
  if (typeof document !== "undefined" && document.documentElement !== null) {
    document.documentElement.lang = initialLocale;
  }
  const core = createCore({ warn: (message, fields) => logger.warn(message, fields), initialLocale });
  ctx.effect(() => core.register(name, "zh-CN", zhCN));
  ctx.effect(() => core.register(name, "en-US", enUS));
  new I18nService(ctx, core);
}
