// Tier 1 Windows Zero-UAC Sandbox via `koffi` (MIT clean-room implementation inspired by DSH `sandbox-windows-acl`):
// - Deterministic synthetic capability SIDs under `SECURITY_NON_UNIQUE_AUTHORITY` (`S-1-4-a-b` standing workspace,
//   `S-1-4-a-b-1` revocable private temp).
// - Per-path `LockFileEx` serialized DACL + Low Mandatory Label (`S-1-16-4096`, `NO_WRITE_UP`) grants with O(1)
//   idempotent fast-skip and ambient Everyone `FILE_DELETE_CHILD` container-only deny.
// - `CreateRestrictedToken(DISABLE_MAX_PRIVILEGE | WRITE_RESTRICTED)` + `TokenDefaultDacl` merge + Low Integrity
//   + `CreateProcessAsUserW` in a `JOB_OBJECT_LIMIT_KILL_ON_JOB_CLOSE` Job Object with inherited stdio.

import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import { existsSync, lstatSync, mkdirSync, realpathSync } from "node:fs";
import { dirname, isAbsolute, join, resolve, win32 } from "node:path";
import { PROTECTED_AGENT_CONFIG_NAMES } from "@sokami/contracts";

export const WIN32_PROCESS_QUERY_INFORMATION = 0x0400;
export const WIN32_TOKEN_ASSIGN_PRIMARY = 0x0001;
export const WIN32_TOKEN_DUPLICATE = 0x0002;
export const WIN32_TOKEN_QUERY = 0x0008;
export const WIN32_TOKEN_ADJUST_DEFAULT = 0x0080;
export const WIN32_DISABLE_MAX_PRIVILEGE = 0x1;
export const WIN32_WRITE_RESTRICTED = 0x8;
export const WIN32_SE_GROUP_LOGON_ID = 0xc0000000;
export const WIN32_SE_GROUP_INTEGRITY = 0x20;
export const WIN32_TOKEN_USER = 1;
export const WIN32_TOKEN_GROUPS = 2;
export const WIN32_TOKEN_DEFAULT_DACL = 6;
export const WIN32_TOKEN_INTEGRITY_LEVEL = 25;
export const WIN32_WRITE_OWNER = 0x00080000;
export const WIN32_WIN_WORLD_SID = 1;
export const WIN32_WIN_LOW_LABEL_SID = 66;
export const WIN32_FILE_DELETE_CHILD = 0x40;
export const WIN32_DELETE = 0x00010000;
export const WIN32_GRANT_WRITE_MASK = 0x110156; // (FILE_GENERIC_WRITE | DELETE | FILE_DELETE_CHILD) & ~STANDARD_RIGHTS_WRITE
export const WIN32_GRANT_READ_EXECUTE_MASK = 0x1200a9; // FILE_GENERIC_READ | FILE_GENERIC_EXECUTE (strictly zero write/delete bits)
export const WIN32_PROTECTED_SUBPATHS = [
  ".git/hooks",
  ".git/config",
  ".gitmodules",
  ".gitconfig",
  ...PROTECTED_AGENT_CONFIG_NAMES,
  ".ssh",
  ".aws",
  ".gnupg",
] as const;

/** Normalizes any absolute Windows path with `\\?\` / `\\?\UNC\` so Win32 ACL APIs support >260-char paths (F-P1-22). */
export function toWin32LongApiPath(targetPath: string): string {
  return win32.toNamespacedPath(targetPath);
}
export const WIN32_FILE_ALL_ACCESS = 0x1f01ff;
export const WIN32_SUB_CONTAINERS_AND_OBJECTS_INHERIT = 0x3;
export const WIN32_CONTAINER_INHERIT_ACE = 0x2;
export const WIN32_LOW_MANDATORY_LABEL_SID = "S-1-16-4096";
export const WIN32_JOB_OBJECT_LIMIT_KILL_ON_JOB_CLOSE = 0x2000;

const DACL_SECURITY_INFORMATION = 0x00000004;
const LABEL_SECURITY_INFORMATION = 0x00000010;
const SYSTEM_MANDATORY_LABEL_ACE_TYPE = 0x11;
const SYSTEM_MANDATORY_LABEL_NO_WRITE_UP = 0x00000001;
const ACCESS_ALLOWED_ACE_TYPE = 0;
const ACCESS_DENIED_ACE_TYPE = 1;
const INHERITED_ACE = 0x10;
const MAXDWORD = 0xffffffff;
const ACL_REVISION = 2;
const ACL_HEADER_SIZE = 8;
const MANDATORY_ACE_OVERHEAD = 8;
const LPTR = 0x0040;
const SE_FILE_OBJECT = 1;
const TRUSTEE_IS_UNKNOWN = 0;
const TRUSTEE_IS_SID = 0;
const NO_MULTIPLE_TRUSTEE = 0;
const GRANT_ACCESS = 1;
const DENY_ACCESS = 3;
const ERROR_SUCCESS = 0;
const ERROR_ACCESS_DENIED = 5;
const GENERIC_READ = 0x80000000;
const GENERIC_WRITE = 0x40000000;
const FILE_SHARE_READ = 0x00000001;
const FILE_SHARE_WRITE = 0x00000002;
const OPEN_ALWAYS = 4;
const LOCKFILE_EXCLUSIVE_LOCK = 0x2;
const SECURITY_MAX_SID_SIZE = 68;
const SID_MAX_SUB_AUTHORITIES = 15;
const SID_AND_ATTRIBUTES_SIZE = 16;
const TOKEN_GROUPS_OFFSET = 8;
const TOKEN_MANDATORY_LABEL_SIZE = 16;
const EXPLICIT_ACCESS_W_SIZE = 48;
const STARTF_USESTDHANDLES = 0x00000100;
const STARTF_USESHOWWINDOW = 0x00000001;
const SW_HIDE = 0;
const HANDLE_FLAG_INHERIT = 0x1;
const CREATE_SUSPENDED = 0x4;
const INFINITE = 0xffffffff;
const STD_INPUT_HANDLE = -10;
const STD_OUTPUT_HANDLE = -11;
const STD_ERROR_HANDLE = -12;
const JOB_OBJECT_EXTENDED_LIMIT_INFO_CLASS = 9;
const JOB_OBJECT_EXTENDED_LIMIT_SIZE = 144;
const JOB_OBJECT_EXTENDED_LIMIT_FLAGS_OFFSET = 16;
const STARTUPINFOW_SIZE = 104;
const PROCESS_INFORMATION_SIZE = 24;

type KoffiModule = typeof import("koffi")["default"];

/**
 * Derives a deterministic synthetic capability SID under `SECURITY_NON_UNIQUE_AUTHORITY` (`S-1-4-...`):
 * - `workspace`: `S-1-4-<a1>-<a2>` (standing reuse cache; kept across runs for O(1) idempotency).
 * - `temp`: `S-1-4-<a1>-<a2>-1` (3rd subauthority domain-separates revocable per-session temp grants).
 */
export function computeCapabilitySid(kind: "workspace" | "temp", targetPath: string): string {
  let canonical: string;
  try {
    canonical = realpathSync.native(targetPath);
  } catch {
    canonical = resolve(targetPath);
  }
  const normalized = process.platform === "win32" ? canonical.toLowerCase() : canonical;
  const input = kind === "temp" ? `temp\0${normalized}` : normalized;
  const digest = createHash("sha256").update(input, "utf8").digest();
  const maxSub = 0x3fffffff; // 2^30 - 1
  const first = (digest.readUInt32LE(0) % maxSub) + 1;
  const second = (digest.readUInt32LE(4) % maxSub) + 1;
  return kind === "temp" ? `S-1-4-${first}-${second}-1` : `S-1-4-${first}-${second}`;
}

/** Rejects overlap between a revocable private temp directory and any standing writable workspace directory. */
export function assertDisjointSandboxPaths(workspaceRoot: string, privateTempDir: string): void {
  const isWin =
    process.platform === "win32" || /^[a-zA-Z]:[\\/]/u.test(workspaceRoot) || /^[a-zA-Z]:[\\/]/u.test(privateTempDir);
  const norm = (p: string): string => {
    let r: string;
    if (isWin && process.platform !== "win32") {
      r = win32.resolve(p);
    } else {
      try {
        r = realpathSync.native(p);
      } catch {
        r = resolve(p);
      }
    }
    const clean = r.replace(/[\\/]+$/u, "");
    return isWin ? clean.toLowerCase() : clean;
  };
  const ws = norm(workspaceRoot);
  const tmp = norm(privateTempDir);
  const sep = isWin ? "\\" : "/";
  if (ws === tmp || tmp.startsWith(`${ws}${sep}`) || ws.startsWith(`${tmp}${sep}`)) {
    throw new Error(`Sandbox private temp dir "${privateTempDir}" must not overlap workspace "${workspaceRoot}"`);
  }
}

/** Allocates an isolated per-session temporary directory disjoint from `workspaceRoot`. */
export function ensurePrivateSessionTempDir(baseRoot: string, sessionId: string, workspaceRoot?: string): string {
  const sanitized = sessionId.replace(/[^a-zA-Z0-9_-]/gu, "_") || "session";
  const safeId =
    sanitized.length > 48
      ? `${sanitized.slice(0, 48)}_${createHash("sha256").update(sessionId, "utf8").digest("hex").slice(0, 12)}`
      : sanitized;
  const dir = join(baseRoot, "sandbox-tmp", safeId);
  if (workspaceRoot !== undefined && workspaceRoot !== "") {
    assertDisjointSandboxPaths(workspaceRoot, dir);
  }
  mkdirSync(dir, { recursive: true });
  return dir;
}

/** Quotes one argv token strictly according to Windows `CommandLineToArgvW` rules. */
export function quoteWindowsArg(arg: string): string {
  if (arg === "") return '""';
  if (!/[\s"]/u.test(arg)) return arg;
  let quoted = '"';
  for (let i = 0; i < arg.length; i += 1) {
    let backslashes = 0;
    while (i < arg.length && arg.charAt(i) === "\\") {
      backslashes += 1;
      i += 1;
    }
    if (i === arg.length) {
      quoted += "\\".repeat(backslashes * 2);
    } else if (arg.charAt(i) === '"') {
      quoted += `${"\\".repeat(backslashes * 2 + 1)}"`;
    } else {
      quoted += `${"\\".repeat(backslashes)}${arg.charAt(i)}`;
    }
  }
  return `${quoted}"`;
}

/** Joins `(program, args)` into a `CreateProcessAsUserW` command line string. */
export function buildWindowsCommandLine(program: string, args: readonly string[]): string {
  // `cmd.exe /s /c "<raw>"` strips only the outermost quotes and does NOT unescape `\"` like CommandLineToArgvW.
  if (
    /(?:^|[\\/])cmd(?:\.exe)?$/iu.test(program) &&
    args.length >= 2 &&
    args[args.length - 2]?.toLowerCase() === "/c"
  ) {
    const rawCmd = args[args.length - 1] ?? "";
    if (!/[\r\n\0]/u.test(rawCmd)) {
      const prefix = [program, ...args.slice(0, -1)].map(quoteWindowsArg).join(" ");
      return `${prefix} ${rawCmd}`;
    }
  }
  return [program, ...args].map(quoteWindowsArg).join(" ");
}

export type WinAclRunnerTarget =
  | { readonly kind: "native-exe"; readonly executable: string }
  | { readonly kind: "node-script"; readonly executable: string; readonly scriptPath: string };

/** Resolves the companion `win-acl-runner` script path across both dev TS source and bundled `out/main/` builds. */
export function resolveWinAclRunnerPath(): string | null {
  const baseDir = import.meta.dirname;
  const candidates = [
    join(baseDir, "win-acl-runner.ts"),
    join(baseDir, "win-acl-runner.js"),
    join(baseDir, "win-acl-runner.mjs"),
    join(baseDir, "win-acl-runner.cjs"),
  ];
  for (const candidate of candidates) {
    if (existsSync(candidate)) return candidate;
  }
  return null;
}

function findNodeOnWindowsPath(): string | null {
  const pathKey = Object.keys(process.env).find((k) => k.toLowerCase() === "path") ?? "PATH";
  const rawPath = process.env[pathKey] ?? "";
  for (const rawSeg of rawPath.split(";")) {
    const dir = rawSeg.trim().replace(/^"|"$/gu, "");
    if (dir === "" || !isAbsolute(dir)) continue;
    const candidate = join(dir, "node.exe");
    if (existsSync(candidate)) return candidate;
  }
  return null;
}

/**
 * Resolves a runnable Windows restricted-token launcher that works cleanly even when Electron's
 * `electronFuses.runAsNode` is disabled (`false`):
 * 1. Standalone native `sokami-win-sandbox.exe` (packed in `resources/sandbox/` or `apps/desktop/out/sandbox/`).
 * 2. Unpacked (non-ASAR) `win-acl-runner.{ts,js}` launched via genuine `node.exe` (never `Sokami.exe + ELECTRON_RUN_AS_NODE`).
 */
export function resolveWinAclRunner(): WinAclRunnerTarget | null {
  const baseDir = import.meta.dirname;
  const resourcesPath = (process as { resourcesPath?: string }).resourcesPath;
  const exeCandidates: string[] = [];
  if (typeof resourcesPath === "string" && resourcesPath !== "") {
    exeCandidates.push(join(resourcesPath, "sandbox", "sokami-win-sandbox.exe"));
  }
  exeCandidates.push(
    join(baseDir, "sokami-win-sandbox.exe"),
    join(baseDir, "..", "sandbox", "sokami-win-sandbox.exe"),
    join(baseDir, "..", "bin", "sokami-win-sandbox.exe"),
    resolve(baseDir, "..", "..", "..", "..", "apps", "desktop", "out", "sandbox", "sokami-win-sandbox.exe"),
  );
  for (const exe of exeCandidates) {
    if (!/\.asar(?:[\\/]|$)/iu.test(exe) && existsSync(exe)) {
      return { kind: "native-exe", executable: exe };
    }
  }

  const scriptPath = resolveWinAclRunnerPath();
  if (scriptPath === null || /\.asar(?:[\\/]|$)/iu.test(scriptPath)) {
    return null;
  }
  const nodeExe = "electron" in process.versions ? findNodeOnWindowsPath() : process.execPath;
  if (nodeExe === null) return null;
  return { kind: "node-script", executable: nodeExe, scriptPath };
}

interface Win32AclFfi {
  readonly koffi: KoffiModule;
  readonly PVOID: ReturnType<KoffiModule["pointer"]>;
  readonly STARTUPINFOW: ReturnType<KoffiModule["struct"]>;
  readonly PROCESS_INFORMATION: ReturnType<KoffiModule["struct"]>;
  readonly GetLastError: () => number;
  readonly CloseHandle: (h: unknown) => number;
  readonly OpenProcess: (access: number, inherit: number, pid: number) => unknown;
  readonly OpenProcessToken: (proc: unknown, access: number, outTok: unknown) => number;
  readonly LocalAlloc: (flags: number, bytes: number) => unknown;
  readonly LocalFree: (ptr: unknown) => unknown;
  readonly ConvertStringSidToSidW: (sidStr: string, outPtr: unknown) => number;
  readonly CreateWellKnownSid: (type: number, domainSid: null, sid: unknown, size: unknown) => number;
  readonly IsValidSid: (sid: unknown) => number;
  readonly GetLengthSid: (sid: unknown) => number;
  readonly CopySid: (len: number, dst: unknown, src: unknown) => number;
  readonly GetTokenInformation: (tok: unknown, cls: number, buf: Buffer | null, len: number, needed: unknown) => number;
  readonly SetTokenInformation: (tok: unknown, cls: number, buf: Buffer, len: number) => number;
  readonly CreateRestrictedToken: (
    existing: unknown,
    flags: number,
    disableCount: number,
    disableSids: null,
    delPrivCount: number,
    delPrivs: null,
    restrictCount: number,
    restrictSids: Buffer,
    outTok: unknown,
  ) => number;
  readonly SetEntriesInAclW: (count: number, entries: Buffer, oldAcl: unknown, outAcl: unknown) => number;
  readonly InitializeAcl: (acl: unknown, len: number, rev: number) => number;
  readonly AddAce: (acl: unknown, rev: number, index: number, aceList: Buffer, aceListLen: number) => number;
  readonly AddMandatoryAce: (acl: unknown, rev: number, flags: number, policy: number, sid: unknown) => number;
  readonly GetNamedSecurityInfoW: (
    path: string,
    objType: number,
    secInfo: number,
    owner: unknown,
    group: unknown,
    dacl: unknown,
    sacl: unknown,
    sd: unknown,
  ) => number;
  readonly SetNamedSecurityInfoW: (
    path: string,
    objType: number,
    secInfo: number,
    owner: null,
    group: null,
    dacl: unknown,
    sacl: unknown,
  ) => number;
  readonly CreateFileW: (
    name: string,
    access: number,
    share: number,
    sa: null,
    disp: number,
    flags: number,
    tpl: null,
  ) => unknown;
  readonly LockFileEx: (h: unknown, flags: number, res: number, lo: number, hi: number, ov: unknown) => number;
  readonly UnlockFileEx: (h: unknown, res: number, lo: number, hi: number, ov: unknown) => number;
  readonly SetEnvironmentVariableW: (name: string, value: string | null) => number;
  readonly SetConsoleCtrlHandler: (handler: null, add: number) => number;
  readonly GetStdHandle: (selector: number) => unknown;
  readonly SetHandleInformation: (h: unknown, mask: number, flags: number) => number;
  readonly CreateJobObjectW: (sa: null, name: null) => unknown;
  readonly SetInformationJobObject: (job: unknown, cls: number, info: Buffer, len: number) => number;
  readonly AssignProcessToJobObject: (job: unknown, proc: unknown) => number;
  readonly CreateProcessAsUserW: (
    tok: unknown,
    appName: string | null,
    cmdLine: string,
    procAttr: null,
    threadAttr: null,
    inheritHandles: number,
    creationFlags: number,
    env: null,
    cwd: string | null,
    si: unknown,
    pi: unknown,
  ) => number;
  readonly ResumeThread: (hThread: unknown) => number;
  readonly WaitForSingleObject: (h: unknown, ms: number) => number;
  readonly GetExitCodeProcess: (h: unknown, outCode: unknown) => number;
  readonly TerminateProcess: (h: unknown, code: number) => number;
  readonly GetCurrentThreadId: () => number;
  readonly GetThreadDesktop: (tid: number) => unknown;
  readonly GetUserObjectInformationW: (obj: unknown, idx: number, buf: Buffer, len: number, needed: unknown) => number;
}

let cachedFfi: Win32AclFfi | null | undefined;

function ptrAddr(koffi: KoffiModule, ptr: unknown): bigint {
  if (typeof ptr === "bigint") return ptr;
  if (ptr === null || ptr === undefined) return 0n;
  return koffi.address(ptr);
}

function isNullPtr(koffi: KoffiModule, ptr: unknown): boolean {
  return ptr === null || ptr === undefined || ptrAddr(koffi, ptr) === 0n;
}

function isInvalidHandle(koffi: KoffiModule, handle: unknown): boolean {
  if (isNullPtr(koffi, handle)) return true;
  const addr = ptrAddr(koffi, handle);
  return addr === 0xffffffffffffffffn || addr === -1n;
}

async function loadWin32AclFfi(): Promise<Win32AclFfi | null> {
  if (process.platform !== "win32") return null;
  if (cachedFfi !== undefined) return cachedFfi;
  try {
    const koffiMod = await import("koffi");
    const koffi = (koffiMod.default ?? koffiMod) as KoffiModule;
    const kernel32 = koffi.load("kernel32.dll");
    const advapi32 = koffi.load("advapi32.dll");
    const user32 = koffi.load("user32.dll");
    const PVOID = koffi.pointer("void");
    const PPVOID = koffi.pointer(PVOID);
    const PUINT32 = koffi.pointer("uint32");
    const STARTUPINFOW = koffi.struct("SOKAMI_WINACL_STARTUPINFOW", {
      cb: "uint32",
      lpReserved: "str16",
      lpDesktop: "str16",
      lpTitle: "str16",
      dwX: "uint32",
      dwY: "uint32",
      dwXSize: "uint32",
      dwYSize: "uint32",
      dwXCountChars: "uint32",
      dwYCountChars: "uint32",
      dwFillAttribute: "uint32",
      dwFlags: "uint32",
      wShowWindow: "uint16",
      cbReserved2: "uint16",
      lpReserved2: koffi.pointer("uint8"),
      hStdInput: PVOID,
      hStdOutput: PVOID,
      hStdError: PVOID,
    });
    const PROCESS_INFORMATION = koffi.struct("SOKAMI_WINACL_PROCESS_INFORMATION", {
      hProcess: PVOID,
      hThread: PVOID,
      dwProcessId: "uint32",
      dwThreadId: "uint32",
    });
    if (koffi.sizeof(STARTUPINFOW) !== STARTUPINFOW_SIZE) {
      throw new Error(`STARTUPINFOW size mismatch: ${koffi.sizeof(STARTUPINFOW)}`);
    }
    if (koffi.sizeof(PROCESS_INFORMATION) !== PROCESS_INFORMATION_SIZE) {
      throw new Error(`PROCESS_INFORMATION size mismatch: ${koffi.sizeof(PROCESS_INFORMATION)}`);
    }

    cachedFfi = {
      koffi,
      PVOID,
      STARTUPINFOW,
      PROCESS_INFORMATION,
      GetLastError: kernel32.func("__stdcall", "GetLastError", "uint32", []),
      CloseHandle: kernel32.func("__stdcall", "CloseHandle", "int", [PVOID]),
      OpenProcess: kernel32.func("__stdcall", "OpenProcess", PVOID, ["uint32", "int", "uint32"]),
      OpenProcessToken: advapi32.func("__stdcall", "OpenProcessToken", "int", [PVOID, "uint32", PPVOID]),
      LocalAlloc: kernel32.func("__stdcall", "LocalAlloc", PVOID, ["uint32", "size_t"]),
      LocalFree: kernel32.func("__stdcall", "LocalFree", PVOID, [PVOID]),
      ConvertStringSidToSidW: advapi32.func("__stdcall", "ConvertStringSidToSidW", "int", ["str16", PPVOID]),
      CreateWellKnownSid: advapi32.func("__stdcall", "CreateWellKnownSid", "int", ["int", PVOID, PVOID, PUINT32]),
      IsValidSid: advapi32.func("__stdcall", "IsValidSid", "int", [PVOID]),
      GetLengthSid: advapi32.func("__stdcall", "GetLengthSid", "uint32", [PVOID]),
      CopySid: advapi32.func("__stdcall", "CopySid", "int", ["uint32", PVOID, PVOID]),
      GetTokenInformation: advapi32.func("__stdcall", "GetTokenInformation", "int", [
        PVOID,
        "int",
        PVOID,
        "uint32",
        PUINT32,
      ]),
      SetTokenInformation: advapi32.func("__stdcall", "SetTokenInformation", "int", [PVOID, "int", PVOID, "uint32"]),
      CreateRestrictedToken: advapi32.func("__stdcall", "CreateRestrictedToken", "int", [
        PVOID,
        "uint32",
        "uint32",
        PVOID,
        "uint32",
        PVOID,
        "uint32",
        PVOID,
        PPVOID,
      ]),
      SetEntriesInAclW: advapi32.func("__stdcall", "SetEntriesInAclW", "uint32", ["uint32", PVOID, PVOID, PPVOID]),
      InitializeAcl: advapi32.func("__stdcall", "InitializeAcl", "int", [PVOID, "uint32", "uint32"]),
      AddAce: advapi32.func("__stdcall", "AddAce", "int", [PVOID, "uint32", "uint32", PVOID, "uint32"]),
      AddMandatoryAce: advapi32.func("__stdcall", "AddMandatoryAce", "int", [
        PVOID,
        "uint32",
        "uint32",
        "uint32",
        PVOID,
      ]),
      GetNamedSecurityInfoW: advapi32.func("__stdcall", "GetNamedSecurityInfoW", "uint32", [
        "str16",
        "int",
        "uint32",
        PPVOID,
        PPVOID,
        PPVOID,
        PPVOID,
        PPVOID,
      ]),
      SetNamedSecurityInfoW: advapi32.func("__stdcall", "SetNamedSecurityInfoW", "uint32", [
        "str16",
        "int",
        "uint32",
        PVOID,
        PVOID,
        PVOID,
        PVOID,
      ]),
      CreateFileW: kernel32.func("__stdcall", "CreateFileW", PVOID, [
        "str16",
        "uint32",
        "uint32",
        PVOID,
        "uint32",
        "uint32",
        PVOID,
      ]),
      LockFileEx: kernel32.func("__stdcall", "LockFileEx", "int", [
        PVOID,
        "uint32",
        "uint32",
        "uint32",
        "uint32",
        PVOID,
      ]),
      UnlockFileEx: kernel32.func("__stdcall", "UnlockFileEx", "int", [PVOID, "uint32", "uint32", "uint32", PVOID]),
      SetEnvironmentVariableW: kernel32.func("__stdcall", "SetEnvironmentVariableW", "int", ["str16", "str16"]),
      SetConsoleCtrlHandler: kernel32.func("__stdcall", "SetConsoleCtrlHandler", "int", [PVOID, "int"]),
      GetStdHandle: kernel32.func("__stdcall", "GetStdHandle", PVOID, ["int"]),
      SetHandleInformation: kernel32.func("__stdcall", "SetHandleInformation", "int", [PVOID, "uint32", "uint32"]),
      CreateJobObjectW: kernel32.func("__stdcall", "CreateJobObjectW", PVOID, [PVOID, PVOID]),
      SetInformationJobObject: kernel32.func("__stdcall", "SetInformationJobObject", "int", [
        PVOID,
        "int",
        PVOID,
        "uint32",
      ]),
      AssignProcessToJobObject: kernel32.func("__stdcall", "AssignProcessToJobObject", "int", [PVOID, PVOID]),
      CreateProcessAsUserW: advapi32.func("__stdcall", "CreateProcessAsUserW", "int", [
        PVOID,
        "str16",
        "str16",
        PVOID,
        PVOID,
        "int",
        "uint32",
        PVOID,
        "str16",
        koffi.pointer(STARTUPINFOW),
        koffi.pointer(PROCESS_INFORMATION),
      ]),
      ResumeThread: kernel32.func("__stdcall", "ResumeThread", "uint32", [PVOID]),
      WaitForSingleObject: kernel32.func("__stdcall", "WaitForSingleObject", "uint32", [PVOID, "uint32"]),
      GetExitCodeProcess: kernel32.func("__stdcall", "GetExitCodeProcess", "int", [PVOID, PUINT32]),
      TerminateProcess: kernel32.func("__stdcall", "TerminateProcess", "int", [PVOID, "uint32"]),
      GetCurrentThreadId: kernel32.func("__stdcall", "GetCurrentThreadId", "uint32", []),
      GetThreadDesktop: user32.func("__stdcall", "GetThreadDesktop", PVOID, ["uint32"]),
      GetUserObjectInformationW: user32.func("__stdcall", "GetUserObjectInformationW", "int", [
        PVOID,
        "int",
        PVOID,
        "uint32",
        PUINT32,
      ]),
    };
    return cachedFfi;
  } catch {
    cachedFfi = null;
    return null;
  }
}

function allocPtrSlot(ffi: Win32AclFfi): unknown {
  return ffi.koffi.alloc(ffi.PVOID, 1);
}

function allocUint32(ffi: Win32AclFfi): unknown {
  return ffi.koffi.alloc("uint32", 1);
}

function decodePtrSlot(ffi: Win32AclFfi, slot: unknown): unknown | null {
  const val = ffi.koffi.decode(slot, ffi.PVOID);
  return isNullPtr(ffi.koffi, val) ? null : val;
}

function decodePtrAt(ffi: Win32AclFfi, buf: Buffer, offset: number): unknown | null {
  const val = ffi.koffi.decode(buf, offset, ffi.PVOID);
  return isNullPtr(ffi.koffi, val) ? null : val;
}

function decodeU8(ffi: Win32AclFfi, ptr: unknown, offset: number): number {
  return ffi.koffi.decode(ptr, offset, "uint8") as number;
}

function decodeU16(ffi: Win32AclFfi, ptr: unknown, offset: number): number {
  return ffi.koffi.decode(ptr, offset, "uint16") as number;
}

function decodeU32(ffi: Win32AclFfi, ptr: unknown, offset: number): number {
  return ffi.koffi.decode(ptr, offset, "uint32") as number;
}

function sameSidAt(ffi: Win32AclFfi, left: unknown, leftOff: number, right: unknown, rightOff: number): boolean {
  if (decodeU8(ffi, left, leftOff) !== decodeU8(ffi, right, rightOff)) return false;
  const lc = decodeU8(ffi, left, leftOff + 1);
  const rc = decodeU8(ffi, right, rightOff + 1);
  if (lc !== rc || lc > SID_MAX_SUB_AUTHORITIES) return false;
  for (let i = 0; i < 6; i += 1) {
    if (decodeU8(ffi, left, leftOff + 2 + i) !== decodeU8(ffi, right, rightOff + 2 + i)) return false;
  }
  for (let i = 0; i < lc; i += 1) {
    if (decodeU32(ffi, left, leftOff + 8 + i * 4) !== decodeU32(ffi, right, rightOff + 8 + i * 4)) return false;
  }
  return true;
}

function buildExplicitAccess(
  ffi: Win32AclFfi,
  sidPtr: unknown,
  mode: number,
  permissions: number,
  inheritance: number = WIN32_SUB_CONTAINERS_AND_OBJECTS_INHERIT,
): Buffer {
  const entry = Buffer.alloc(EXPLICIT_ACCESS_W_SIZE);
  entry.writeUInt32LE(permissions >>> 0, 0);
  entry.writeUInt32LE(mode >>> 0, 4);
  entry.writeUInt32LE(inheritance >>> 0, 8);
  entry.writeUInt32LE(NO_MULTIPLE_TRUSTEE, 24);
  entry.writeUInt32LE(TRUSTEE_IS_SID, 28);
  entry.writeUInt32LE(TRUSTEE_IS_UNKNOWN, 32);
  entry.writeBigUInt64LE(ptrAddr(ffi.koffi, sidPtr), 40);
  return entry;
}

function convertStringSid(ffi: Win32AclFfi, sidStr: string): unknown {
  const slot = allocPtrSlot(ffi);
  try {
    if (ffi.ConvertStringSidToSidW(sidStr, slot) === 0) {
      throw new Error(`ConvertStringSidToSidW(${sidStr}) failed: Win32 ${ffi.GetLastError()}`);
    }
    const ptr = decodePtrSlot(ffi, slot);
    if (ptr === null || ffi.IsValidSid(ptr) === 0) {
      if (ptr !== null) ffi.LocalFree(ptr);
      throw new Error(`ConvertStringSidToSidW(${sidStr}) produced invalid SID`);
    }
    return ptr;
  } finally {
    ffi.koffi.free(slot);
  }
}

function makeWellKnownSid(ffi: Win32AclFfi, sidType: number): unknown {
  const sid = ffi.koffi.alloc("uint8", SECURITY_MAX_SID_SIZE);
  const sizeSlot = allocUint32(ffi);
  try {
    ffi.koffi.encode(sizeSlot, "uint32", SECURITY_MAX_SID_SIZE);
    if (ffi.CreateWellKnownSid(sidType, null, sid, sizeSlot) === 0) {
      ffi.koffi.free(sid);
      throw new Error(`CreateWellKnownSid(${sidType}) failed: Win32 ${ffi.GetLastError()}`);
    }
    if (ffi.IsValidSid(sid) === 0) {
      ffi.koffi.free(sid);
      throw new Error(`CreateWellKnownSid(${sidType}) produced invalid SID`);
    }
    return sid;
  } finally {
    ffi.koffi.free(sizeSlot);
  }
}

function withPathLock<T>(ffi: Win32AclFfi, targetPath: string, lockDir: string, action: () => T): T {
  const digest = createHash("sha256").update(targetPath.toLowerCase()).digest("hex").slice(0, 16);
  const lockPath = join(lockDir, `${digest}.lock`);
  mkdirSync(dirname(lockPath), { recursive: true });
  const handle = ffi.CreateFileW(
    toWin32LongApiPath(lockPath),
    GENERIC_READ | GENERIC_WRITE,
    FILE_SHARE_READ | FILE_SHARE_WRITE,
    null,
    OPEN_ALWAYS,
    0,
    null,
  );
  if (isInvalidHandle(ffi.koffi, handle)) {
    throw new Error(`CreateFileW(${lockPath}) failed: Win32 ${ffi.GetLastError()}`);
  }
  const overlapped = ffi.koffi.alloc("uint8", 32);
  try {
    if (ffi.LockFileEx(handle, LOCKFILE_EXCLUSIVE_LOCK, 0, 1, 0, overlapped) === 0) {
      const code = ffi.GetLastError();
      ffi.CloseHandle(handle);
      throw new Error(`LockFileEx(${lockPath}) failed: Win32 ${code}`);
    }
    try {
      return action();
    } finally {
      ffi.UnlockFileEx(handle, 0, 1, 0, overlapped);
      ffi.CloseHandle(handle);
    }
  } finally {
    ffi.koffi.free(overlapped);
  }
}

function readCurrentSecurity(
  ffi: Win32AclFfi,
  targetPath: string,
): { oldAcl: unknown | null; labelAcl: unknown | null; descriptor: unknown | null } {
  const ownerSlot = allocPtrSlot(ffi);
  const groupSlot = allocPtrSlot(ffi);
  const daclSlot = allocPtrSlot(ffi);
  const saclSlot = allocPtrSlot(ffi);
  const sdSlot = allocPtrSlot(ffi);
  try {
    const res = ffi.GetNamedSecurityInfoW(
      toWin32LongApiPath(targetPath),
      SE_FILE_OBJECT,
      DACL_SECURITY_INFORMATION | LABEL_SECURITY_INFORMATION,
      ownerSlot,
      groupSlot,
      daclSlot,
      saclSlot,
      sdSlot,
    );
    if (res !== ERROR_SUCCESS) {
      throw new Error(`GetNamedSecurityInfoW(${targetPath}) failed: Win32 ${res}`);
    }
    return {
      oldAcl: decodePtrSlot(ffi, daclSlot),
      labelAcl: decodePtrSlot(ffi, saclSlot),
      descriptor: decodePtrSlot(ffi, sdSlot),
    };
  } finally {
    ffi.koffi.free(ownerSlot);
    ffi.koffi.free(groupSlot);
    ffi.koffi.free(daclSlot);
    ffi.koffi.free(saclSlot);
    ffi.koffi.free(sdSlot);
  }
}

function hasExactAce(
  ffi: Win32AclFfi,
  acl: unknown,
  aceType: number,
  inheritance: number,
  mask: number,
  sidPtr: unknown,
): boolean {
  const aclSize = decodeU16(ffi, acl, 2);
  const aceCount = decodeU16(ffi, acl, 4);
  if (aclSize < 8 || aclSize > 1_048_576) return false;
  let offset = 8;
  for (let i = 0; i < aceCount; i += 1) {
    const aceSize = decodeU16(ffi, acl, offset + 2);
    if (aceSize < 8 || offset + aceSize > aclSize) return false;
    if (
      decodeU8(ffi, acl, offset) === aceType &&
      decodeU8(ffi, acl, offset + 1) === inheritance &&
      decodeU32(ffi, acl, offset + 4) === mask &&
      sameSidAt(ffi, acl, offset + 8, sidPtr, 0)
    ) {
      return true;
    }
    offset += aceSize;
  }
  return false;
}

function hasForeignGrant(ffi: Win32AclFfi, oldAcl: unknown, sidPtr: unknown): boolean {
  const aclSize = decodeU16(ffi, oldAcl, 2);
  const aceCount = decodeU16(ffi, oldAcl, 4);
  if (aclSize < 8 || aclSize > 1_048_576) return false;
  let offset = 8;
  for (let i = 0; i < aceCount; i += 1) {
    const aceSize = decodeU16(ffi, oldAcl, offset + 2);
    if (aceSize < 8 || offset + aceSize > aclSize) return false;
    if (
      decodeU8(ffi, oldAcl, offset) === ACCESS_ALLOWED_ACE_TYPE &&
      decodeU32(ffi, oldAcl, offset + 4) === WIN32_GRANT_WRITE_MASK &&
      !sameSidAt(ffi, oldAcl, offset + 8, sidPtr, 0)
    ) {
      return true;
    }
    offset += aceSize;
  }
  return false;
}

function buildLowLabelAcl(ffi: Win32AclFfi, lowLabelSid: unknown): unknown {
  const sidLen = ffi.GetLengthSid(lowLabelSid);
  if (sidLen === 0) throw new Error(`GetLengthSid failed: Win32 ${ffi.GetLastError()}`);
  const aclLen = ACL_HEADER_SIZE + MANDATORY_ACE_OVERHEAD + sidLen;
  const acl = ffi.LocalAlloc(LPTR, aclLen);
  if (isNullPtr(ffi.koffi, acl)) throw new Error(`LocalAlloc(${aclLen}) failed: Win32 ${ffi.GetLastError()}`);
  if (ffi.InitializeAcl(acl, aclLen, ACL_REVISION) === 0) {
    const code = ffi.GetLastError();
    ffi.LocalFree(acl);
    throw new Error(`InitializeAcl failed: Win32 ${code}`);
  }
  if (
    ffi.AddMandatoryAce(
      acl,
      ACL_REVISION,
      WIN32_SUB_CONTAINERS_AND_OBJECTS_INHERIT,
      SYSTEM_MANDATORY_LABEL_NO_WRITE_UP,
      lowLabelSid,
    ) === 0
  ) {
    const code = ffi.GetLastError();
    ffi.LocalFree(acl);
    throw new Error(`AddMandatoryAce failed: Win32 ${code}`);
  }
  return acl;
}

function applyOwnedAcl(
  ffi: Win32AclFfi,
  targetPath: string,
  newAcl: unknown,
  labelEdit: { kind: "apply"; acl: unknown } | { kind: "clear" } | { kind: "keep" },
  descriptor: unknown | null,
): void {
  if (descriptor !== null) ffi.LocalFree(descriptor);
  const secInfo =
    labelEdit.kind === "keep" ? DACL_SECURITY_INFORMATION : DACL_SECURITY_INFORMATION | LABEL_SECURITY_INFORMATION;
  const apiTargetPath = toWin32LongApiPath(targetPath);
  let applyRes = ffi.SetNamedSecurityInfoW(
    apiTargetPath,
    SE_FILE_OBJECT,
    secInfo,
    null,
    null,
    newAcl,
    labelEdit.kind === "apply" ? labelEdit.acl : null,
  );

  // On non-system Windows drives (e.g. D:\, F:\) default inherited ACL is `Authenticated Users:(M)` (Modify),
  // which omits `WRITE_OWNER` required for `LABEL_SECURITY_INFORMATION`. Because the directory owner implicitly
  // holds `WRITE_DAC`, grant our own user SID `WRITE_OWNER` via DACL-only update first, then apply the label.
  // Our user SID is NOT in the child's `WRITE_RESTRICTED` restricting list, so sandbox isolation is unaffected.
  if (applyRes === ERROR_ACCESS_DENIED && labelEdit.kind !== "keep") {
    let tok: unknown | null = null;
    let userSid: unknown | null = null;
    const ownerAclSlot = allocPtrSlot(ffi);
    let ownerAcl: unknown | null = null;
    try {
      tok = openCurrentProcessToken(ffi);
      userSid = findCurrentUserSid(ffi, tok);
      const mergeOwner = ffi.SetEntriesInAclW(
        1,
        buildExplicitAccess(ffi, userSid, GRANT_ACCESS, WIN32_WRITE_OWNER, WIN32_SUB_CONTAINERS_AND_OBJECTS_INHERIT),
        newAcl,
        ownerAclSlot,
      );
      if (mergeOwner === ERROR_SUCCESS) {
        ownerAcl = decodePtrSlot(ffi, ownerAclSlot);
        if (ownerAcl !== null) {
          const daclOnlyRes = ffi.SetNamedSecurityInfoW(
            apiTargetPath,
            SE_FILE_OBJECT,
            DACL_SECURITY_INFORMATION,
            null,
            null,
            ownerAcl,
            null,
          );
          if (daclOnlyRes === ERROR_SUCCESS) {
            applyRes = ffi.SetNamedSecurityInfoW(
              apiTargetPath,
              SE_FILE_OBJECT,
              LABEL_SECURITY_INFORMATION,
              null,
              null,
              null,
              labelEdit.kind === "apply" ? labelEdit.acl : null,
            );
          }
        }
      }
    } catch {
      // Preserve original ERROR_ACCESS_DENIED when self-grant is not permitted (e.g., not directory owner).
    } finally {
      if (ownerAcl !== null) ffi.LocalFree(ownerAcl);
      ffi.koffi.free(ownerAclSlot);
      if (userSid !== null) ffi.koffi.free(userSid);
      if (tok !== null) ffi.CloseHandle(tok);
    }
  }

  ffi.LocalFree(newAcl);
  if (labelEdit.kind === "apply") ffi.LocalFree(labelEdit.acl);
  if (applyRes !== ERROR_SUCCESS) {
    throw new Error(`SetNamedSecurityInfoW(${targetPath}) failed: Win32 ${applyRes}`);
  }
}

function mergeAndApplyAcl(
  ffi: Win32AclFfi,
  targetPath: string,
  entries: Buffer,
  oldAcl: unknown | null,
  labelEdit: { kind: "apply"; acl: unknown } | { kind: "clear" } | { kind: "keep" },
  descriptor: unknown | null,
): void {
  const newAclSlot = allocPtrSlot(ffi);
  let newAcl: unknown | null = null;
  try {
    const mergeRes = ffi.SetEntriesInAclW(entries.length / EXPLICIT_ACCESS_W_SIZE, entries, oldAcl, newAclSlot);
    if (mergeRes !== ERROR_SUCCESS) {
      if (descriptor !== null) ffi.LocalFree(descriptor);
      if (labelEdit.kind === "apply") ffi.LocalFree(labelEdit.acl);
      throw new Error(`SetEntriesInAclW(${targetPath}) failed: Win32 ${mergeRes}`);
    }
    newAcl = decodePtrSlot(ffi, newAclSlot);
    if (newAcl === null) {
      if (descriptor !== null) ffi.LocalFree(descriptor);
      if (labelEdit.kind === "apply") ffi.LocalFree(labelEdit.acl);
      throw new Error(`SetEntriesInAclW(${targetPath}) returned null ACL`);
    }
  } finally {
    ffi.koffi.free(newAclSlot);
  }
  applyOwnedAcl(ffi, targetPath, newAcl, labelEdit, descriptor);
}

/**
 * Rebuilds a DACL omitting ACEs matched by `shouldDrop`. Unlike Win32 `SetEntriesInAclW(..., REVOKE_ACCESS)` —
 * which strictly removes `ACCESS_ALLOWED_ACE` entries and leaves `ACCESS_DENIED_ACE` entries permanently on disk —
 * filtering and rebuilding via `InitializeAcl` + `AddAce` cleanly removes both ALLOW and DENY ACEs while preserving
 * all unrelated and inherited ACEs verbatim.
 */
function rebuildFilteredAcl(
  ffi: Win32AclFfi,
  oldAcl: unknown,
  shouldDrop: (aceType: number, aceFlags: number, mask: number, offset: number) => boolean,
): { readonly changed: boolean; readonly acl: unknown | null } {
  const aclRevision = decodeU8(ffi, oldAcl, 0) || ACL_REVISION;
  const aclSize = decodeU16(ffi, oldAcl, 2);
  const aceCount = decodeU16(ffi, oldAcl, 4);
  if (aclSize < ACL_HEADER_SIZE || aclSize > 1_048_576) {
    return { changed: false, acl: null };
  }
  const rawArr = ffi.koffi.decode(oldAcl, ffi.koffi.array("uint8", aclSize)) as Uint8Array;
  const raw = Buffer.from(rawArr);
  const kept: Buffer[] = [];
  let dropped = 0;
  let offset = ACL_HEADER_SIZE;
  for (let i = 0; i < aceCount; i += 1) {
    if (offset + 4 > aclSize) break;
    const aceType = raw[offset] ?? 0;
    const aceFlags = raw[offset + 1] ?? 0;
    const aceSize = raw.readUInt16LE(offset + 2);
    if (aceSize < 4 || offset + aceSize > aclSize) break;
    const mask = aceSize >= 8 ? raw.readUInt32LE(offset + 4) : 0;
    if (shouldDrop(aceType, aceFlags, mask, offset)) {
      dropped += 1;
    } else {
      kept.push(raw.subarray(offset, offset + aceSize));
    }
    offset += aceSize;
  }
  if (dropped === 0) {
    return { changed: false, acl: null };
  }
  const keptBuf = kept.length > 0 ? Buffer.concat(kept) : Buffer.alloc(0);
  const newSize = ACL_HEADER_SIZE + keptBuf.length;
  const newAcl = ffi.LocalAlloc(LPTR, newSize);
  if (isNullPtr(ffi.koffi, newAcl)) {
    throw new Error(`LocalAlloc(${newSize}) failed: Win32 ${ffi.GetLastError()}`);
  }
  if (ffi.InitializeAcl(newAcl, newSize, aclRevision) === 0) {
    const code = ffi.GetLastError();
    ffi.LocalFree(newAcl);
    throw new Error(`InitializeAcl(${newSize}) failed: Win32 ${code}`);
  }
  if (keptBuf.length > 0 && ffi.AddAce(newAcl, aclRevision, MAXDWORD, keptBuf, keptBuf.length) === 0) {
    const code = ffi.GetLastError();
    ffi.LocalFree(newAcl);
    throw new Error(`AddAce(${keptBuf.length}) failed: Win32 ${code}`);
  }
  return { changed: true, acl: newAcl };
}

function applyExplicitDenyAce(
  ffi: Win32AclFfi,
  targetPath: string,
  capSid: unknown,
  lockDir: string,
  accessMask: number,
  inheritance: number,
): void {
  withPathLock(ffi, targetPath, lockDir, () => {
    const { oldAcl, descriptor } = readCurrentSecurity(ffi, targetPath);
    if (oldAcl !== null && hasExactAce(ffi, oldAcl, ACCESS_DENIED_ACE_TYPE, inheritance, accessMask, capSid)) {
      if (descriptor !== null) ffi.LocalFree(descriptor);
      return;
    }
    const entry = buildExplicitAccess(ffi, capSid, DENY_ACCESS, accessMask, inheritance);
    mergeAndApplyAcl(ffi, targetPath, entry, oldAcl, { kind: "keep" }, descriptor);
  });
}

function clearIntegrityLabelWithOwnerRetry(ffi: Win32AclFfi, targetPath: string, oldAcl: unknown | null): void {
  const apiTargetPath = toWin32LongApiPath(targetPath);
  let clearRes = ffi.SetNamedSecurityInfoW(
    apiTargetPath,
    SE_FILE_OBJECT,
    LABEL_SECURITY_INFORMATION,
    null,
    null,
    null,
    null,
  );
  if (clearRes === ERROR_ACCESS_DENIED && oldAcl !== null) {
    let tok: unknown | null = null;
    let userSid: unknown | null = null;
    const ownerAclSlot = allocPtrSlot(ffi);
    let ownerAcl: unknown | null = null;
    try {
      tok = openCurrentProcessToken(ffi);
      userSid = findCurrentUserSid(ffi, tok);
      const mergeOwner = ffi.SetEntriesInAclW(
        1,
        buildExplicitAccess(ffi, userSid, GRANT_ACCESS, WIN32_WRITE_OWNER, WIN32_SUB_CONTAINERS_AND_OBJECTS_INHERIT),
        oldAcl,
        ownerAclSlot,
      );
      if (mergeOwner === ERROR_SUCCESS) {
        ownerAcl = decodePtrSlot(ffi, ownerAclSlot);
        if (ownerAcl !== null) {
          const daclOnlyRes = ffi.SetNamedSecurityInfoW(
            apiTargetPath,
            SE_FILE_OBJECT,
            DACL_SECURITY_INFORMATION,
            null,
            null,
            ownerAcl,
            null,
          );
          if (daclOnlyRes === ERROR_SUCCESS) {
            clearRes = ffi.SetNamedSecurityInfoW(
              apiTargetPath,
              SE_FILE_OBJECT,
              LABEL_SECURITY_INFORMATION,
              null,
              null,
              null,
              null,
            );
          }
        }
      }
    } catch {
      // Preserve original ERROR_ACCESS_DENIED when self-grant is not permitted.
    } finally {
      if (ownerAcl !== null) ffi.LocalFree(ownerAcl);
      ffi.koffi.free(ownerAclSlot);
      if (userSid !== null) ffi.koffi.free(userSid);
      if (tok !== null) ffi.CloseHandle(tok);
    }
  }
  if (clearRes !== ERROR_SUCCESS) {
    throw new Error(`SetNamedSecurityInfoW(${targetPath} clear label) failed: Win32 ${clearRes}`);
  }
}

function revokeExplicitCapAce(ffi: Win32AclFfi, targetPath: string, capSid: unknown, lockDir: string): void {
  if (!existsSync(targetPath)) return;
  withPathLock(ffi, targetPath, lockDir, () => {
    const { oldAcl, descriptor } = readCurrentSecurity(ffi, targetPath);
    if (oldAcl === null) {
      if (descriptor !== null) ffi.LocalFree(descriptor);
      return;
    }
    let rebuilt: ReturnType<typeof rebuildFilteredAcl>;
    try {
      rebuilt = rebuildFilteredAcl(
        ffi,
        oldAcl,
        (aceType, aceFlags, _mask, offset) =>
          (aceFlags & INHERITED_ACE) === 0 &&
          (aceType === ACCESS_ALLOWED_ACE_TYPE || aceType === ACCESS_DENIED_ACE_TYPE) &&
          sameSidAt(ffi, oldAcl, offset + 8, capSid, 0),
      );
    } catch (err) {
      if (descriptor !== null) ffi.LocalFree(descriptor);
      throw err;
    }
    if (!rebuilt.changed || rebuilt.acl === null) {
      if (descriptor !== null) ffi.LocalFree(descriptor);
      return;
    }
    applyOwnedAcl(ffi, targetPath, rebuilt.acl, { kind: "keep" }, descriptor);
  });
}

function hardenProtectedWorkspaceSubpaths(
  ffi: Win32AclFfi,
  workspaceRoot: string,
  capSid: unknown,
  lockDir: string,
): void {
  // 1. Protect `.git` itself from rename/delete (or full write deny when `.git` is a worktree pointer file).
  const gitEntry = join(workspaceRoot, ".git");
  let gitStat: ReturnType<typeof lstatSync> | null = null;
  try {
    gitStat = lstatSync(gitEntry);
  } catch (err) {
    if ((err as NodeJS.ErrnoException)?.code !== "ENOENT") {
      throw new Error(
        `Failed to inspect protected workspace subpath ".git": ${err instanceof Error ? err.message : String(err)}`,
        { cause: err },
      );
    }
  }
  if (gitStat !== null && !gitStat.isSymbolicLink()) {
    try {
      if (gitStat.isDirectory()) {
        applyExplicitDenyAce(ffi, gitEntry, capSid, lockDir, WIN32_DELETE | WIN32_FILE_DELETE_CHILD, 0);
        // Ensure `.git/hooks` exists inside a real `.git` directory so a sandboxed command cannot `mkdir .git\hooks`
        // and plant hooks while inheriting workspace write permission.
        const gitHooksDir = join(gitEntry, "hooks");
        if (!existsSync(gitHooksDir)) {
          mkdirSync(gitHooksDir, { recursive: true });
        }
      } else {
        applyExplicitDenyAce(ffi, gitEntry, capSid, lockDir, WIN32_GRANT_WRITE_MASK, 0);
      }
    } catch (err) {
      throw new Error(
        `Failed to lock protected workspace subpath ".git": ${err instanceof Error ? err.message : String(err)}`,
        { cause: err },
      );
    }
  }
  // 2. Apply explicit DENY ACEs on every existing mandatory protected subpath (evaluated ahead of inherited ALLOW).
  for (const rel of WIN32_PROTECTED_SUBPATHS) {
    const target = join(workspaceRoot, rel);
    if (!existsSync(target)) continue;
    try {
      const st = lstatSync(target);
      if (st.isSymbolicLink()) continue;
      const inheritance = st.isDirectory() ? WIN32_SUB_CONTAINERS_AND_OBJECTS_INHERIT : 0;
      applyExplicitDenyAce(ffi, target, capSid, lockDir, WIN32_GRANT_WRITE_MASK, inheritance);
    } catch (err) {
      throw new Error(
        `Failed to lock protected workspace subpath "${rel}": ${err instanceof Error ? err.message : String(err)}`,
      );
    }
  }
}

/** Grants capability-SID write + Everyone `FILE_DELETE_CHILD` deny + Low mandatory label on `targetPath` (idempotent). */
export async function grantWindowsWriteAcl(
  targetPath: string,
  capabilitySid: string,
  lockDir: string,
  options: { readonly protectWorkspaceSubpaths?: boolean } = {},
): Promise<void> {
  const ffi = await loadWin32AclFfi();
  if (ffi === null) throw new Error("Windows ACL FFI unavailable");
  const capSid = convertStringSid(ffi, capabilitySid);
  const worldSid = makeWellKnownSid(ffi, WIN32_WIN_WORLD_SID);
  const lowLabelSid = makeWellKnownSid(ffi, WIN32_WIN_LOW_LABEL_SID);
  try {
    withPathLock(ffi, targetPath, lockDir, () => {
      const { oldAcl, labelAcl, descriptor } = readCurrentSecurity(ffi, targetPath);
      if (
        oldAcl !== null &&
        labelAcl !== null &&
        hasExactAce(
          ffi,
          oldAcl,
          ACCESS_ALLOWED_ACE_TYPE,
          WIN32_SUB_CONTAINERS_AND_OBJECTS_INHERIT,
          WIN32_GRANT_WRITE_MASK,
          capSid,
        ) &&
        hasExactAce(
          ffi,
          oldAcl,
          ACCESS_DENIED_ACE_TYPE,
          WIN32_CONTAINER_INHERIT_ACE,
          WIN32_FILE_DELETE_CHILD,
          worldSid,
        ) &&
        hasExactAce(
          ffi,
          labelAcl,
          SYSTEM_MANDATORY_LABEL_ACE_TYPE,
          WIN32_SUB_CONTAINERS_AND_OBJECTS_INHERIT,
          SYSTEM_MANDATORY_LABEL_NO_WRITE_UP,
          lowLabelSid,
        )
      ) {
        if (descriptor !== null) ffi.LocalFree(descriptor);
        return;
      }
      let label: unknown;
      try {
        label = buildLowLabelAcl(ffi, lowLabelSid);
      } catch (err) {
        if (descriptor !== null) ffi.LocalFree(descriptor);
        throw err;
      }
      const entries = Buffer.concat([
        buildExplicitAccess(ffi, worldSid, DENY_ACCESS, WIN32_FILE_DELETE_CHILD, WIN32_CONTAINER_INHERIT_ACE),
        buildExplicitAccess(ffi, capSid, GRANT_ACCESS, WIN32_GRANT_WRITE_MASK),
      ]);
      mergeAndApplyAcl(ffi, targetPath, entries, oldAcl, { kind: "apply", acl: label }, descriptor);
    });
    if (options.protectWorkspaceSubpaths === true) {
      hardenProtectedWorkspaceSubpaths(ffi, targetPath, capSid, lockDir);
    }
  } finally {
    ffi.LocalFree(capSid);
    ffi.koffi.free(worldSid);
    ffi.koffi.free(lowLabelSid);
  }
}

/**
 * Grants a capability SID strictly read+execute (`RX`, zero write/delete bits) on `targetPath` without lowering
 * the object's mandatory integrity label. Used for host-only-writable shell wrapper script directories.
 */
export async function grantWindowsReadExecuteAcl(
  targetPath: string,
  capabilitySid: string,
  lockDir: string,
): Promise<void> {
  const ffi = await loadWin32AclFfi();
  if (ffi === null) throw new Error("Windows ACL FFI unavailable");
  const capSid = convertStringSid(ffi, capabilitySid);
  try {
    withPathLock(ffi, targetPath, lockDir, () => {
      const { oldAcl, descriptor } = readCurrentSecurity(ffi, targetPath);
      if (
        oldAcl !== null &&
        hasExactAce(
          ffi,
          oldAcl,
          ACCESS_ALLOWED_ACE_TYPE,
          WIN32_SUB_CONTAINERS_AND_OBJECTS_INHERIT,
          WIN32_GRANT_READ_EXECUTE_MASK,
          capSid,
        )
      ) {
        if (descriptor !== null) ffi.LocalFree(descriptor);
        return;
      }
      const entry = buildExplicitAccess(
        ffi,
        capSid,
        GRANT_ACCESS,
        WIN32_GRANT_READ_EXECUTE_MASK,
        WIN32_SUB_CONTAINERS_AND_OBJECTS_INHERIT,
      );
      mergeAndApplyAcl(ffi, targetPath, entry, oldAcl, { kind: "keep" }, descriptor);
    });
  } finally {
    ffi.LocalFree(capSid);
  }
}

/** Revokes a previously granted capability-SID read+execute ACE from `targetPath` (leaves integrity label untouched). */
export async function revokeWindowsReadExecuteAcl(
  targetPath: string,
  capabilitySid: string,
  lockDir: string,
): Promise<boolean> {
  const ffi = await loadWin32AclFfi();
  if (ffi === null) return false;
  if (!existsSync(targetPath)) return false;
  const capSid = convertStringSid(ffi, capabilitySid);
  try {
    revokeExplicitCapAce(ffi, targetPath, capSid, lockDir);
    return true;
  } finally {
    ffi.LocalFree(capSid);
  }
}

/** Revokes a previously granted capability SID from `targetPath` (clearing Low label and Everyone DELETE_CHILD deny only if no foreign grant remains). */
export async function revokeWindowsWriteAcl(
  targetPath: string,
  capabilitySid: string,
  lockDir: string,
  options: { readonly protectWorkspaceSubpaths?: boolean } = {},
): Promise<boolean> {
  const ffi = await loadWin32AclFfi();
  if (ffi === null) return false;
  if (!existsSync(targetPath)) return false;
  const capSid = convertStringSid(ffi, capabilitySid);
  const worldSid = makeWellKnownSid(ffi, WIN32_WIN_WORLD_SID);
  try {
    if (options.protectWorkspaceSubpaths === true) {
      revokeExplicitCapAce(ffi, join(targetPath, ".git"), capSid, lockDir);
      for (const rel of WIN32_PROTECTED_SUBPATHS) {
        revokeExplicitCapAce(ffi, join(targetPath, rel), capSid, lockDir);
      }
    }
    return withPathLock(ffi, targetPath, lockDir, () => {
      const { oldAcl, labelAcl, descriptor } = readCurrentSecurity(ffi, targetPath);
      if (oldAcl === null) {
        if (descriptor !== null) ffi.LocalFree(descriptor);
        return false;
      }
      const foreignGrant = hasForeignGrant(ffi, oldAcl, capSid);
      const labelEdit = foreignGrant ? ({ kind: "keep" } as const) : ({ kind: "clear" } as const);
      let rebuilt: ReturnType<typeof rebuildFilteredAcl>;
      try {
        rebuilt = rebuildFilteredAcl(ffi, oldAcl, (aceType, aceFlags, mask, offset) => {
          if ((aceFlags & INHERITED_ACE) !== 0) return false;
          if (
            (aceType === ACCESS_ALLOWED_ACE_TYPE || aceType === ACCESS_DENIED_ACE_TYPE) &&
            sameSidAt(ffi, oldAcl, offset + 8, capSid, 0)
          ) {
            return true;
          }
          if (
            !foreignGrant &&
            aceType === ACCESS_DENIED_ACE_TYPE &&
            aceFlags === WIN32_CONTAINER_INHERIT_ACE &&
            mask === WIN32_FILE_DELETE_CHILD &&
            sameSidAt(ffi, oldAcl, offset + 8, worldSid, 0)
          ) {
            return true;
          }
          return false;
        });
      } catch (err) {
        if (descriptor !== null) ffi.LocalFree(descriptor);
        throw err;
      }
      if (rebuilt.changed && rebuilt.acl !== null) {
        applyOwnedAcl(ffi, targetPath, rebuilt.acl, labelEdit, descriptor);
        return true;
      }
      if (!foreignGrant && labelAcl !== null) {
        try {
          clearIntegrityLabelWithOwnerRetry(ffi, targetPath, oldAcl);
        } finally {
          if (descriptor !== null) ffi.LocalFree(descriptor);
        }
        return true;
      }
      if (descriptor !== null) ffi.LocalFree(descriptor);
      return true;
    });
  } finally {
    ffi.LocalFree(capSid);
    ffi.koffi.free(worldSid);
  }
}

function openCurrentProcessToken(ffi: Win32AclFfi): unknown {
  const proc = ffi.OpenProcess(WIN32_PROCESS_QUERY_INFORMATION, 0, process.pid);
  if (isNullPtr(ffi.koffi, proc)) {
    throw new Error(`OpenProcess(${process.pid}) failed: Win32 ${ffi.GetLastError()}`);
  }
  const slot = allocPtrSlot(ffi);
  try {
    const ok = ffi.OpenProcessToken(
      proc,
      WIN32_TOKEN_QUERY | WIN32_TOKEN_DUPLICATE | WIN32_TOKEN_ADJUST_DEFAULT | WIN32_TOKEN_ASSIGN_PRIMARY,
      slot,
    );
    const code = ok === 0 ? ffi.GetLastError() : 0;
    ffi.CloseHandle(proc);
    if (ok === 0) throw new Error(`OpenProcessToken failed: Win32 ${code}`);
    const tok = decodePtrSlot(ffi, slot);
    if (tok === null) throw new Error("OpenProcessToken returned null token");
    return tok;
  } finally {
    ffi.koffi.free(slot);
  }
}

function findCurrentUserSid(ffi: Win32AclFfi, token: unknown): unknown {
  const neededSlot = allocUint32(ffi);
  try {
    ffi.GetTokenInformation(token, WIN32_TOKEN_USER, null, 0, neededSlot);
    const needed = ffi.koffi.decode(neededSlot, "uint32") as number;
    if (needed < SID_AND_ATTRIBUTES_SIZE) {
      throw new Error(`GetTokenInformation(TokenUser) size query failed: Win32 ${ffi.GetLastError()}`);
    }
    const buf = Buffer.alloc(needed);
    if (ffi.GetTokenInformation(token, WIN32_TOKEN_USER, buf, buf.length, neededSlot) === 0) {
      throw new Error(`GetTokenInformation(TokenUser) failed: Win32 ${ffi.GetLastError()}`);
    }
    const sidPtr = decodePtrAt(ffi, buf, 0);
    if (sidPtr === null) throw new Error("TokenUser SID pointer is null");
    const len = ffi.GetLengthSid(sidPtr);
    if (len === 0) throw new Error(`GetLengthSid(TokenUser) failed: Win32 ${ffi.GetLastError()}`);
    const copy = ffi.koffi.alloc("uint8", len);
    if (ffi.CopySid(len, copy, sidPtr) === 0) {
      ffi.koffi.free(copy);
      throw new Error(`CopySid(TokenUser) failed: Win32 ${ffi.GetLastError()}`);
    }
    return copy;
  } finally {
    ffi.koffi.free(neededSlot);
  }
}

function findLogonSid(ffi: Win32AclFfi, token: unknown): unknown {
  const neededSlot = allocUint32(ffi);
  try {
    ffi.GetTokenInformation(token, WIN32_TOKEN_GROUPS, null, 0, neededSlot);
    const needed = ffi.koffi.decode(neededSlot, "uint32") as number;
    if (needed < TOKEN_GROUPS_OFFSET) {
      throw new Error(`GetTokenInformation(TokenGroups) size query failed: Win32 ${ffi.GetLastError()}`);
    }
    const groups = Buffer.alloc(needed);
    if (ffi.GetTokenInformation(token, WIN32_TOKEN_GROUPS, groups, groups.length, neededSlot) === 0) {
      throw new Error(`GetTokenInformation(TokenGroups) failed: Win32 ${ffi.GetLastError()}`);
    }
    const count = groups.readUInt32LE(0);
    for (let i = 0; i < count; i += 1) {
      const sidPtr = decodePtrAt(ffi, groups, TOKEN_GROUPS_OFFSET + i * SID_AND_ATTRIBUTES_SIZE);
      const attrs = groups.readUInt32LE(TOKEN_GROUPS_OFFSET + i * SID_AND_ATTRIBUTES_SIZE + 8);
      const isLogon = (attrs & WIN32_SE_GROUP_LOGON_ID) >>> 0 === WIN32_SE_GROUP_LOGON_ID >>> 0;
      if (sidPtr === null || !isLogon) continue;
      const len = ffi.GetLengthSid(sidPtr);
      if (len === 0) throw new Error(`GetLengthSid failed: Win32 ${ffi.GetLastError()}`);
      const copy = ffi.koffi.alloc("uint8", len);
      if (ffi.CopySid(len, copy, sidPtr) === 0) {
        ffi.koffi.free(copy);
        throw new Error(`CopySid failed: Win32 ${ffi.GetLastError()}`);
      }
      return copy;
    }
    throw new Error(`No logon SID found among ${count} token groups`);
  } finally {
    ffi.koffi.free(neededSlot);
  }
}

function setTokenDefaultDaclGrant(ffi: Win32AclFfi, token: unknown, sidPtr: unknown): void {
  const neededSlot = allocUint32(ffi);
  const newDaclSlot = allocPtrSlot(ffi);
  try {
    ffi.GetTokenInformation(token, WIN32_TOKEN_DEFAULT_DACL, null, 0, neededSlot);
    const needed = ffi.koffi.decode(neededSlot, "uint32") as number;
    if (needed === 0) throw new Error(`GetTokenInformation(TokenDefaultDacl) failed: Win32 ${ffi.GetLastError()}`);
    const buf = Buffer.alloc(needed);
    if (ffi.GetTokenInformation(token, WIN32_TOKEN_DEFAULT_DACL, buf, buf.length, neededSlot) === 0) {
      throw new Error(`GetTokenInformation(TokenDefaultDacl) failed: Win32 ${ffi.GetLastError()}`);
    }
    const currentDacl = decodePtrAt(ffi, buf, 0);
    if (currentDacl === null) throw new Error("Token carries no default DACL");
    const mergeRes = ffi.SetEntriesInAclW(
      1,
      buildExplicitAccess(ffi, sidPtr, GRANT_ACCESS, WIN32_FILE_ALL_ACCESS),
      currentDacl,
      newDaclSlot,
    );
    if (mergeRes !== ERROR_SUCCESS) throw new Error(`SetEntriesInAclW(default DACL) failed: Win32 ${mergeRes}`);
    const newDacl = decodePtrSlot(ffi, newDaclSlot);
    if (newDacl === null) throw new Error("SetEntriesInAclW(default DACL) returned null ACL");
    try {
      const info = Buffer.alloc(8);
      info.writeBigUInt64LE(ptrAddr(ffi.koffi, newDacl), 0);
      if (ffi.SetTokenInformation(token, WIN32_TOKEN_DEFAULT_DACL, info, info.length) === 0) {
        throw new Error(`SetTokenInformation(TokenDefaultDacl) failed: Win32 ${ffi.GetLastError()}`);
      }
    } finally {
      ffi.LocalFree(newDacl);
    }
  } finally {
    ffi.koffi.free(neededSlot);
    ffi.koffi.free(newDaclSlot);
  }
}

function restrictTokenIntegrity(ffi: Win32AclFfi, token: unknown, lowLabelSid: unknown): void {
  const sidLen = ffi.GetLengthSid(lowLabelSid);
  if (sidLen === 0) throw new Error(`GetLengthSid(Low) failed: Win32 ${ffi.GetLastError()}`);
  const info = Buffer.alloc(TOKEN_MANDATORY_LABEL_SIZE + sidLen);
  info.writeBigUInt64LE(ptrAddr(ffi.koffi, lowLabelSid), 0);
  info.writeUInt32LE(WIN32_SE_GROUP_INTEGRITY, 8);
  if (ffi.SetTokenInformation(token, WIN32_TOKEN_INTEGRITY_LEVEL, info, info.length) === 0) {
    throw new Error(`SetTokenInformation(TokenIntegrityLevel=Low) failed: Win32 ${ffi.GetLastError()}`);
  }
}

function getCurrentDesktopName(ffi: Win32AclFfi): string | null {
  const hDesktop = ffi.GetThreadDesktop(ffi.GetCurrentThreadId());
  if (isNullPtr(ffi.koffi, hDesktop)) return null;
  const buf = Buffer.alloc(512);
  const neededSlot = allocUint32(ffi);
  try {
    // UOI_NAME = 2
    if (ffi.GetUserObjectInformationW(hDesktop, 2, buf, buf.length, neededSlot) === 0) return null;
    const len = ffi.koffi.decode(neededSlot, "uint32") as number;
    if (len < 2 || len > buf.length) return null;
    return buf.subarray(0, len - 2).toString("utf16le");
  } finally {
    ffi.koffi.free(neededSlot);
  }
}

export interface RunWindowsRestrictedChildOptions {
  readonly mode: "read-only" | "workspace-write";
  readonly workspaceRoot: string;
  readonly tempDir: string;
  readonly lockDir: string;
  readonly command: string;
  readonly args: readonly string[];
  readonly cwd: string;
  readonly manageDacls?: boolean;
  /**
   * Token integrity level policy:
   * - `"auto"` (default): lowers to Low (`S-1-16-4096`) on the standard interactive `Default` desktop; preserves
   *   Medium integrity (still under `WRITE_RESTRICTED` + `DISABLE_MAX_PRIVILEGE`) on custom isolated desktops whose
   *   desktop SACL rejects Low-IL `user32.dll` initialization (`0xC0000142`).
   * - `"low"`: always lowers to Low (`S-1-16-4096`).
   * - `"medium"`: keeps Medium integrity with `WRITE_RESTRICTED` capability-SID enforcement.
   */
  readonly integrity?: "auto" | "low" | "medium";
}

/**
 * Executes a single command inside a zero-UAC Windows `WRITE_RESTRICTED` + Low-Integrity primary token
 * assigned to a kill-on-close Job Object with inherited stdio, returning the child's exact 32-bit exit code.
 */
export async function runWindowsRestrictedChild(options: RunWindowsRestrictedChildOptions): Promise<number> {
  const ffi = await loadWin32AclFfi();
  if (ffi === null) throw new Error("Windows ACL FFI unavailable");

  const manageDacls = options.manageDacls !== false;
  const wsSidStr = computeCapabilitySid("workspace", options.workspaceRoot);
  const tmpSidStr = computeCapabilitySid("temp", options.tempDir);

  assertDisjointSandboxPaths(options.workspaceRoot, options.tempDir);
  if (manageDacls) {
    if (options.mode === "workspace-write") {
      await grantWindowsWriteAcl(options.workspaceRoot, wsSidStr, options.lockDir, {
        protectWorkspaceSubpaths: true,
      });
    }
    await grantWindowsWriteAcl(options.tempDir, tmpSidStr, options.lockDir);
  }

  let currentTok: unknown | null = null;
  let restrictedTok: unknown | null = null;
  let logonSid: unknown | null = null;
  let worldSid: unknown | null = null;
  let lowLabelSid: unknown | null = null;
  const localFreedSids: unknown[] = [];

  try {
    currentTok = openCurrentProcessToken(ffi);
    logonSid = findLogonSid(ffi, currentTok);
    worldSid = makeWellKnownSid(ffi, WIN32_WIN_WORLD_SID);
    lowLabelSid = makeWellKnownSid(ffi, WIN32_WIN_LOW_LABEL_SID);

    const restrictingPtrs: unknown[] = [logonSid, worldSid];
    const tmpSidPtr = convertStringSid(ffi, tmpSidStr);
    localFreedSids.push(tmpSidPtr);
    restrictingPtrs.push(tmpSidPtr);
    let defaultDaclSid: unknown = tmpSidPtr;
    if (options.mode === "workspace-write") {
      const wsSidPtr = convertStringSid(ffi, wsSidStr);
      localFreedSids.push(wsSidPtr);
      restrictingPtrs.push(wsSidPtr);
      defaultDaclSid = wsSidPtr;
    }

    const restrictingBuf = Buffer.alloc(SID_AND_ATTRIBUTES_SIZE * restrictingPtrs.length);
    restrictingPtrs.forEach((sid, idx) => {
      restrictingBuf.writeBigUInt64LE(ptrAddr(ffi.koffi, sid), idx * SID_AND_ATTRIBUTES_SIZE);
    });

    const restrictedSlot = allocPtrSlot(ffi);
    try {
      const ok = ffi.CreateRestrictedToken(
        currentTok,
        WIN32_DISABLE_MAX_PRIVILEGE | WIN32_WRITE_RESTRICTED,
        0,
        null,
        0,
        null,
        restrictingPtrs.length,
        restrictingBuf,
        restrictedSlot,
      );
      if (ok === 0) {
        throw new Error(`CreateRestrictedToken failed: Win32 ${ffi.GetLastError()}`);
      }
      restrictedTok = decodePtrSlot(ffi, restrictedSlot);
      if (restrictedTok === null) throw new Error("CreateRestrictedToken returned null token");
    } finally {
      ffi.koffi.free(restrictedSlot);
    }

    setTokenDefaultDaclGrant(ffi, restrictedTok, defaultDaclSid);
    const requestedIntegrity = options.integrity ?? "auto";
    const desktopName = requestedIntegrity === "auto" ? getCurrentDesktopName(ffi) : null;
    const shouldLowerToLow =
      requestedIntegrity === "low" ||
      (requestedIntegrity === "auto" && (desktopName === null || desktopName.toLowerCase() === "default"));
    if (shouldLowerToLow) {
      restrictTokenIntegrity(ffi, restrictedTok, lowLabelSid);
    }

    // Strip runner-only ELECTRON_RUN_AS_NODE before child inherits process environment (`lpEnvironment = NULL`),
    // and redirect TEMP/TMP/TMPDIR to the isolated private temp dir in both `workspace-write` and `read-only` modes.
    ffi.SetEnvironmentVariableW("ELECTRON_RUN_AS_NODE", null);
    ffi.SetEnvironmentVariableW("TEMP", options.tempDir);
    ffi.SetEnvironmentVariableW("TMP", options.tempDir);
    ffi.SetEnvironmentVariableW("TMPDIR", options.tempDir);

    const job = ffi.CreateJobObjectW(null, null);
    if (isNullPtr(ffi.koffi, job)) {
      throw new Error(`CreateJobObjectW failed: Win32 ${ffi.GetLastError()}`);
    }

    const siPtr = ffi.koffi.alloc(ffi.STARTUPINFOW, 1);
    const piPtr = ffi.koffi.alloc(ffi.PROCESS_INFORMATION, 1);
    const exitCodeSlot = allocUint32(ffi);
    let hProcess: unknown | null = null;
    let hThread: unknown | null = null;
    try {
      const jobInfo = Buffer.alloc(JOB_OBJECT_EXTENDED_LIMIT_SIZE);
      jobInfo.writeUInt32LE(WIN32_JOB_OBJECT_LIMIT_KILL_ON_JOB_CLOSE, JOB_OBJECT_EXTENDED_LIMIT_FLAGS_OFFSET);
      if (ffi.SetInformationJobObject(job, JOB_OBJECT_EXTENDED_LIMIT_INFO_CLASS, jobInfo, jobInfo.length) === 0) {
        throw new Error(`SetInformationJobObject failed: Win32 ${ffi.GetLastError()}`);
      }

      const hIn = ffi.GetStdHandle(STD_INPUT_HANDLE);
      const hOut = ffi.GetStdHandle(STD_OUTPUT_HANDLE);
      const hErr = ffi.GetStdHandle(STD_ERROR_HANDLE);
      for (const h of [hIn, hOut, hErr]) {
        if (!isInvalidHandle(ffi.koffi, h)) {
          ffi.SetHandleInformation(h, HANDLE_FLAG_INHERIT, HANDLE_FLAG_INHERIT);
        }
      }

      ffi.koffi.encode(siPtr, ffi.STARTUPINFOW, {
        cb: STARTUPINFOW_SIZE,
        dwFlags: STARTF_USESTDHANDLES | STARTF_USESHOWWINDOW,
        wShowWindow: SW_HIDE,
        hStdInput: hIn,
        hStdOutput: hOut,
        hStdError: hErr,
      });

      const cmdLine = buildWindowsCommandLine(options.command, options.args);
      if (
        ffi.CreateProcessAsUserW(
          restrictedTok,
          null,
          cmdLine,
          null,
          null,
          1,
          CREATE_SUSPENDED,
          null,
          options.cwd,
          siPtr,
          piPtr,
        ) === 0
      ) {
        throw new Error(`CreateProcessAsUserW("${options.command}") failed: Win32 ${ffi.GetLastError()}`);
      }

      const pi = ffi.koffi.decode(piPtr, ffi.PROCESS_INFORMATION) as {
        hProcess: unknown;
        hThread: unknown;
        dwProcessId: number;
      };
      hProcess = isNullPtr(ffi.koffi, pi.hProcess) ? null : pi.hProcess;
      hThread = isNullPtr(ffi.koffi, pi.hThread) ? null : pi.hThread;
      if (hProcess === null || hThread === null) {
        throw new Error("CreateProcessAsUserW returned null process/thread handle");
      }

      if (ffi.AssignProcessToJobObject(job, hProcess) === 0) {
        const code = ffi.GetLastError();
        ffi.TerminateProcess(hProcess, 1);
        throw new Error(`AssignProcessToJobObject failed: Win32 ${code}`);
      }

      if (ffi.ResumeThread(hThread) === 0xffffffff) {
        const code = ffi.GetLastError();
        ffi.TerminateProcess(hProcess, 1);
        throw new Error(`ResumeThread failed: Win32 ${code}`);
      }
      ffi.CloseHandle(hThread);
      hThread = null;

      if (ffi.WaitForSingleObject(hProcess, INFINITE) === 0xffffffff) {
        throw new Error(`WaitForSingleObject failed: Win32 ${ffi.GetLastError()}`);
      }
      if (ffi.GetExitCodeProcess(hProcess, exitCodeSlot) === 0) {
        throw new Error(`GetExitCodeProcess failed: Win32 ${ffi.GetLastError()}`);
      }
      return ffi.koffi.decode(exitCodeSlot, "uint32") as number;
    } finally {
      if (hThread !== null) ffi.CloseHandle(hThread);
      if (hProcess !== null) ffi.CloseHandle(hProcess);
      ffi.CloseHandle(job);
      ffi.koffi.free(exitCodeSlot);
      ffi.koffi.free(piPtr);
      ffi.koffi.free(siPtr);
    }
  } finally {
    if (restrictedTok !== null) ffi.CloseHandle(restrictedTok);
    if (currentTok !== null) ffi.CloseHandle(currentTok);
    if (logonSid !== null) ffi.koffi.free(logonSid);
    if (worldSid !== null) ffi.koffi.free(worldSid);
    if (lowLabelSid !== null) ffi.koffi.free(lowLabelSid);
    for (const s of localFreedSids) ffi.LocalFree(s);
    if (manageDacls) {
      await revokeWindowsWriteAcl(options.tempDir, tmpSidStr, options.lockDir).catch(() => {});
    }
  }
}

export interface WindowsAclProbeResult {
  readonly available: boolean;
  readonly reason?: string;
}

/**
 * Probes whether the full Win32 zero-UAC ACL + Restricted Token sandbox (`koffi` bindings, `OpenProcessToken`,
 * `CreateRestrictedToken`, `CreateProcessAsUserW`, AND the companion `win-acl-runner` script) is operational.
 */
export async function probeWindowsAclSandbox(): Promise<WindowsAclProbeResult> {
  if (process.platform !== "win32") {
    return { available: false, reason: "Not running on Windows" };
  }
  const runner = resolveWinAclRunner();
  if (runner === null) {
    return {
      available: false,
      reason: "Windows ACL sandbox runner (sokami-win-sandbox.exe or unpacked node win-acl-runner) not found",
    };
  }
  if (runner.kind === "native-exe") {
    try {
      execFileSync(runner.executable, ["--probe"], {
        timeout: 5_000,
        windowsHide: true,
        stdio: "ignore",
      });
    } catch (err) {
      return {
        available: false,
        reason: `Windows sandbox runner --probe failed: ${err instanceof Error ? err.message : String(err)}`,
      };
    }
  }
  const ffi = await loadWin32AclFfi();
  if (ffi === null) {
    return { available: false, reason: "Failed to bind advapi32.dll / kernel32.dll Win32 sandbox APIs via koffi" };
  }
  let tok: unknown | null = null;
  let logonSid: unknown | null = null;
  let worldSid: unknown | null = null;
  let testSid: unknown | null = null;
  let restrictedTok: unknown | null = null;
  try {
    tok = openCurrentProcessToken(ffi);
    logonSid = findLogonSid(ffi, tok);
    worldSid = makeWellKnownSid(ffi, WIN32_WIN_WORLD_SID);
    testSid = convertStringSid(ffi, computeCapabilitySid("workspace", "D:\\sokami-probe"));
    const buf = Buffer.alloc(SID_AND_ATTRIBUTES_SIZE * 2);
    buf.writeBigUInt64LE(ptrAddr(ffi.koffi, logonSid), 0);
    buf.writeBigUInt64LE(ptrAddr(ffi.koffi, worldSid), SID_AND_ATTRIBUTES_SIZE);
    const outSlot = allocPtrSlot(ffi);
    try {
      if (
        ffi.CreateRestrictedToken(
          tok,
          WIN32_DISABLE_MAX_PRIVILEGE | WIN32_WRITE_RESTRICTED,
          0,
          null,
          0,
          null,
          2,
          buf,
          outSlot,
        ) === 0
      ) {
        return {
          available: false,
          reason: `CreateRestrictedToken probe failed: Win32 ${ffi.GetLastError()}`,
        };
      }
      restrictedTok = decodePtrSlot(ffi, outSlot);
      if (restrictedTok === null) {
        return { available: false, reason: "CreateRestrictedToken probe returned null handle" };
      }
    } finally {
      ffi.koffi.free(outSlot);
    }
    return { available: true };
  } catch (err) {
    return {
      available: false,
      reason: err instanceof Error ? err.message : String(err),
    };
  } finally {
    if (restrictedTok !== null) ffi.CloseHandle(restrictedTok);
    if (testSid !== null) ffi.LocalFree(testSid);
    if (worldSid !== null) ffi.koffi.free(worldSid);
    if (logonSid !== null) ffi.koffi.free(logonSid);
    if (tok !== null) ffi.CloseHandle(tok);
  }
}

/** Installs `SetConsoleCtrlHandler(NULL, TRUE)` so the runner survives Ctrl+C to finish cleanup & mirror child exit code. */
export async function ignoreRunnerCtrlC(): Promise<void> {
  const ffi = await loadWin32AclFfi();
  if (ffi !== null) {
    ffi.SetConsoleCtrlHandler(null, 1);
  }
}
