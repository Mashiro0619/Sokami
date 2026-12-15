// Native Win32 reverse window lookup via `koffi` for bare-coordinate / targetless Computer Use actions.
// Maps screen `(x, y)` (via `WindowFromPoint` -> `GetAncestor(GA_ROOT)`) or current foreground window
// to `{ hwnd, pid, app, windowTitle }` so anti-self-click and password-manager/UAC policies cannot be bypassed.
// Fail-closed: returns `null` on non-Windows, missing HWND, zero PID, or inaccessible/elevated processes.

import { createRequire } from "node:module";
import type { TargetDescriptor } from "./policy.ts";

const GA_ROOT = 2;
const PROCESS_QUERY_LIMITED_INFORMATION = 0x1000;

interface Win32WindowBindings {
  WindowFromPoint(pt: { x: number; y: number }): number | bigint;
  GetForegroundWindow(): number | bigint;
  GetAncestor(hwnd: number | bigint, flags: number): number | bigint;
  GetWindowThreadProcessId(hwnd: number | bigint, pidOut: [number]): number;
  GetWindowTextW(hwnd: number | bigint, buf: Uint16Array, maxCount: number): number;
  OpenProcess(access: number, inherit: number, pid: number): unknown;
  QueryFullProcessImageNameW(hProc: unknown, flags: number, buf: Uint16Array, sizeInOut: [number]): number;
  CloseHandle(handle: unknown): number;
}

let cachedBindings: Win32WindowBindings | null | undefined;

function loadBindings(): Win32WindowBindings | null {
  if (process.platform !== "win32") return null;
  if (cachedBindings !== undefined) return cachedBindings;
  try {
    const req = createRequire(import.meta.url);
    const koffi = req("koffi") as {
      load(name: string): { func(decl: string): (...args: unknown[]) => unknown };
      struct(name: string, fields: Record<string, unknown>): unknown;
    };
    const user32 = koffi.load("user32.dll");
    const kernel32 = koffi.load("kernel32.dll");
    koffi.struct("SOKAMI_CUA_POINT", { x: "int32", y: "int32" });
    cachedBindings = {
      WindowFromPoint: user32.func(
        "uintptr_t __stdcall WindowFromPoint(SOKAMI_CUA_POINT pt)",
      ) as Win32WindowBindings["WindowFromPoint"],
      GetForegroundWindow: user32.func(
        "uintptr_t __stdcall GetForegroundWindow()",
      ) as Win32WindowBindings["GetForegroundWindow"],
      GetAncestor: user32.func(
        "uintptr_t __stdcall GetAncestor(uintptr_t hwnd, uint32 flags)",
      ) as Win32WindowBindings["GetAncestor"],
      GetWindowThreadProcessId: user32.func(
        "uint32 __stdcall GetWindowThreadProcessId(uintptr_t hwnd, _Out_ uint32* pid)",
      ) as Win32WindowBindings["GetWindowThreadProcessId"],
      GetWindowTextW: user32.func(
        "int __stdcall GetWindowTextW(uintptr_t hwnd, _Out_ uint16* buf, int maxCount)",
      ) as Win32WindowBindings["GetWindowTextW"],
      OpenProcess: kernel32.func(
        "void* __stdcall OpenProcess(uint32 access, int inherit, uint32 pid)",
      ) as Win32WindowBindings["OpenProcess"],
      QueryFullProcessImageNameW: kernel32.func(
        "int __stdcall QueryFullProcessImageNameW(void* hProc, uint32 flags, _Out_ uint16* buf, _Inout_ uint32* size)",
      ) as Win32WindowBindings["QueryFullProcessImageNameW"],
      CloseHandle: kernel32.func("int __stdcall CloseHandle(void* handle)") as Win32WindowBindings["CloseHandle"],
    };
    return cachedBindings;
  } catch {
    cachedBindings = null;
    return null;
  }
}

function inspectHwnd(bindings: Win32WindowBindings, rawHwnd: number | bigint): TargetDescriptor | null {
  const h = BigInt(rawHwnd);
  if (h === 0n) return null;
  const rootRaw = bindings.GetAncestor(h, GA_ROOT);
  const root = BigInt(rootRaw) || h;
  const pidOut: [number] = [0];
  bindings.GetWindowThreadProcessId(root, pidOut);
  const pid = pidOut[0];
  if (!Number.isFinite(pid) || pid <= 0) return null;

  // Query process image name; fail closed if inaccessible (e.g. elevated UAC / secure desktop / protected process).
  const hProc = bindings.OpenProcess(PROCESS_QUERY_LIMITED_INFORMATION, 0, pid);
  if (!hProc) return null;
  let app: string | undefined;
  try {
    const pathBuf = new Uint16Array(1024);
    const size: [number] = [pathBuf.length];
    if (bindings.QueryFullProcessImageNameW(hProc, 0, pathBuf, size)) {
      const len = size[0];
      if (len > 0) {
        const fullPath = Buffer.from(pathBuf.buffer, 0, len * 2).toString("utf16le");
        app = fullPath.split(/[\\/]/).pop();
      }
    }
  } finally {
    bindings.CloseHandle(hProc);
  }
  if (app === undefined || app.trim() === "") return null;

  const titleBuf = new Uint16Array(512);
  const titleLen = bindings.GetWindowTextW(root, titleBuf, titleBuf.length);
  const windowTitle = titleLen > 0 ? Buffer.from(titleBuf.buffer, 0, titleLen * 2).toString("utf16le") : undefined;

  return {
    hwnd: `0x${root.toString(16)}`,
    pid,
    app,
    ...(windowTitle === undefined ? {} : { windowTitle }),
  };
}

/** Resolves the real top-level Win32 window owning screen coordinates `(x, y)`, or `null` (fail closed). */
export function probeWin32WindowAtPoint(x: number, y: number): TargetDescriptor | null {
  if (!Number.isFinite(x) || !Number.isFinite(y)) return null;
  const bindings = loadBindings();
  if (bindings === null) return null;
  try {
    const rawHwnd = bindings.WindowFromPoint({ x: Math.round(x), y: Math.round(y) });
    return inspectHwnd(bindings, rawHwnd);
  } catch {
    return null;
  }
}

/** Resolves the real top-level Win32 foreground window receiving bare keyboard input, or `null` (fail closed). */
export function probeWin32ForegroundWindow(): TargetDescriptor | null {
  const bindings = loadBindings();
  if (bindings === null) return null;
  try {
    const rawHwnd = bindings.GetForegroundWindow();
    return inspectHwnd(bindings, rawHwnd);
  } catch {
    return null;
  }
}
