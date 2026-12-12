// Windows taskbar theme reader (`SystemUsesLightTheme`) and adaptive system-tray icon selector.
// Separated from `tray.ts` without importing `electron` so pure logic and registry parsing run in plain Node tests.

import { createRequire } from "node:module";
import { join } from "node:path";

export type TrayTheme = "dark" | "light";

export interface TrayIconPaths {
  /** Boxless white glyph shown against a dark taskbar/tray (`SystemUsesLightTheme = 0`). */
  readonly onDark: string;
  /** Boxless obsidian glyph shown against a light taskbar/tray (`SystemUsesLightTheme = 1`). */
  readonly onLight: string;
}

const PERSONALIZE_SUBKEY = "Software\\Microsoft\\Windows\\CurrentVersion\\Themes\\Personalize";
const SYSTEM_USES_LIGHT_THEME = "SystemUsesLightTheme";
// Win64 canonical `(ULONG_PTR)(LONG)0x80000001` for `HKEY_CURRENT_USER` (low 32 bits match on x86/x64).
const HKEY_CURRENT_USER = 0x80000001n;
const RRF_RT_REG_DWORD = 0x00000010;
const REG_DWORD = 4;
const ERROR_SUCCESS = 0;

/** Win32 `WM_SETTINGCHANGE` broadcast sent when Windows taskbar or app theme changes. */
export const WM_SETTINGCHANGE = 0x001a;

type RegGetValueWFn = (
  hkey: bigint,
  subKey: string,
  valueName: string,
  flags: number,
  typeOut: number[],
  dataOut: number[],
  sizeOut: number[],
) => number;

interface KoffiAdvapiBinding {
  readonly regGetValueW: RegGetValueWFn;
}

let cachedBinding: KoffiAdvapiBinding | null | undefined;

function loadAdvapiBinding(): KoffiAdvapiBinding | null {
  if (cachedBinding !== undefined) return cachedBinding;
  try {
    const req = createRequire(import.meta.url);
    const koffi = req("koffi") as {
      load(name: string): {
        func(conv: string, name: string, ret: string, args: readonly string[]): RegGetValueWFn;
      };
    };
    const advapi32 = koffi.load("advapi32.dll");
    const regGetValueW = advapi32.func("__stdcall", "RegGetValueW", "int32", [
      "uintptr",
      "str16",
      "str16",
      "uint32",
      "_Out_ uint32 *",
      "_Out_ uint32 *",
      "_Inout_ uint32 *",
    ]);
    cachedBinding = { regGetValueW };
  } catch {
    cachedBinding = null;
  }
  return cachedBinding;
}

export function resolveTrayIconPaths(
  packaged: boolean,
  resourcesPath: string,
  mainDir: string,
  platform: NodeJS.Platform = process.platform,
): TrayIconPaths {
  const dir = packaged ? resourcesPath : join(mainDir, "../../build");
  const ext = platform === "win32" ? "ico" : "png";
  return {
    onDark: join(dir, `tray-on-dark.${ext}`),
    onLight: join(dir, `tray-on-light.${ext}`),
  };
}

export function resolveTrayIconPath(paths: TrayIconPaths, taskbarTheme: TrayTheme): string {
  return taskbarTheme === "light" ? paths.onLight : paths.onDark;
}

export function parseSystemUsesLightThemeDword(value: number | undefined, fallbackDark: boolean): TrayTheme {
  if (value === 1) return "light";
  if (value === 0) return "dark";
  return fallbackDark ? "dark" : "light";
}

/**
 * Reads `HKCU\...\Personalize\SystemUsesLightTheme` on Windows so tray glyph contrast follows the
 * taskbar/tray theme even in mixed mode (e.g. dark taskbar with light app mode). Falls back to
 * Electron's `nativeTheme.shouldUseDarkColors` on non-Windows platforms or when the key is absent.
 */
export function readWindowsTaskbarTheme(fallbackDark: boolean): TrayTheme {
  if (process.platform !== "win32") return fallbackDark ? "dark" : "light";
  const binding = loadAdvapiBinding();
  if (binding === null) return fallbackDark ? "dark" : "light";
  try {
    const typeOut = [0];
    const dataOut = [0];
    const sizeOut = [4];
    const rc = binding.regGetValueW(
      HKEY_CURRENT_USER,
      PERSONALIZE_SUBKEY,
      SYSTEM_USES_LIGHT_THEME,
      RRF_RT_REG_DWORD,
      typeOut,
      dataOut,
      sizeOut,
    );
    if (rc === ERROR_SUCCESS && typeOut[0] === REG_DWORD && sizeOut[0] === 4) {
      return parseSystemUsesLightThemeDword(dataOut[0], fallbackDark);
    }
  } catch {
    // Fall back to app-level dark-mode signal below if FFI read fails unexpectedly.
  }
  return fallbackDark ? "dark" : "light";
}
