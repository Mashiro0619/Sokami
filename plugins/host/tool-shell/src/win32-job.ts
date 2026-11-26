// Win32 Job Object process-tree controller via `koffi` FFI (verified in Node 24 & Electron 45).
// Assigning every spawned shell to a Job Object with `JOB_OBJECT_LIMIT_KILL_ON_JOB_CLOSE` guarantees:
//   1. `terminate()` kills the entire process tree including detached/orphaned grandchildren.
//   2. If the Host crashes unexpectedly, the Windows kernel closes the handle and kills all children automatically.

import { spawnSync } from "node:child_process";
import { createRequire } from "node:module";

export interface ProcessTreeGuard {
  /** Kills the entire process tree cleanly and closes the underlying handle. */
  terminate(): void;
  /** Closes the handle without killing (only call AFTER the child tree has naturally exited). */
  close(): void;
}

interface Win32JobBindings {
  CreateJobObjectW(attrs: unknown, name: unknown): unknown;
  SetInformationJobObject(job: unknown, infoClass: number, info: unknown, len: number): number;
  OpenProcess(access: number, inherit: number, pid: number): unknown;
  AssignProcessToJobObject(job: unknown, proc: unknown): number;
  TerminateJobObject(job: unknown, exitCode: number): number;
  CloseHandle(handle: unknown): number;
  infoSize: number;
}

const JOB_OBJECT_LIMIT_KILL_ON_JOB_CLOSE = 0x00002000;
const JOB_OBJECT_EXTENDED_LIMIT_INFO_CLASS = 9;
const PROCESS_SET_QUOTA = 0x0100;
const PROCESS_TERMINATE = 0x0001;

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
      TerminateJobObject: kernel32.func(
        "int __stdcall TerminateJobObject(void* job, uint32 exitCode)",
      ) as Win32JobBindings["TerminateJobObject"],
      CloseHandle: kernel32.func("int __stdcall CloseHandle(void* handle)") as Win32JobBindings["CloseHandle"],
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

function fallbackKillTree(pid: number): void {
  if (process.platform === "win32") {
    spawnSync("taskkill.exe", ["/F", "/T", "/PID", String(pid)], { windowsHide: true, timeout: 5000 });
    return;
  }
  try {
    process.kill(-pid, "SIGKILL");
  } catch {
    try {
      process.kill(pid, "SIGKILL");
    } catch {
      // Already exited.
    }
  }
}

/** Attaches `pid` to a dedicated Win32 Job Object (on Windows) or POSIX process-group fallback. */
export function attachProcessTreeGuard(
  pid: number | undefined,
  options?: { warn?: (message: string, fields: Record<string, unknown>) => void },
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
      const procHandle = bindings.OpenProcess(PROCESS_SET_QUOTA | PROCESS_TERMINATE, 0, pid);
      if (configured !== 0 && procHandle) {
        const assigned = bindings.AssignProcessToJobObject(job, procHandle);
        bindings.CloseHandle(procHandle);
        if (assigned !== 0) {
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
      } else if (procHandle) {
        bindings.CloseHandle(procHandle);
      }
      bindings.CloseHandle(job);
    }
  }

  let terminated = false;
  return {
    terminate() {
      if (terminated) return;
      terminated = true;
      fallbackKillTree(pid);
    },
    close() {
      terminated = true;
    },
  };
}
