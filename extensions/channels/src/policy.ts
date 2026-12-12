// Strict access policy, burst media coalescer, and workspace-confined MEDIA: attachment extractor.

import { randomInt } from "node:crypto";
import { lstat, realpath } from "node:fs/promises";
import { isAbsolute, relative, resolve, sep } from "node:path";

export type DmPolicy = "allowlist" | "pairing" | "open";
export type GroupPolicy = "disabled" | "mention_only" | "allowlist";

export interface ChannelAccessPolicy {
  readonly dmPolicy: DmPolicy;
  readonly allowFrom: readonly string[];
  readonly groupPolicy: GroupPolicy;
  readonly groupAllowFrom: readonly string[];
}

export const DEFAULT_ACCESS_POLICY: ChannelAccessPolicy = {
  dmPolicy: "allowlist",
  allowFrom: [],
  groupPolicy: "disabled",
  groupAllowFrom: [],
};

export interface InboundAccessCheck {
  readonly isGroup: boolean;
  readonly senderId: string;
  readonly groupId?: string;
  readonly mentionedBot?: boolean;
}

export interface AccessDecision {
  readonly allowed: boolean;
  readonly reason: string;
  readonly requiresPairing?: boolean;
}

/** Fail-closed access evaluation for inbound IM messages. */
export function evaluateAccessPolicy(policy: ChannelAccessPolicy, check: InboundAccessCheck): AccessDecision {
  const sender = check.senderId.trim();
  if (sender === "") {
    return { allowed: false, reason: "Missing sender identity." };
  }

  if (check.isGroup) {
    if (policy.groupPolicy === "disabled") {
      return { allowed: false, reason: "Group messages are disabled by policy." };
    }
    if (
      policy.groupAllowFrom.length > 0 &&
      (check.groupId === undefined || !policy.groupAllowFrom.includes(check.groupId))
    ) {
      return { allowed: false, reason: `Group "${check.groupId ?? ""}" is not in groupAllowFrom.` };
    }
    if (policy.groupPolicy === "mention_only" && check.mentionedBot !== true) {
      return { allowed: false, reason: "Bot was not @mentioned in group message." };
    }
    if (policy.groupPolicy === "allowlist" && !policy.allowFrom.includes(sender)) {
      return { allowed: false, reason: `Sender "${sender}" is not in allowFrom.` };
    }
    return { allowed: true, reason: "group_allowed" };
  }

  // Direct message
  if (policy.dmPolicy === "open") {
    return { allowed: true, reason: "dm_open" };
  }
  if (policy.allowFrom.includes(sender)) {
    return { allowed: true, reason: "dm_allowlisted" };
  }
  if (policy.dmPolicy === "pairing") {
    return { allowed: false, reason: "Sender must complete 6-digit pairing approval.", requiresPairing: true };
  }
  return { allowed: false, reason: `Sender "${sender}" is not in DM allowlist.` };
}

/** Generates a 6-digit numeric pairing code (100000..999999) for safe DM onboarding. */
export function generatePairingCode(): string {
  return String(randomInt(100_000, 1_000_000));
}

export interface CoalescedMessagePart {
  readonly text: string;
  readonly attachments?: readonly string[];
  readonly receivedAt: number;
}

/** Groups burst messages from the same `(channelId, peerId)` within a bounded debounce window. */
export class MediaCoalescer {
  private readonly delayMs: number;
  private readonly maxWaitMs: number;
  private readonly onFlush: (key: string, combinedText: string, attachments: readonly string[]) => void;
  private readonly buffers = new Map<
    string,
    { firstAt: number; parts: CoalescedMessagePart[]; timer: ReturnType<typeof setTimeout> }
  >();

  constructor(options: {
    readonly delayMs?: number;
    readonly maxWaitMs?: number;
    readonly onFlush: (key: string, combinedText: string, attachments: readonly string[]) => void;
  }) {
    this.delayMs = options.delayMs ?? 1_500;
    this.maxWaitMs = options.maxWaitMs ?? 5_000;
    this.onFlush = options.onFlush;
  }

  push(key: string, part: CoalescedMessagePart): void {
    const now = part.receivedAt;
    const existing = this.buffers.get(key);
    if (existing !== undefined) {
      clearTimeout(existing.timer);
      existing.parts.push(part);
      const elapsed = Math.max(0, now - existing.firstAt);
      const wait = Math.max(0, Math.min(this.delayMs, this.maxWaitMs - elapsed));
      existing.timer = setTimeout(() => this.flush(key), wait);
      existing.timer.unref?.();
      return;
    }
    const timer = setTimeout(() => this.flush(key), this.delayMs);
    timer.unref?.();
    this.buffers.set(key, { firstAt: now, parts: [part], timer });
  }

  flush(key: string): void {
    const entry = this.buffers.get(key);
    if (entry === undefined) return;
    clearTimeout(entry.timer);
    this.buffers.delete(key);
    const combinedText = entry.parts
      .map((p) => p.text.trim())
      .filter((t) => t !== "")
      .join("\n");
    const attachments: string[] = [];
    for (const p of entry.parts) {
      if (p.attachments !== undefined) attachments.push(...p.attachments);
    }
    if (combinedText !== "" || attachments.length > 0) {
      this.onFlush(key, combinedText, attachments);
    }
  }

  dispose(): void {
    for (const entry of this.buffers.values()) clearTimeout(entry.timer);
    this.buffers.clear();
  }
}

const MAX_MEDIA_FILE_BYTES = 20 * 1024 * 1024;
const SENSITIVE_DIR_SEGMENTS: ReadonlySet<string> = new Set([".git", ".ssh", ".aws", ".gnupg", ".kube", ".docker"]);
const SENSITIVE_FILE_RE =
  /^(?:\.env(?:\..+)?|\.npmrc|\.netrc|id_(?:rsa|ed25519|ecdsa|dsa)(?:\..+)?|credentials\.json|secrets?\.json|.*\.(?:pem|key|p12|pfx|jks|kdbx))$/i;

/** Returns `true` if any path segment or basename targets sensitive credentials, VCS internals, or private keys. */
export function isSensitiveMediaPath(candidate: string): boolean {
  const segments = candidate.split(/[\\/]+/).filter(Boolean);
  if (segments.length === 0) return true;
  for (let i = 0; i < segments.length; i += 1) {
    const seg = (segments[i] ?? "").toLowerCase();
    if (SENSITIVE_DIR_SEGMENTS.has(seg)) return true;
  }
  const base = segments[segments.length - 1] ?? "";
  return SENSITIVE_FILE_RE.test(base);
}

export interface SafeMediaDirective {
  readonly rawPath: string;
  readonly resolvedPath: string;
  readonly sizeBytes: number;
}

/**
 * Extracts `MEDIA:<path>` directives from assistant text and validates every file strictly inside `workspaceRoot`
 * (blocking traversal, symlinks escaping root, `.env`/`.git`/`.ssh`/keys, and files >20 MiB).
 */
export async function extractSafeMediaDirectives(
  text: string,
  workspaceRoot: string,
): Promise<{
  readonly cleanedText: string;
  readonly media: readonly SafeMediaDirective[];
  readonly rejected: readonly string[];
}> {
  const realRoot = await realpath(workspaceRoot).catch(() => null);
  const media: SafeMediaDirective[] = [];
  const rejected: string[] = [];
  const keptLines: string[] = [];

  for (const line of text.split(/\r?\n/)) {
    const match = /^\s*MEDIA:\s*(.+?)\s*$/.exec(line);
    if (match === null) {
      keptLines.push(line);
      continue;
    }
    const rawPath = (match[1] ?? "").replace(/^["']|["']$/g, "").trim();
    if (rawPath === "" || realRoot === null) {
      rejected.push(rawPath || "(empty)");
      continue;
    }
    if (isSensitiveMediaPath(rawPath)) {
      rejected.push(rawPath);
      continue;
    }
    const abs = isAbsolute(rawPath) ? resolve(rawPath) : resolve(workspaceRoot, rawPath);
    const lst = await lstat(abs).catch(() => null);
    if (lst === null || lst.isSymbolicLink() || !lst.isFile() || lst.size > MAX_MEDIA_FILE_BYTES) {
      rejected.push(rawPath);
      continue;
    }
    const realTarget = await realpath(abs).catch(() => null);
    if (realTarget === null) {
      rejected.push(rawPath);
      continue;
    }
    const cmpRoot = process.platform === "win32" ? realRoot.toLowerCase() : realRoot;
    const cmpTarget = process.platform === "win32" ? realTarget.toLowerCase() : realTarget;
    if (cmpTarget !== cmpRoot && !cmpTarget.startsWith(`${cmpRoot}${sep}`)) {
      rejected.push(rawPath);
      continue;
    }
    const relTarget = relative(realRoot, realTarget);
    if (isSensitiveMediaPath(relTarget) || isSensitiveMediaPath(realTarget)) {
      rejected.push(rawPath);
      continue;
    }
    media.push({ rawPath, resolvedPath: realTarget, sizeBytes: lst.size });
  }

  return { cleanedText: keptLines.join("\n").trim(), media, rejected };
}
