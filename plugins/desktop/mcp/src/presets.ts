// Curated one-click stdio presets for official external MCP servers (Chrome DevTools, Playwright, QMD).
// Pure data using `import type` only so Desktop stays isolated from Host runtime modules.

import type { McpServerConfig } from "@sokami/host-mcp/protocol";

export interface McpServerPreset {
  readonly id: string;
  readonly labelKey:
    | "mcp.settings.presetChromeDevTools"
    | "mcp.settings.presetChromeAttach"
    | "mcp.settings.presetPlaywright"
    | "mcp.settings.presetQmd";
  readonly config: McpServerConfig;
}

export const MCP_SERVER_PRESETS: readonly McpServerPreset[] = [
  {
    id: "chrome-devtools",
    labelKey: "mcp.settings.presetChromeDevTools",
    config: {
      name: "chrome-devtools",
      transport: "stdio",
      command: "npx",
      args: [
        "-y",
        "chrome-devtools-mcp@latest",
        "--no-usage-statistics",
        "--no-performance-crux",
        "--redact-network-headers",
        "--isolated",
      ],
      env: {
        CHROME_DEVTOOLS_MCP_NO_USAGE_STATISTICS: "1",
        CHROME_DEVTOOLS_MCP_NO_UPDATE_CHECKS: "1",
      },
      toolLoading: "deferred",
    },
  },
  {
    id: "chrome-devtools-attach",
    labelKey: "mcp.settings.presetChromeAttach",
    config: {
      name: "chrome-local",
      transport: "stdio",
      command: "npx",
      args: [
        "-y",
        "chrome-devtools-mcp@latest",
        "--no-usage-statistics",
        "--no-performance-crux",
        "--redact-network-headers",
        "--auto-connect",
      ],
      env: {
        CHROME_DEVTOOLS_MCP_NO_USAGE_STATISTICS: "1",
        CHROME_DEVTOOLS_MCP_NO_UPDATE_CHECKS: "1",
      },
      toolLoading: "deferred",
    },
  },
  {
    id: "playwright",
    labelKey: "mcp.settings.presetPlaywright",
    config: {
      name: "playwright",
      transport: "stdio",
      command: "npx",
      args: ["-y", "@playwright/mcp@latest", "--isolated"],
      toolLoading: "deferred",
    },
  },
  {
    id: "qmd",
    labelKey: "mcp.settings.presetQmd",
    config: {
      name: "qmd",
      transport: "stdio",
      command: "npx",
      args: ["-y", "@tobilu/qmd@latest", "mcp"],
      toolLoading: "deferred",
    },
  },
];
