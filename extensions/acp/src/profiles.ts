// Data-driven ACP agent profile descriptors and surrogate-safe string utilities.

import type { AcpProfileKind } from "./types.ts";

export interface BuiltinAcpProfile {
  readonly profile: Exclude<AcpProfileKind, "custom">;
  /** User-facing display name (Claude is always displayed as "Claude Agent", never "Claude Code"). */
  readonly displayName: string;
  readonly description: string;
  readonly cliCommand: string;
  readonly adapterPackage: string;
  readonly adapterBin: string;
  readonly defaultArgs: readonly string[];
  readonly installHint: string;
}

/** Official built-in ACP profile presets (zero in-app subscription login flows; relies on local CLI/env auth). */
export const BUILTIN_ACP_PROFILES: readonly BuiltinAcpProfile[] = [
  {
    profile: "codex",
    displayName: "Codex",
    description: "通过官方 ACP 适配器接入本机 Codex CLI，复用本机 Codex 登录态或显式环境变量。",
    cliCommand: "codex",
    adapterPackage: "@agentclientprotocol/codex-acp",
    adapterBin: "codex-acp",
    defaultArgs: [],
    installHint: "pnpm add @agentclientprotocol/codex-acp",
  },
  {
    profile: "claude",
    displayName: "Claude Agent",
    description: "通过官方 ACP 适配器接入本机 Claude Agent，沿用本机终端已完成的认证或显式环境变量。",
    cliCommand: "claude",
    adapterPackage: "@agentclientprotocol/claude-agent-acp",
    adapterBin: "claude-agent-acp",
    defaultArgs: [],
    installHint: "pnpm add @agentclientprotocol/claude-agent-acp",
  },
] as const;

export function getBuiltinProfile(profile: Exclude<AcpProfileKind, "custom">): BuiltinAcpProfile {
  const found = BUILTIN_ACP_PROFILES.find((item) => item.profile === profile);
  if (found === undefined) {
    throw new Error(`Unknown built-in ACP profile: ${profile}`);
  }
  return found;
}

/** Slices at most the last `maxChars` UTF-16 code units without splitting a leading surrogate pair. */
export function sliceSuffixSafe(text: string, maxChars: number): string {
  if (maxChars <= 0) return "";
  if (text.length <= maxChars) return text;
  let start = text.length - maxChars;
  const code = text.charCodeAt(start);
  if (code >= 0xdc00 && code <= 0xdfff && start + 1 < text.length) {
    start += 1;
  }
  return text.slice(start);
}

/** Pessimistic token estimate: 1 UTF-8 byte per token (safe upper bound for CJK, code, and ASCII). */
export function estimateTokensPessimistic(text: string): number {
  return new TextEncoder().encode(text).byteLength;
}
