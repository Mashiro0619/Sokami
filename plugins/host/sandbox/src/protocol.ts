// Contract of `@sokami/host-sandbox`: OS sandbox modes, settings keys, status payload, and RPC definitions.
// Pure types and constants only — browser-safe for Desktop GUI `import type`.

export type SandboxMode = "off" | "workspace-write" | "read-only";
export type SandboxBackendKind = "windows-acl" | "macos-seatbelt" | "linux-bwrap" | "none";

export interface SandboxStatus {
  readonly mode: SandboxMode;
  readonly backend: SandboxBackendKind;
  readonly available: boolean;
  readonly networkProxyEnabled: boolean;
  readonly reason?: string;
}

export const SandboxSettingsKey = {
  mode: "sandbox.mode",
  networkProxyEnabled: "sandbox.networkProxyEnabled",
  allowedDomains: "sandbox.allowedDomains",
  deniedDomains: "sandbox.deniedDomains",
} as const;
export type SandboxSettingsKey = (typeof SandboxSettingsKey)[keyof typeof SandboxSettingsKey];

declare module "@sokami/contracts" {
  interface SettingValues {
    "sandbox.mode": SandboxMode;
    "sandbox.networkProxyEnabled": boolean;
    "sandbox.allowedDomains": string[];
    "sandbox.deniedDomains": string[];
  }

  interface Methods {
    "sandbox/status": {
      params: Record<string, never>;
      result: SandboxStatus;
    };
  }
}
