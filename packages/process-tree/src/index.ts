// Shared Win32 Job Object process-tree controller (via `koffi` FFI) and child-process environment scrubbing.
// Used by `host-tool-shell`, `host-mcp` (stdio servers), and `host-hooks` (command hooks) so closing, timing out,
// or crashing the Host never leaks orphaned grandchild processes on Windows.

import { spawn } from "node:child_process";
import { createRequire } from "node:module";
import { join } from "node:path";
import { buildSafePathEnv } from "./launch.ts";

export interface ProcessTreeGuard {
  /** Kills the entire process tree cleanly and closes the underlying handle. */
  terminate(): void;
  /**
   * Releases the underlying handle once the child process has already exited.
   * Note: on Windows with `KILL_ON_JOB_CLOSE`, closing the Job handle also terminates any lingering descendants.
   */
  close(): void;
}

interface Win32JobBindings {
  CreateJobObjectW(attrs: unknown, name: unknown): unknown;
  SetInformationJobObject(job: unknown, infoClass: number, info: unknown, len: number): number;
  OpenProcess(access: number, inherit: number, pid: number): unknown;
  AssignProcessToJobObject(job: unknown, proc: unknown): number;
  WaitForSingleObject(handle: unknown, ms: number): number;
  TerminateJobObject(job: unknown, exitCode: number): number;
  CloseHandle(handle: unknown): number;
  GetLastError(): number;
  infoSize: number;
}

const JOB_OBJECT_LIMIT_KILL_ON_JOB_CLOSE = 0x00002000;
const JOB_OBJECT_EXTENDED_LIMIT_INFO_CLASS = 9;
const PROCESS_SET_QUOTA = 0x0100;
const PROCESS_TERMINATE = 0x0001;
const SYNCHRONIZE = 0x00100000;
const WAIT_OBJECT_0 = 0;
const ERROR_INVALID_PARAMETER = 87;

const SCRUBBED_ENV_KEY_RE =
  /^(?:SOKAMI_|ELECTRON_RUN_AS_NODE$|AWS_ACCESS_KEY_ID$|AWS_SESSION_TOKEN$|SSH_AUTH_SOCK$|GPG_AGENT_INFO$|KUBECONFIG$|DOCKER_AUTH_CONFIG$|DATABASE_URL$|DIRECT_URL$|REDIS_URL$|MONGODB_URI$|NODE_OPTIONS$|NODE_TLS_REJECT_UNAUTHORIZED$|LD_PRELOAD$|LD_LIBRARY_PATH$|LD_AUDIT$|DYLD_INSERT_LIBRARIES$|DYLD_LIBRARY_PATH$|DYLD_FRAMEWORK_PATH$|PYTHONSTARTUP$|PYTHONPATH$|BASH_ENV$|ENV$|PROMPT_COMMAND$|SHELLOPTS$|IFS$|ZDOTDIR$|RUBYOPT$|PERL5OPT$|DOTNET_STARTUP_HOOKS$|COR_PROFILER$|CORECLR_PROFILER$|CORECLR_ENABLE_PROFILING$|JAVA_TOOL_OPTIONS$|_JAVA_OPTIONS$|RIPGREP_CONFIG_PATH$|PGPASSWORD$|MYSQL_PWD$|NPM_CONFIG__AUTH$|AUTHORIZATION$)|(?:^|_)(?:SECRET|TOKEN|PASSWORD|PASSWD|API_?KEY|APIKEY|ACCESS_KEY|PRIVATE_KEY|CREDENTIAL|CREDENTIALS|COOKIE|PAT)(?:_|$)/i;

const URL_CREDENTIAL_ENV_KEY_RE =
  /^(?:(?:https?|all|ftp)_proxy|npm_config_(?:https?_)?proxy|(?:pip|uv)_(?:extra_)?index_url)$/i;

function scrubSingleUrlCredentials(value: string): string {
  if (!value.includes("@")) return value;
  try {
    const parsed = new URL(value);
    if (parsed.username !== "" || parsed.password !== "") {
      parsed.username = "";
      parsed.password = "";
      return parsed.toString();
    }
  } catch {
    // Non-URL proxy spec containing `@`: strip leading `user[:pass]@` authority segment defensively.
    return value.replace(/^([a-z][a-z0-9+.-]*:\/\/)?[^@/\s]+@/i, "$1");
  }
  return value;
}

function scrubProxyCredentials(value: string): string {
  if (!value.includes("@")) return value;
  if (!/\s/.test(value)) return scrubSingleUrlCredentials(value);
  return value.replace(/\S+/g, (token) => scrubSingleUrlCredentials(token));
}

let cachedBindings: Win32JobBindings | null | undefined;
let warnedKoffiFailure = false;

function loadWin32JobBindings(
  warn?: (message: string, fields: Record<string, unknown>) => void,
): Win32JobBindings | null {
  if (process.platform !== "win32") return null;
  if (cachedBindings !== undefined) return cachedBindings;
  try {
    const req = createRequire(import.meta.url);
    const koffi = req("koffi") as {
      load(name: string): { func(decl: string): (...args: unknown[]) => unknown };
      struct(name: string, fields: Record<string, unknown>): unknown;
      sizeof(type: unknown): number;
    };
    const kernel32 = koffi.load("kernel32.dll");
    const basicLimit = koffi.struct("SOKAMI_JOBOBJECT_BASIC_LIMIT_INFORMATION", {
      PerProcessUserTimeLimit: "int64",
      PerJobUserTimeLimit: "int64",
      LimitFlags: "uint32",
      MinimumWorkingSetSize: "uintptr_t",
      MaximumWorkingSetSize: "uintptr_t",
      ActiveProcessLimit: "uint32",
      Affinity: "uintptr_t",
      PriorityClass: "uint32",
      SchedulingClass: "uint32",
    });
    const ioCounters = koffi.struct("SOKAMI_IO_COUNTERS", {
      ReadOperationCount: "uint64",
      WriteOperationCount: "uint64",
      OtherOperationCount: "uint64",
      ReadTransferCount: "uint64",
      WriteTransferCount: "uint64",
      OtherTransferCount: "uint64",
    });
    const extendedLimit = koffi.struct("SOKAMI_JOBOBJECT_EXTENDED_LIMIT_INFORMATION", {
      BasicLimitInformation: basicLimit,
      IoInfo: ioCounters,
      ProcessMemoryLimit: "uintptr_t",
      JobMemoryLimit: "uintptr_t",
      PeakProcessMemoryUsed: "uintptr_t",
      PeakJobMemoryUsed: "uintptr_t",
    });
    cachedBindings = {
      CreateJobObjectW: kernel32.func(
        "void* __stdcall CreateJobObjectW(void* attrs, const uint16* name)",
      ) as Win32JobBindings["CreateJobObjectW"],
      SetInformationJobObject: kernel32.func(
        "int __stdcall SetInformationJobObject(void* job, int infoClass, SOKAMI_JOBOBJECT_EXTENDED_LIMIT_INFORMATION* info, uint32 len)",
      ) as Win32JobBindings["SetInformationJobObject"],
      OpenProcess: kernel32.func(
        "void* __stdcall OpenProcess(uint32 access, int inherit, uint32 pid)",
      ) as Win32JobBindings["OpenProcess"],
      AssignProcessToJobObject: kernel32.func(
        "int __stdcall AssignProcessToJobObject(void* job, void* proc)",
      ) as Win32JobBindings["AssignProcessToJobObject"],
      WaitForSingleObject: kernel32.func(
        "uint32 __stdcall WaitForSingleObject(void* handle, uint32 ms)",
      ) as Win32JobBindings["WaitForSingleObject"],
      TerminateJobObject: kernel32.func(
        "int __stdcall TerminateJobObject(void* job, uint32 exitCode)",
      ) as Win32JobBindings["TerminateJobObject"],
      CloseHandle: kernel32.func("int __stdcall CloseHandle(void* handle)") as Win32JobBindings["CloseHandle"],
      GetLastError: kernel32.func("uint32 __stdcall GetLastError()") as Win32JobBindings["GetLastError"],
      infoSize: koffi.sizeof(extendedLimit),
    };
    return cachedBindings;
  } catch (error) {
    if (!warnedKoffiFailure) {
      warnedKoffiFailure = true;
      warn?.("Win32 Job Object FFI (koffi) unavailable; falling back to taskkill.exe", {
        error: error instanceof Error ? error.message : String(error),
      });
    }
    cachedBindings = null;
    return null;
  }
}

function killDirectPid(pid: number): void {
  try {
    process.kill(pid, "SIGKILL");
  } catch {
    // Already exited.
  }
}

function fallbackKillTree(pid: number): void {
  if (process.platform === "win32") {
    const sysRoot = process.env.SystemRoot;
    const taskkillExe =
      typeof sysRoot === "string" && sysRoot !== "" ? join(sysRoot, "System32", "taskkill.exe") : "taskkill.exe";
    let fellBack = false;
    const fallbackOnce = (): void => {
      if (fellBack) return;
      fellBack = true;
      killDirectPid(pid);
    };
    try {
      const killer = spawn(taskkillExe, ["/F", "/T", "/PID", String(pid)], {
        env: scrubbedChildEnv(undefined, buildSafePathEnv()),
        windowsHide: true,
        stdio: "ignore",
      });
      killer.once("error", fallbackOnce);
      killer.once("exit", (code) => {
        if (code !== 0) fallbackOnce();
      });
      killer.unref();
    } catch {
      fallbackOnce();
    }
    return;
  }
  try {
    process.kill(-pid, "SIGKILL");
  } catch {
    killDirectPid(pid);
  }
}

/** Attaches `pid` to a dedicated Win32 Job Object (on Windows) or POSIX process-group fallback. */
export function attachProcessTreeGuard(
  pid: number | undefined,
  options?: {
    warn?: (message: string, fields: Record<string, unknown>) => void;
    /** Guards PID-based fallback termination after the direct child is already reaped (prevents recycled-PID kills). */
    isExited?: () => boolean;
  },
): ProcessTreeGuard {
  if (pid === undefined) {
    return { terminate() {}, close() {} };
  }
  const bindings = loadWin32JobBindings(options?.warn);
  if (bindings !== null) {
    const job = bindings.CreateJobObjectW(null, null);
    if (job) {
      const info = {
        BasicLimitInformation: {
          PerProcessUserTimeLimit: 0n,
          PerJobUserTimeLimit: 0n,
          LimitFlags: JOB_OBJECT_LIMIT_KILL_ON_JOB_CLOSE,
          MinimumWorkingSetSize: 0,
          MaximumWorkingSetSize: 0,
          ActiveProcessLimit: 0,
          Affinity: 0,
          PriorityClass: 0,
          SchedulingClass: 0,
        },
        IoInfo: {
          ReadOperationCount: 0n,
          WriteOperationCount: 0n,
          OtherOperationCount: 0n,
          ReadTransferCount: 0n,
          WriteTransferCount: 0n,
          OtherTransferCount: 0n,
        },
        ProcessMemoryLimit: 0,
        JobMemoryLimit: 0,
        PeakProcessMemoryUsed: 0,
        PeakJobMemoryUsed: 0,
      };
      const configured = bindings.SetInformationJobObject(
        job,
        JOB_OBJECT_EXTENDED_LIMIT_INFO_CLASS,
        info,
        bindings.infoSize,
      );
      const procHandle = bindings.OpenProcess(PROCESS_SET_QUOTA | PROCESS_TERMINATE | SYNCHRONIZE, 0, pid);
      if (configured !== 0 && procHandle) {
        const assigned = bindings.AssignProcessToJobObject(job, procHandle);
        if (assigned !== 0) {
          bindings.CloseHandle(procHandle);
          let closed = false;
          return {
            terminate() {
              if (closed) return;
              closed = true;
              try {
                bindings.TerminateJobObject(job, 1);
              } finally {
                bindings.CloseHandle(job);
              }
            },
            close() {
              if (closed) return;
              closed = true;
              bindings.CloseHandle(job);
            },
          };
        }
        // Short-lived child processes can exit between `OpenProcess` and `AssignProcessToJobObject`,
        // keeping `procHandle` valid while Node still holds the ChildProcess handle. `WaitForSingleObject(h, 0)`
        // returns `WAIT_OBJECT_0` unambiguously for exited processes (even when exit code happens to be 259).
        const alreadyExited = bindings.WaitForSingleObject(procHandle, 0) === WAIT_OBJECT_0;
        bindings.CloseHandle(procHandle);
        if (alreadyExited) {
          bindings.CloseHandle(job);
          return { terminate() {}, close() {} };
        }
      } else if (procHandle) {
        bindings.CloseHandle(procHandle);
      } else {
        const lastError = bindings.GetLastError();
        // Only return a no-op guard when the process is already gone (`isExited` or `ERROR_INVALID_PARAMETER=87`).
        // On `ERROR_ACCESS_DENIED` or transient failure for a still-running child, fall through to `fallbackKillTree`
        // (which still guards against recycled PIDs via `options?.isExited?.()`), preventing an unkillable child (F-P1-35).
        if (options?.isExited?.() === true || lastError === ERROR_INVALID_PARAMETER) {
          bindings.CloseHandle(job);
          return { terminate() {}, close() {} };
        }
        options?.warn?.("Win32 OpenProcess failed while attaching Job Object; falling back to taskkill guard", {
          pid,
          lastError,
        });
      }
      bindings.CloseHandle(job);
    }
  }

  let terminated = false;
  return {
    terminate() {
      if (terminated) return;
      terminated = true;
      if (options?.isExited?.() === true) return;
      fallbackKillTree(pid);
    },
    close() {
      terminated = true;
    },
  };
}

/**
 * Returns a copy of `baseEnv` (defaults to `process.env`) with Sokami internal variables, `ELECTRON_RUN_AS_NODE`,
 * and credential-shaped variables removed, merged with caller-supplied `extra` variables.
 * On Windows (or when `caseInsensitive` is `true`), keys are deduplicated case-insensitively so caller-provided
 * overrides like `path` or `Path` cleanly replace existing `PATH`/`Path` entries instead of colliding in libuv.
 */
export function scrubbedChildEnv(
  extra?: Readonly<Record<string, string>>,
  baseEnv: NodeJS.ProcessEnv = process.env,
  caseInsensitive: boolean = process.platform === "win32",
): Record<string, string> {
  const out: Record<string, string> = {};
  const lowerToKey = caseInsensitive ? new Map<string, string>() : undefined;
  const setEntry = (key: string, value: string): void => {
    if (lowerToKey !== undefined) {
      const lower = key.toLowerCase();
      const prev = lowerToKey.get(lower);
      if (prev !== undefined && prev !== key) {
        delete out[prev];
      }
      lowerToKey.set(lower, key);
    }
    out[key] = value;
  };
  for (const [key, value] of Object.entries(baseEnv)) {
    if (value === undefined) continue;
    if (SCRUBBED_ENV_KEY_RE.test(key)) continue;
    setEntry(key, URL_CREDENTIAL_ENV_KEY_RE.test(key) ? scrubProxyCredentials(value) : value);
  }
  if (extra !== undefined) {
    for (const [key, value] of Object.entries(extra)) {
      setEntry(key, value);
    }
  }
  return out;
}

export {
  buildSafePathEnv,
  chunkArgvPaths,
  findExecutableOnPath,
  findGitBash,
  projectLocalBinDirs,
  resolveProjectOrPathBinary,
  resolveSafeSubprocessLaunch,
  type SafeSubprocessLaunch,
  splitAbsolutePathSegments,
  WIN_EXE_PRIORITY,
} from "./launch.ts";
