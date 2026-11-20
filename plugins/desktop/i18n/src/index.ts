// Desktop plugin `i18n`: dictionaries, messages by key, and the formatting of times and numbers. Provides ctx.i18n.

import { type Context, Service } from "@deepseek-ai/cordis";
import type { Source } from "@sokami/store";
import { z } from "zod";
import { createCore, type I18nCore } from "./core.ts";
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
  readonly formatRelativeTime: I18n["formatRelativeTime"];
  readonly formatDateTime: I18n["formatDateTime"];
  readonly formatDuration: I18n["formatDuration"];
  readonly formatCount: I18n["formatCount"];
  readonly formatNumber: I18n["formatNumber"];

  constructor(ctx: Context, core: I18nCore) {
    super(ctx, "i18n");
    this.core = core;
    this.t = core.t;
    this.locale = core.locale;
    this.formatRelativeTime = core.formatRelativeTime;
    this.formatDateTime = core.formatDateTime;
    this.formatDuration = core.formatDuration;
    this.formatCount = core.formatCount;
    this.formatNumber = core.formatNumber;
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
  const core = createCore({ warn: (message, fields) => logger.warn(message, fields) });
  ctx.effect(() => core.register(name, "zh-CN", zhCN));
  new I18nService(ctx, core);
}
