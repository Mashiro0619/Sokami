// The public types of the desktop plugin `i18n`: dictionaries, message keys and the service.

import type { Source } from "@sokami/store";

/** The languages the interface has. */
export type Locale = "zh-CN";

/** Registry of every plugin's dictionary type, keyed by plugin name; filled in by declaration merging. */
// biome-ignore lint/suspicious/noEmptyInterface: filled in by declaration merging.
export interface Messages {}

/** A key of any registered dictionary. */
export type MessageKey = { [P in keyof Messages]: keyof Messages[P] & string }[keyof Messages];

/** The forms of one message by plural category; `other` is the one every language has. */
export interface PluralForms {
  readonly zero?: string;
  readonly one?: string;
  readonly two?: string;
  readonly few?: string;
  readonly many?: string;
  readonly other: string;
}

/** One entry of a dictionary. */
export type Message = string | PluralForms;

/** A plugin's dictionary for one language: every key starts with the plugin's name. */
export type Dictionary<P extends string = string> = { readonly [K in `${P}.${string}`]: Message };

/** The values of a message's `{name}` placeholders. Numbers are formatted with `formatNumber`. */
export type MessageParams = { readonly [name: string]: string | number };

/** Returns the text of `key` in the current language. Never throws. */
export type Translate = (key: MessageKey, params?: MessageParams) => string;

/** `ctx.i18n`. `t` and the format functions do not depend on `this` and keep their identity. */
export interface I18n {
  /** Registers the calling plugin's dictionary for one language; undone when the caller unloads. */
  register(locale: Locale, dictionary: Dictionary): () => void;
  readonly t: Translate;
  readonly locale: Source<Locale>;
  /** For lists: just now, the time, yesterday, the date, the date with its year. */
  readonly formatRelativeTime: (timestamp: number, now?: number) => string;
  /** The full date and time. */
  readonly formatDateTime: (timestamp: number) => string;
  /** A length of time given in milliseconds. */
  readonly formatDuration: (ms: number) => string;
  /** A token count or capacity, shortened to K and M. */
  readonly formatCount: (n: number) => string;
  /** An exact number with thousands separators. */
  readonly formatNumber: (n: number) => string;
}
