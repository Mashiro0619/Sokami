// Contract of `@sokami/host-computer-use`: pure types, constants, RPC methods, and notifications.

import type { SessionId } from "@sokami/contracts";

export const ComputerUseSettingsKey = {
  binaryPath: "computer-use.binaryPath",
  defaultTimeoutMs: "computer-use.defaultTimeoutMs",
} as const;
export type ComputerUseSettingsKey = (typeof ComputerUseSettingsKey)[keyof typeof ComputerUseSettingsKey];

export const ComputerUseErrorCode = {
  notGranted: "computer_use.not_granted",
  binaryMissing: "computer_use.binary_missing",
  blockedTarget: "computer_use.blocked_target",
  policyDenied: "computer_use.policy_denied",
  backendFailed: "computer_use.backend_failed",
  invalidArgs: "computer_use.invalid_args",
  installFailed: "computer_use.install_failed",
} as const;
export type ComputerUseErrorCode = (typeof ComputerUseErrorCode)[keyof typeof ComputerUseErrorCode];

export type ComputerUseBinarySource = "configured" | "managed" | "path" | "missing";

export interface ComputerUseDoctorReport {
  readonly platform: string;
  readonly arch: string;
  readonly supported: boolean;
  readonly binaryFound: boolean;
  readonly binaryPath: string | null;
  readonly binarySource: ComputerUseBinarySource;
  readonly binaryVersion: string | null;
  readonly recommendedVersion: string;
  readonly accessibilityGranted: boolean | null;
  readonly screenRecordingGranted: boolean | null;
  readonly selfPidsCount: number;
  readonly selfHwndsCount: number;
  readonly notes: readonly string[];
}

export interface ComputerUseInstallResult {
  readonly ok: boolean;
  readonly binaryPath: string;
  readonly version: string;
  readonly sha256: string;
}

export interface ComputerUseGrantState {
  readonly sessionId: SessionId;
  readonly granted: boolean;
  readonly inherited: boolean;
}

declare module "@sokami/contracts" {
  interface SettingValues {
    "computer-use.binaryPath": string;
    "computer-use.defaultTimeoutMs": number;
  }

  interface Methods {
    "computerUse/doctor": {
      params: Record<string, never>;
      result: ComputerUseDoctorReport;
    };
    "computerUse/installBinary": {
      params: { readonly version?: string; readonly downloadUrl?: string; readonly expectedSha256?: string };
      result: ComputerUseInstallResult;
    };
    "computerUse/getSessionGrant": {
      params: { readonly sessionId: SessionId };
      result: ComputerUseGrantState;
    };
    "computerUse/setSessionGrant": {
      params: { readonly sessionId: SessionId; readonly granted: boolean };
      result: ComputerUseGrantState;
    };
  }

  interface Notifications {
    "computerUse/grantChanged": ComputerUseGrantState;
  }
}
