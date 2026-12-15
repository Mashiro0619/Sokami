// Hard security policy for Computer Use: anti-self-click (Sokami PIDs/HWNDs) + password manager & UAC blocklist.

import type { PlatformSelfIdentity } from "@sokami/host-platform/protocol";

const BLOCKED_PROCESS_NAMES: ReadonlySet<string> = new Set([
  // Password managers & secret vaults
  "1password",
  "1password.exe",
  "bitwarden",
  "bitwarden.exe",
  "keepass",
  "keepass.exe",
  "keepassxc",
  "keepassxc.exe",
  "lastpass",
  "lastpass.exe",
  "dashlane",
  "dashlane.exe",
  "enpass",
  "enpass.exe",
  "roboform",
  "nordpass",
  "protonpass",
  "proton pass",
  "keychain access",
  // OS UAC, Credential UI & secure desktop prompts
  "credentialuibroker",
  "credentialuibroker.exe",
  "consent",
  "consent.exe",
  "logonui",
  "logonui.exe",
  "winlogon",
  "winlogon.exe",
  "lsass",
  "lsass.exe",
  "securityagent",
  "coreautha",
  "polkit-gnome-authentication-agent-1",
  "polkit-kde-authentication-agent-1",
]);

const BLOCKED_TITLE_PATTERNS: readonly RegExp[] = [
  /\b1password\b/i,
  /\bbitwarden\b/i,
  /\bkeepass(?:xc)?\b/i,
  /\blastpass\b/i,
  /\bdashlane\b/i,
  /\bproton\s*pass\b/i,
  /\bwindows security\b/i,
  /\buser account control\b/i,
  /用户账户控制/u,
  /Windows 安全中心/u,
  /\bkeychain access\b/i,
];

export interface TargetDescriptor {
  readonly app?: string | undefined;
  readonly windowTitle?: string | undefined;
  readonly pid?: number | undefined;
  readonly hwnd?: string | undefined;
}

export interface TargetBlockVerdict {
  readonly blocked: boolean;
  readonly reason?: string;
  readonly category?: "self" | "credential_vault" | "os_security";
}

/** Normalizes platform window handles across hex (`0x12A4F0`), decimal (`1221872`), and `agent-desktop` Windows UIA IDs (`w-1221872`). */
export function normalizeWindowHandle(raw: string): string {
  let cleaned = raw.trim().toLowerCase();
  if (cleaned.startsWith("w-")) {
    cleaned = cleaned.slice(2);
  }
  if (cleaned.startsWith("0x")) {
    const stripped = cleaned.slice(2).replace(/^0+/, "") || "0";
    return `0x${stripped}`;
  }
  if (/^\d+$/.test(cleaned)) {
    try {
      return `0x${BigInt(cleaned).toString(16)}`;
    } catch {
      return cleaned;
    }
  }
  return cleaned;
}

function normalizeProcessName(raw: string): string {
  const trimmed = raw.trim().toLowerCase();
  const base = trimmed.split(/[\\/]/).pop() ?? trimmed;
  return base;
}

/** Evaluates whether a target app/window/PID/HWND must be hard-blocked before or after desktop automation. */
export function evaluateTargetPolicy(
  target: TargetDescriptor,
  selfIdentity: PlatformSelfIdentity,
  options?: { readonly allowSokamiName?: boolean },
): TargetBlockVerdict {
  if (typeof target.pid === "number" && Number.isFinite(target.pid) && selfIdentity.pids.includes(target.pid)) {
    return {
      blocked: true,
      category: "self",
      reason: `Blocked anti-self-click: target PID ${target.pid} belongs to Sokami itself.`,
    };
  }

  if (typeof target.hwnd === "string" && target.hwnd.trim() !== "") {
    const normHwnd = normalizeWindowHandle(target.hwnd);
    for (const ownHwnd of selfIdentity.hwnds) {
      if (normalizeWindowHandle(ownHwnd) === normHwnd) {
        return {
          blocked: true,
          category: "self",
          reason: `Blocked anti-self-click: target window handle ${target.hwnd} belongs to Sokami itself.`,
        };
      }
    }
  }

  if (typeof target.app === "string" && target.app.trim() !== "") {
    const proc = normalizeProcessName(target.app);
    const bare = proc.endsWith(".exe") ? proc.slice(0, -4) : proc;
    if (options?.allowSokamiName !== true && (bare === "sokami" || proc === "sokami.exe")) {
      return {
        blocked: true,
        category: "self",
        reason: `Blocked anti-self-click: refusing to automate Sokami's own UI ("${target.app}").`,
      };
    }
    if (BLOCKED_PROCESS_NAMES.has(proc) || BLOCKED_PROCESS_NAMES.has(bare)) {
      const isOs =
        bare === "credentialuibroker" ||
        bare === "consent" ||
        bare === "logonui" ||
        bare === "winlogon" ||
        bare === "lsass" ||
        bare === "securityagent" ||
        bare === "coreautha" ||
        bare.startsWith("polkit-");
      return {
        blocked: true,
        category: isOs ? "os_security" : "credential_vault",
        reason: `Blocked sensitive desktop target "${target.app}" (${isOs ? "OS authentication/UAC prompt" : "password manager / credential vault"}).`,
      };
    }
  }

  if (typeof target.windowTitle === "string" && target.windowTitle.trim() !== "") {
    for (const pattern of BLOCKED_TITLE_PATTERNS) {
      if (pattern.test(target.windowTitle)) {
        return {
          blocked: true,
          category: "credential_vault",
          reason: `Blocked sensitive window title "${target.windowTitle}".`,
        };
      }
    }
  }

  return { blocked: false };
}

/** Normalizes a snapshot identifier (e.g. `@s8f3k2p9` or `s8f3k2p9` -> `s8f3k2p9`). */
export function normalizeSnapshotId(raw: string): string {
  return raw.trim().replace(/^@+/, "");
}

/** Extracts the snapshot prefix (`@s8f3k2p9` from `@s8f3k2p9:e8`) for cached policy verification. */
export function extractSnapshotIdFromRef(refId: string): string | null {
  const m = /^@([a-zA-Z0-9_-]+):e\d+$/i.exec(refId.trim());
  return m?.[1] ?? null;
}
