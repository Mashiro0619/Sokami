// Command declarations for `@sokami/desktop-search`.

declare module "@sokami/desktop-commands" {
  interface CommandMap {
    "search.open": { initialQuery?: string } | undefined;
    "search.close": undefined;
  }
}

export {};
