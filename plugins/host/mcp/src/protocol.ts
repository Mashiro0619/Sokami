// The Host `mcp` plugin contract: server configs, trust digests, deferred loading, tools/resources/prompts RPCs.
// Types and constants only — browser-safe for Desktop GUI `import type`.

import type { CredentialId, JsonObject, ProjectId } from "@sokami/contracts";
import type { ToolBehavioralAnnotations } from "@sokami/host-tools/protocol";

export type McpTransportKind = "stdio" | "http";
export type McpToolLoadingMode = "auto" | "eager" | "deferred";
export type McpServerSource = "global" | "project";
export type McpConnectionStatus = "disconnected" | "connecting" | "connected" | "error" | "untrusted" | "auth_required";

export interface McpOAuthConfig {
  enabled?: boolean;
  clientId?: string;
  scopes?: string[];
}

export interface McpServerConfig {
  name: string;
  transport: McpTransportKind;
  command?: string;
  args?: string[];
  env?: Record<string, string>;
  cwd?: string;
  url?: string;
  headers?: Record<string, string>;
  enabled?: boolean;
  disabledTools?: string[];
  toolLoading?: McpToolLoadingMode;
  startupTimeoutSec?: number;
  toolTimeoutSec?: number;
  oauth?: McpOAuthConfig;
}

export interface McpToolInfo {
  exposedName: string;
  originalName: string;
  serverName: string;
  description: string;
  inputSchema: JsonObject;
  annotations?: ToolBehavioralAnnotations;
  enabled: boolean;
}

export interface McpResourceInfo {
  serverName: string;
  uri: string;
  name: string;
  description?: string;
  mimeType?: string;
}

export interface McpPromptArgument {
  name: string;
  description?: string;
  required?: boolean;
}

export interface McpPromptInfo {
  serverName: string;
  name: string;
  description?: string;
  arguments?: McpPromptArgument[];
}

export interface McpPromptMessage {
  role: "user" | "assistant";
  text: string;
}

export interface McpServerState {
  key: string;
  name: string;
  source: McpServerSource;
  projectId: ProjectId | null;
  config: McpServerConfig;
  status: McpConnectionStatus;
  trusted: boolean;
  trustDigest: string;
  error?: string;
  toolLoading: McpToolLoadingMode;
  effectiveDeferred: boolean;
  tools: McpToolInfo[];
  resourceCount: number;
  promptCount: number;
  oauthConnected: boolean;
  lastUpdatedAt: number;
}

export const McpSettingsKey = {
  deferThreshold: "mcp.deferThreshold",
} as const;
export type McpSettingsKey = (typeof McpSettingsKey)[keyof typeof McpSettingsKey];

export const McpErrorCode = {
  notFound: "mcp.not_found",
  invalidConfig: "mcp.invalid_config",
  untrusted: "mcp.untrusted",
  connectFailed: "mcp.connect_failed",
  toolFailed: "mcp.tool_failed",
  oauthFailed: "mcp.oauth_failed",
} as const;
export type McpErrorCode = (typeof McpErrorCode)[keyof typeof McpErrorCode];

declare module "@sokami/contracts" {
  interface SettingValues {
    "mcp.deferThreshold": number;
  }

  interface Methods {
    "mcp/listServers": {
      params: { projectId?: ProjectId | null };
      result: { servers: McpServerState[]; deferThreshold: number; totalEnabledTools: number };
    };
    "mcp/upsertServer": {
      params: { config: McpServerConfig };
      result: { server: McpServerState };
    };
    "mcp/removeServer": {
      params: { name: string };
      result: Record<string, never>;
    };
    "mcp/setServerEnabled": {
      params: { key: string; enabled: boolean };
      result: Record<string, never>;
    };
    "mcp/setToolEnabled": {
      params: { key: string; toolName: string; enabled: boolean };
      result: Record<string, never>;
    };
    "mcp/setToolLoading": {
      params: { key: string; mode: McpToolLoadingMode };
      result: Record<string, never>;
    };
    "mcp/trustProjectServer": {
      params: { projectId: ProjectId; serverName: string; digest: string };
      result: Record<string, never>;
    };
    "mcp/revokeProjectTrust": {
      params: { projectId: ProjectId; serverName: string };
      result: Record<string, never>;
    };
    "mcp/reconnect": {
      params: { key: string };
      result: Record<string, never>;
    };
    "mcp/startOAuth": {
      params: { key: string };
      result: { authUrl: string };
    };
    "mcp/revokeOAuth": {
      params: { key: string };
      result: Record<string, never>;
    };
    "mcp/listPrompts": {
      params: { projectId?: ProjectId | null };
      result: { prompts: McpPromptInfo[] };
    };
    "mcp/getPrompt": {
      params: { serverName: string; promptName: string; args?: Record<string, string>; projectId?: ProjectId | null };
      result: { description?: string; messages: McpPromptMessage[] };
    };
    "mcp/listResources": {
      params: { projectId?: ProjectId | null; serverName?: string };
      result: { resources: McpResourceInfo[] };
    };
    "mcp/readResource": {
      params: { serverName: string; uri: string; projectId?: ProjectId | null };
      result: { contents: Array<{ uri: string; mimeType?: string; text?: string; blobBase64?: string }> };
    };
    "mcp/storeSecret": {
      params: { serverKey: string; secret: string };
      result: { credentialId: CredentialId; placeholder: string };
    };
  }

  interface Notifications {
    "mcp/updated": { revision: number };
  }
}
