// Tier 1 POSIX OS sandbox builders: macOS Seatbelt (`sandbox-exec` SBPL) & Linux Bubblewrap (`bwrap`).

import { existsSync, lstatSync, mkdirSync, realpathSync } from "node:fs";
import { posix } from "node:path";
import { PROTECTED_AGENT_CONFIG_NAMES } from "@sokami/contracts";
import type { SandboxMode } from "./protocol.ts";

const MANDATORY_PROTECTED_SUBPATHS = [
  ".git/hooks",
  ".git/config",
  ".gitconfig",
  ".gitmodules",
  ...PROTECTED_AGENT_CONFIG_NAMES,
  ".ssh",
  ".aws",
  ".gnupg",
] as const;

const PROTECTED_BWRAP_TARGETS: ReadonlyArray<{ readonly rel: string; readonly underGitDir?: boolean }> = [
  { rel: ".git/hooks", underGitDir: true },
  { rel: ".git/config", underGitDir: true },
  { rel: ".gitconfig" },
  { rel: ".gitmodules" },
  ...PROTECTED_AGENT_CONFIG_NAMES.map((rel) => ({ rel })),
  { rel: ".ssh" },
  { rel: ".aws" },
  { rel: ".gnupg" },
];

function sbplEscape(value: string): string {
  if (/[\0\r\n]/u.test(value)) {
    throw new Error("Sandbox path must not contain NUL, CR, or LF characters");
  }
  return value.replaceAll("\\", "\\\\").replaceAll('"', '\\"');
}

function canonicalOrResolved(p: string): string {
  if (process.platform === "win32") return posix.resolve(p);
  try {
    return realpathSync.native(p);
  } catch {
    return posix.resolve(p);
  }
}

/** Builds a macOS Seatbelt v1 SBPL profile confining writes to `(workspaceRoot, tempDir)` and locking protected paths. */
export function buildMacOsSbplProfile(options: {
  readonly mode: Exclude<SandboxMode, "off">;
  readonly workspaceRoot: string;
  readonly tempDir: string;
  readonly proxyPort?: number;
  readonly allowLocalBinding?: boolean;
}): string {
  const ws = canonicalOrResolved(options.workspaceRoot);
  const tmp = canonicalOrResolved(options.tempDir);
  const lines: string[] = [
    "(version 1)",
    "(deny default)",
    "(allow process-exec)",
    "(allow process-fork)",
    "(allow process-info* (target same-sandbox))",
    "(allow signal (target same-sandbox))",
    "(allow sysctl-read)",
    "(allow user-preference-read)",
    "(allow file-read*)",
    "(allow file-read-metadata (vnode-type DIRECTORY))",
    '(allow file-write* (literal "/dev/null") (literal "/dev/zero") (literal "/dev/tty"))',
  ];

  if (options.proxyPort !== undefined) {
    lines.push(`(allow network-outbound (remote ip "localhost:${options.proxyPort}"))`);
    if (options.allowLocalBinding === true) {
      lines.push('(allow network-bind (local ip "*:*"))');
      lines.push('(allow network-inbound (local ip "*:*"))');
      lines.push('(allow network-outbound (remote ip "localhost:*"))');
    }
  } else {
    lines.push("(allow network*)");
  }

  // Both read-only and workspace-write modes permit writing to the isolated per-session tempDir (aligns with Linux bwrap).
  lines.push(`(allow file-write* (subpath "${sbplEscape(tmp)}"))`);

  if (options.mode === "workspace-write") {
    lines.push(`(allow file-write* (subpath "${sbplEscape(ws)}"))`);
    // Block renaming/replacing/overwriting `.git` itself (including regular `.git` worktree pointer files via
    // `file-write-data`) so `mv .git .git.bak` or `echo gitdir: ... > .git` cannot bypass `.git/hooks` & `.git/config`.
    const gitDir = posix.resolve(ws, ".git");
    lines.push(`(deny file-write-data file-write-unlink file-write-create (literal "${sbplEscape(gitDir)}"))`);
    for (const rel of MANDATORY_PROTECTED_SUBPATHS) {
      const target = posix.resolve(ws, rel);
      lines.push(`(deny file-write* (subpath "${sbplEscape(target)}"))`);
      lines.push(`(deny file-write-unlink file-write-create (literal "${sbplEscape(target)}"))`);
    }
  }

  return lines.join("\n");
}

/** Wraps a command invocation in `/usr/bin/sandbox-exec -p <sbpl>`. */
export function wrapInvocationMacOs(options: {
  readonly mode: Exclude<SandboxMode, "off">;
  readonly workspaceRoot: string;
  readonly tempDir: string;
  readonly executable: string;
  readonly args: readonly string[];
  readonly proxyPort?: number;
}): { readonly executable: string; readonly args: string[]; readonly extraEnv: Record<string, string> } {
  const profile = buildMacOsSbplProfile({
    mode: options.mode,
    workspaceRoot: options.workspaceRoot,
    tempDir: options.tempDir,
    ...(options.proxyPort !== undefined ? { proxyPort: options.proxyPort } : {}),
  });
  return {
    executable: "/usr/bin/sandbox-exec",
    args: ["-p", profile, options.executable, ...options.args],
    extraEnv: options.proxyPort !== undefined ? { JAVA_TOOL_OPTIONS: "-Djava.net.preferIPv4Stack=true" } : {},
  };
}

/** Builds Bubblewrap (`bwrap`) CLI arguments enforcing read-only root + writable `(workspaceRoot, tempDir)` mounts. */
export function buildLinuxBwrapArgs(options: {
  readonly mode: Exclude<SandboxMode, "off">;
  readonly workspaceRoot: string;
  readonly tempDir: string;
  readonly executable: string;
  readonly args: readonly string[];
  readonly unshareNet?: boolean;
}): { readonly executable: string; readonly args: string[] } {
  const ws = canonicalOrResolved(options.workspaceRoot);
  const tmp = canonicalOrResolved(options.tempDir);
  const bwrapArgs: string[] = [
    "--new-session",
    "--die-with-parent",
    "--ro-bind",
    "/",
    "/",
    "--dev",
    "/dev",
    "--proc",
    "/proc",
    "--unshare-pid",
    "--cap-drop",
    "ALL",
  ];
  if (options.unshareNet === true) {
    bwrapArgs.push("--unshare-net");
  }
  if (options.mode === "workspace-write") {
    bwrapArgs.push("--bind", ws, ws);
    bwrapArgs.push("--bind", tmp, tmp);
    // Detect Git worktrees where `.git` is a regular file (not a directory); mounting `.git/config` or
    // `.git/hooks` under a `.git` file causes `bwrap` to abort with ENOTDIR!
    // When `.git` is an existing directory, self-bind it first so `.git` itself is a mountpoint (`rename(".git", ...)`
    // fails with EBUSY while normal git writes to index/objects still succeed), then overlay child locks read-only.
    let gitIsWorktreeFile = false;
    let gitIsDirectory = false;
    const gitPath = posix.resolve(ws, ".git");
    if (process.platform !== "win32") {
      try {
        const st = lstatSync(gitPath);
        gitIsWorktreeFile = st.isFile();
        gitIsDirectory = st.isDirectory();
      } catch {
        gitIsWorktreeFile = false;
        gitIsDirectory = false;
      }
    }
    if (gitIsWorktreeFile) {
      bwrapArgs.push("--ro-bind", gitPath, gitPath);
    } else if (gitIsDirectory) {
      const gitHooksPath = posix.resolve(gitPath, "hooks");
      if (!existsSync(gitHooksPath)) {
        try {
          mkdirSync(gitHooksPath, { recursive: true });
        } catch (err) {
          if ((err as NodeJS.ErrnoException)?.code !== "EROFS") {
            throw err;
          }
        }
      }
      bwrapArgs.push("--bind", gitPath, gitPath);
    }
    for (const entry of PROTECTED_BWRAP_TARGETS) {
      if (gitIsWorktreeFile && entry.underGitDir === true) continue;
      const target = posix.resolve(ws, entry.rel);
      // Use `--ro-bind-try` so bwrap locks existing protected paths read-only without creating empty junk files on disk.
      bwrapArgs.push("--ro-bind-try", target, target);
    }
  } else {
    bwrapArgs.push("--bind", tmp, tmp);
  }
  bwrapArgs.push("--", options.executable, ...options.args);
  return { executable: "bwrap", args: bwrapArgs };
}
