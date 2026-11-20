// The logic of `i18n` without Cordis: the dictionaries, looking a message up, interpolation, plurals and formatting.

import { SokamiError } from "@sokami/contracts";
import { createStore, type Source } from "@sokami/store";
import type { Dictionary, Locale, Message, MessageKey, MessageParams, Translate } from "./types.ts";

/** `code` values of the `SokamiError` thrown by `register`. */
export const I18nErrorCode = {
  foreignKey: "i18n.foreign_key",
  duplicateKey: "i18n.duplicate_key",
} as const;
export type I18nErrorCode = (typeof I18nErrorCode)[keyof typeof I18nErrorCode];

export interface CoreOptions {
  warn(message: string, fields: Record<string, string>): void;
}

/** Everything `ctx.i18n` offers, with the owner of a dictionary passed in instead of read from the context. */
export interface I18nCore {
  /** Registers `plugin`'s dictionary as a whole or not at all. Returns the function that removes it. */
  register(plugin: string, locale: Locale, dictionary: Dictionary): () => void;
  readonly t: Translate;
  readonly locale: Source<Locale>;
  readonly formatRelativeTime: (timestamp: number, now?: number) => string;
  readonly formatDateTime: (timestamp: number) => string;
  readonly formatDuration: (ms: number) => string;
  readonly formatCount: (n: number) => string;
  readonly formatNumber: (n: number) => string;
}

/** The `Intl` objects of one language, created once. */
interface Formats {
  plural: Intl.PluralRules;
  number: Intl.NumberFormat;
  oneDecimal: Intl.NumberFormat;
  time: Intl.DateTimeFormat;
  monthDay: Intl.DateTimeFormat;
  yearMonthDay: Intl.DateTimeFormat;
  dateTime: Intl.DateTimeFormat;
}

const PLACEHOLDER = /\{([A-Za-z][A-Za-z0-9]*)\}/g;
const MINUTE_MS = 60_000;

/** Creates the state of one `i18n` activation. */
export function createCore(options: CoreOptions): I18nCore {
  const { warn } = options;
  const locale = createStore<Locale>("zh-CN");
  const dictionaries = new Map<Locale, Map<string, Message>>();
  const formats = new Map<Locale, Formats>();
  /** Keys whose absence was logged, and `key name` pairs whose missing parameter was. */
  const warned = new Set<string>();

  function formatsOf(language: Locale): Formats {
    let found = formats.get(language);
    if (found === undefined) {
      const hourMinute = { hour: "2-digit", minute: "2-digit", hourCycle: "h23" } as const;
      const date = { year: "numeric", month: "long", day: "numeric" } as const;
      found = {
        plural: new Intl.PluralRules(language),
        number: new Intl.NumberFormat(language),
        oneDecimal: new Intl.NumberFormat(language, { maximumFractionDigits: 1 }),
        time: new Intl.DateTimeFormat(language, hourMinute),
        // `month: "numeric"` would give 11/15 in zh-CN.
        monthDay: new Intl.DateTimeFormat(language, { month: "long", day: "numeric" }),
        yearMonthDay: new Intl.DateTimeFormat(language, date),
        dateTime: new Intl.DateTimeFormat(language, { ...date, ...hourMinute }),
      };
      formats.set(language, found);
    }
    return found;
  }

  const formatNumber = (n: number): string => formatsOf(locale.getSnapshot()).number.format(n);

  function missingParameter(key: string, name: string): void {
    const mark = `${key} ${name}`;
    if (warned.has(mark)) return;
    warned.add(mark);
    warn("missing message parameter", { key, name });
  }

  // Looks up any key; the typed `t` below is this function.
  function translate(key: string, params?: MessageParams): string {
    const language = locale.getSnapshot();
    const entry = dictionaries.get(language)?.get(key);
    if (entry === undefined) {
      if (!warned.has(key)) {
        warned.add(key);
        warn("missing message", { key, locale: language });
      }
      return key;
    }
    let text: string;
    if (typeof entry === "string") text = entry;
    else {
      const count = params?.count;
      if (typeof count === "number") text = entry[formatsOf(language).plural.select(count)] ?? entry.other;
      else {
        missingParameter(key, "count");
        text = entry.other;
      }
    }
    return text.replace(PLACEHOLDER, (placeholder, name: string) => {
      const value = params?.[name];
      if (value === undefined) {
        missingParameter(key, name);
        return placeholder;
      }
      return typeof value === "number" ? formatNumber(value) : value;
    });
  }
  const t: Translate = (key: MessageKey, params) => translate(key, params);

  return {
    register(plugin, language, dictionary) {
      let table = dictionaries.get(language);
      if (table === undefined) {
        table = new Map();
        dictionaries.set(language, table);
      }
      const entries = Object.entries(dictionary);
      const prefix = `${plugin}.`;
      // All checks first: one bad key and nothing of the dictionary is registered.
      for (const [key] of entries) {
        if (!key.startsWith(prefix) || key.length === prefix.length) {
          throw new SokamiError(
            I18nErrorCode.foreignKey,
            `message key "${key}" does not belong to plugin "${plugin}"`,
            {
              details: { key, plugin },
            },
          );
        }
        if (table.has(key)) {
          throw new SokamiError(I18nErrorCode.duplicateKey, `message key "${key}" is already registered`, {
            details: { key, locale: language, plugin },
          });
        }
      }
      for (const [key, message] of entries) table.set(key, message);
      const own = table;
      return () => {
        for (const [key, message] of entries) if (own.get(key) === message) own.delete(key);
      };
    },

    t,
    locale,

    formatRelativeTime(timestamp, now = Date.now()) {
      if (now - timestamp < MINUTE_MS) return t("i18n.time.justNow");
      const format = formatsOf(locale.getSnapshot());
      const current = new Date(now);
      // Calendar days in local time, not a number of hours.
      const today = new Date(current.getFullYear(), current.getMonth(), current.getDate()).getTime();
      if (timestamp >= today) return format.time.format(timestamp);
      const yesterday = new Date(current.getFullYear(), current.getMonth(), current.getDate() - 1).getTime();
      if (timestamp >= yesterday) return t("i18n.time.yesterday");
      if (new Date(timestamp).getFullYear() === current.getFullYear()) return format.monthDay.format(timestamp);
      return format.yearMonthDay.format(timestamp);
    },

    formatDateTime: (timestamp) => formatsOf(locale.getSnapshot()).dateTime.format(timestamp),

    formatDuration(ms) {
      if (ms < 1000) return t("i18n.duration.underSecond");
      const total = Math.floor(ms / 1000);
      const seconds = total % 60;
      const minutes = Math.floor(total / 60) % 60;
      const hours = Math.floor(total / 3600);
      if (total < 60) return t("i18n.duration.seconds", { seconds });
      if (total < 3600) {
        return seconds === 0
          ? t("i18n.duration.minutes", { minutes })
          : t("i18n.duration.minutesSeconds", { minutes, seconds });
      }
      return minutes === 0 ? t("i18n.duration.hours", { hours }) : t("i18n.duration.hoursMinutes", { hours, minutes });
    },

    formatCount(n) {
      if (n < 1000) return formatNumber(n);
      const { oneDecimal } = formatsOf(locale.getSnapshot());
      const thousands = Math.round(n / 100) / 10;
      // The value is passed as text: it already has the one decimal it should have.
      if (thousands < 1000) return t("i18n.count.thousands", { value: oneDecimal.format(thousands) });
      return t("i18n.count.millions", { value: oneDecimal.format(Math.round(n / 100_000) / 10) });
    },

    formatNumber,
  };
}
