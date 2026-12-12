// Host-only catalog. Platform-dependent commands must not be evaluated in a sandboxed renderer.
import type { AcpCatalogPreset } from "./types.ts";

/**
 * Extended catalog of known ACP-compatible external CLI agents (aligned with `openclaw/acpx` registry).
 * Users can pick any preset as a starting template when configuring a custom ACP agent.
 */
export const ACP_AGENT_CATALOG: readonly AcpCatalogPreset[] = [
  {
    id: "codex",
    displayName: "Codex",
    command: "codex-acp",
    args: [],
    installHint: "pnpm add @agentclientprotocol/codex-acp",
  },
  {
    id: "claude",
    displayName: "Claude Agent",
    command: "claude-agent-acp",
    args: [],
    installHint: "pnpm add @agentclientprotocol/claude-agent-acp",
  },
  { id: "gemini", displayName: "Gemini CLI", command: "gemini", args: ["--acp"] },
  { id: "cursor", displayName: "Cursor", command: "cursor-agent", args: ["acp"] },
  { id: "copilot", displayName: "GitHub Copilot", command: "copilot", args: ["--acp", "--stdio"] },
  { id: "opencode", displayName: "OpenCode", command: "opencode", args: ["acp"] },
  { id: "pi", displayName: "Pi", command: "pi-acp", args: [], installHint: "pnpm add pi-acp" },
  { id: "goose", displayName: "Goose", command: "goose", args: ["acp"] },
  { id: "kiro", displayName: "Kiro", command: "kiro-cli-chat", args: ["acp"] },
  { id: "kimi", displayName: "Kimi Code", command: "kimi", args: ["acp"] },
  { id: "qwen", displayName: "Qwen Code", command: "qwen", args: ["--acp"] },
  { id: "kilocode", displayName: "Kilo Code", command: "kilo", args: ["acp"] },
  { id: "trae", displayName: "Trae", command: "traecli", args: ["acp", "serve"] },
  { id: "qoder", displayName: "Qoder", command: "qodercli", args: ["--acp"] },
  { id: "deepseek-harness", displayName: "DeepSeek Harness", command: "dsh", args: ["--profile", "acp"] },
  {
    id: "antigravity",
    displayName: "Google Antigravity",
    command: process.platform === "win32" ? "agy_acp_server.exe" : "agy_acp_server.par",
    args: process.platform === "linux" ? ["--uid="] : [],
  },
  { id: "devin", displayName: "Devin", command: "devin", args: ["acp"] },
  { id: "droid", displayName: "Factory Droid", command: "droid", args: ["exec", "--output-format", "acp"] },
  { id: "junie", displayName: "Junie", command: "junie", args: ["--acp=true"] },
  { id: "iflow", displayName: "iFlow", command: "iflow", args: ["--experimental-acp"] },
  { id: "pool", displayName: "Poolside", command: "pool", args: ["acp"] },
  { id: "openclaw", displayName: "OpenClaw", command: "openclaw", args: ["acp"] },
] as const;
