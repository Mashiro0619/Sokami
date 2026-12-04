// Global `<dataDir>/mcp.json` and project `<project>/.mcp.json` parsing, canonical SHA-256 trust digest, and tool name sanitization.

import { createHash, randomBytes } from "node:crypto";
import { existsSync, mkdirSync, readFileSync, renameSync, unlinkSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import type { McpServerConfig, McpToolLoadingMode } from "./protocol.ts";

interface RawMcpServerEntry {
  type?: string;
  transport?: string;
  command?: string;
  args?: string[];
  env?: Record<string, string>;
  cwd?: string;
  url?: string;
  headers?: Record<string, string>;
  enabled?: boolean;
  disabled?: boolean;
  disabledTools?: string[];
  toolLoading?: string;
  startupTimeoutSec?: number;
  toolTimeoutSec?: number;
  oauth?: {
    enabled?: boolean;
    clientId?: string;
    scopes?: string[];
  };
}

interface RawMcpFile {
  mcpServers?: Record<string, RawMcpServerEntry>;
}

const VALID_LOADING_MODES = new Set<McpToolLoadingMode>(["auto", "eager", "deferred"]);
const MAX_TOOL_NAME_LEN = 64;

function normalizeStringRecord(raw: unknown): Record<string, string> | undefined {
  if (typeof raw !== "object" || raw === null || Array.isArray(raw)) return undefined;
  const out: Record<string, string> = {};
  for (const [k, v] of Object.entries(raw)) {
    if (typeof v === "string") out[k] = v;
  }
  return Object.keys(out).length > 0 ? out : undefined;
}

function normalizeStringArray(raw: unknown): string[] | undefined {
  if (!Array.isArray(raw)) return undefined;
  const out = raw.filter((v): v is string => typeof v === "string");
  return out.length > 0 ? out : undefined;
}

function parseRawEntry(name: string, raw: RawMcpServerEntry): McpServerConfig | null {
  const trimmedName = name.trim();
  if (trimmedName === "") return null;

  const explicitTransport = raw.transport ?? raw.type;
  const isHttp =
    explicitTransport === "http" ||
    explicitTransport === "streamable-http" ||
    explicitTransport === "streamableHttp" ||
    explicitTransport === "sse" ||
    (explicitTransport === undefined && typeof raw.url === "string" && raw.url.trim() !== "");

  const transport = isHttp ? "http" : "stdio";
  if (transport === "stdio" && (typeof raw.command !== "string" || raw.command.trim() === "")) {
    return null;
  }
  if (transport === "http" && (typeof raw.url !== "string" || raw.url.trim() === "")) {
    return null;
  }

  const toolLoading: McpToolLoadingMode =
    typeof raw.toolLoading === "string" && VALID_LOADING_MODES.has(raw.toolLoading as McpToolLoadingMode)
      ? (raw.toolLoading as McpToolLoadingMode)
      : "auto";

  const env = normalizeStringRecord(raw.env);
  const headers = normalizeStringRecord(raw.headers);
  const args = normalizeStringArray(raw.args);
  const disabledTools = normalizeStringArray(raw.disabledTools);
  const enabled = raw.disabled === true ? false : raw.enabled !== false;

  const rawOauth =
    raw.oauth !== undefined && raw.oauth !== null && typeof raw.oauth === "object" && !Array.isArray(raw.oauth)
      ? raw.oauth
      : undefined;
  const oauthScopes = normalizeStringArray(rawOauth?.scopes);
  const oauth =
    rawOauth !== undefined
      ? {
          ...(rawOauth.enabled === undefined ? {} : { enabled: rawOauth.enabled === true }),
          ...(typeof rawOauth.clientId === "string" && rawOauth.clientId.trim() !== ""
            ? { clientId: rawOauth.clientId.trim() }
            : {}),
          ...(oauthScopes === undefined ? {} : { scopes: oauthScopes }),
        }
      : undefined;

  return {
    name: trimmedName,
    transport,
    ...(transport === "stdio" && raw.command !== undefined ? { command: raw.command.trim() } : {}),
    ...(transport === "stdio" && args !== undefined ? { args } : {}),
    ...(transport === "stdio" && env !== undefined ? { env } : {}),
    ...(transport === "stdio" && typeof raw.cwd === "string" && raw.cwd.trim() !== "" ? { cwd: raw.cwd.trim() } : {}),
    ...(transport === "http" && raw.url !== undefined ? { url: raw.url.trim() } : {}),
    ...(transport === "http" && headers !== undefined ? { headers } : {}),
    enabled,
    ...(disabledTools === undefined ? {} : { disabledTools }),
    toolLoading,
    ...(typeof raw.startupTimeoutSec === "number" && raw.startupTimeoutSec > 0
      ? { startupTimeoutSec: Math.min(180, Math.max(3, raw.startupTimeoutSec)) }
      : {}),
    ...(typeof raw.toolTimeoutSec === "number" && raw.toolTimeoutSec > 0
      ? { toolTimeoutSec: Math.min(300, Math.max(5, raw.toolTimeoutSec)) }
      : {}),
    ...(oauth === undefined ? {} : { oauth }),
  };
}

export interface McpConfigReadResult {
  readonly status: "ok" | "missing" | "error";
  readonly configs: McpServerConfig[];
}

/** Reads an `mcp.json` or `.mcp.json` file with explicit `missing` vs `error` status so callers never prune on I/O or syntax errors. */
export function readMcpConfigFileWithStatus(filePath: string): McpConfigReadResult {
  if (!existsSync(filePath)) return { status: "missing", configs: [] };
  let parsed: RawMcpFile;
  try {
    parsed = JSON.parse(readFileSync(filePath, "utf8")) as RawMcpFile;
  } catch {
    return { status: "error", configs: [] };
  }
  if (
    typeof parsed !== "object" ||
    parsed === null ||
    Array.isArray(parsed) ||
    typeof parsed.mcpServers !== "object" ||
    parsed.mcpServers === null ||
    Array.isArray(parsed.mcpServers)
  ) {
    return { status: "error", configs: [] };
  }
  const byName = new Map<string, { exact: boolean; cfg: McpServerConfig }>();
  for (const [name, entry] of Object.entries(parsed.mcpServers)) {
    if (typeof entry !== "object" || entry === null || Array.isArray(entry)) continue;
    const cfg = parseRawEntry(name, entry);
    if (cfg === null) continue;
    const exact = name === cfg.name;
    const existing = byName.get(cfg.name);
    if (existing === undefined || (exact && !existing.exact)) {
      byName.set(cfg.name, { exact, cfg });
    }
  }
  const out = [...byName.values()].map((item) => item.cfg);
  out.sort((a, b) => (a.name < b.name ? -1 : a.name > b.name ? 1 : 0));
  return { status: "ok", configs: out };
}

/** Reads an `mcp.json` or `.mcp.json` file into normalized `McpServerConfig[]`. Returns `[]` if missing/invalid. */
export function readMcpConfigFile(filePath: string): McpServerConfig[] {
  return readMcpConfigFileWithStatus(filePath).configs;
}

/** Atomically writes `<dataDir>/mcp.json` in Claude/Cursor-compatible `{ mcpServers }` JSON format. */
export function writeGlobalMcpConfigFile(filePath: string, configs: readonly McpServerConfig[]): void {
  const mcpServers: Record<string, RawMcpServerEntry> = {};
  for (const cfg of [...configs].sort((a, b) => a.name.localeCompare(b.name))) {
    const entry: RawMcpServerEntry = {
      type: cfg.transport === "http" ? "streamable-http" : "stdio",
      ...(cfg.transport === "stdio" ? { command: cfg.command } : {}),
      ...(cfg.transport === "stdio" && cfg.args !== undefined && cfg.args.length > 0 ? { args: cfg.args } : {}),
      ...(cfg.transport === "stdio" && cfg.env !== undefined && Object.keys(cfg.env).length > 0
        ? { env: cfg.env }
        : {}),
      ...(cfg.transport === "stdio" && cfg.cwd !== undefined ? { cwd: cfg.cwd } : {}),
      ...(cfg.transport === "http" ? { url: cfg.url } : {}),
      ...(cfg.transport === "http" && cfg.headers !== undefined && Object.keys(cfg.headers).length > 0
        ? { headers: cfg.headers }
        : {}),
      enabled: cfg.enabled !== false,
      ...(cfg.disabledTools !== undefined && cfg.disabledTools.length > 0 ? { disabledTools: cfg.disabledTools } : {}),
      ...(cfg.toolLoading !== undefined && cfg.toolLoading !== "auto" ? { toolLoading: cfg.toolLoading } : {}),
      ...(cfg.startupTimeoutSec !== undefined ? { startupTimeoutSec: cfg.startupTimeoutSec } : {}),
      ...(cfg.toolTimeoutSec !== undefined ? { toolTimeoutSec: cfg.toolTimeoutSec } : {}),
      ...(cfg.oauth !== undefined ? { oauth: cfg.oauth } : {}),
    };
    mcpServers[cfg.name] = entry;
  }

  mkdirSync(dirname(filePath), { recursive: true });
  const tmp = `${filePath}.${process.pid}.${Date.now()}.${randomBytes(4).toString("hex")}.tmp`;
  try {
    writeFileSync(tmp, `${JSON.stringify({ mcpServers }, null, 2)}\n`, "utf8");
    renameSync(tmp, filePath);
  } catch (error) {
    try {
      unlinkSync(tmp);
    } catch {
      // Ignore temp cleanup failure.
    }
    throw error;
  }
}

/** Computes a deterministic SHA-256 trust digest over the security-relevant execution fields of a server config. */
export function computeServerTrustDigest(config: McpServerConfig): string {
  const cmpCodeUnit = (a: string, b: string): number => (a < b ? -1 : a > b ? 1 : 0);
  const sortObj = (obj?: Record<string, string>): Array<[string, string]> =>
    obj === undefined ? [] : Object.entries(obj).sort(([a], [b]) => cmpCodeUnit(a, b));
  const canonicalOauth =
    config.oauth === undefined
      ? null
      : {
          enabled: config.oauth.enabled === undefined ? null : config.oauth.enabled === true,
          clientId: config.oauth.clientId?.trim() || null,
          scopes: [...(config.oauth.scopes ?? [])].sort(cmpCodeUnit),
        };
  const canonical = JSON.stringify({
    name: config.name,
    transport: config.transport,
    enabled: config.enabled !== false,
    disabledTools: [...(config.disabledTools ?? [])].sort(cmpCodeUnit),
    command: config.command ?? null,
    args: config.args ?? [],
    env: sortObj(config.env),
    cwd: config.cwd ?? null,
    url: config.url ?? null,
    headers: sortObj(config.headers),
    oauth: canonicalOauth,
  });
  return createHash("sha256").update(canonical).digest("hex");
}

/** Resolves global `<dataDir>/mcp.json` path. */
export function globalMcpConfigPath(dataDir: string): string {
  return join(dataDir, "mcp.json");
}

/** Resolves project `<projectPath>/.mcp.json` path. */
export function projectMcpConfigPath(projectPath: string): string {
  return join(projectPath, ".mcp.json");
}

function sanitizeSegment(raw: string): string {
  const cleaned = raw
    .trim()
    .replace(/[^a-zA-Z0-9_-]+/g, "_")
    .replace(/^_+|_+$/g, "");
  return cleaned === "" ? "x" : cleaned;
}

/**
 * Generates a model-provider-safe MCP tool name `mcp__<server>__<tool>` matching `^[a-zA-Z0-9_-]{1,64}$`,
 * appending a 6-char SHA-256 suffix whenever truncation or collision occurs.
 */
export function sanitizeMcpToolName(
  serverName: string,
  toolName: string,
  usedNames: ReadonlySet<string>,
  serverKey?: string,
): string {
  const base = `mcp__${sanitizeSegment(serverName)}__${sanitizeSegment(toolName)}`;
  if (base.length <= MAX_TOOL_NAME_LEN && !usedNames.has(base)) {
    return base;
  }
  const hashInput = `${serverKey ?? serverName}\0${toolName}`;
  const hash = createHash("sha256").update(hashInput).digest("hex").slice(0, 6);
  const maxPrefix = MAX_TOOL_NAME_LEN - 1 - hash.length;
  const candidate = `${base.slice(0, maxPrefix)}_${hash}`;
  if (!usedNames.has(candidate)) return candidate;
  for (let i = 2; ; i++) {
    const suffix = `_${hash}_${i}`;
    const next = `${base.slice(0, Math.max(1, MAX_TOOL_NAME_LEN - suffix.length))}${suffix}`;
    if (!usedNames.has(next)) return next;
  }
}
