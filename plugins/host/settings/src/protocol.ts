// The Host plugin's contract with the GUI: reading and writing settings, and the change notification. Types and constants only.

import type { JsonValue } from "@sokami/contracts";

declare module "@sokami/contracts" {
  interface Methods {
    "settings/get": { params: Record<string, never>; result: { values: { [key: string]: JsonValue } } };
    "settings/set": { params: { key: string; value: JsonValue }; result: Record<string, never> };
  }
  interface Notifications {
    "settings/changed": { values: Record<string, JsonValue> };
  }
}

/** `code` values of the `SokamiError` thrown by `settings/set`. */
export const SettingsErrorCode = {
  unknownKey: "settings.unknown_key",
  invalidValue: "settings.invalid_value",
} as const;
export type SettingsErrorCode = (typeof SettingsErrorCode)[keyof typeof SettingsErrorCode];
