// The Host `tool-web` plugin contract: toggleable `web_fetch` settings.
// Types and constants only — browser-safe for Desktop GUI `import type`.

export type WebFetchFormat = "markdown" | "text" | "html";

export const WebToolSettingsKey = {
  enabled: "tool-web.enabled",
  allowLocalhost: "tool-web.allowLocalhost",
  allowTunFakeIp: "tool-web.allowTunFakeIp",
} as const;
export type WebToolSettingsKey = (typeof WebToolSettingsKey)[keyof typeof WebToolSettingsKey];

declare module "@sokami/contracts" {
  interface SettingValues {
    "tool-web.enabled": boolean;
    "tool-web.allowLocalhost": boolean;
    "tool-web.allowTunFakeIp": boolean;
  }
}
