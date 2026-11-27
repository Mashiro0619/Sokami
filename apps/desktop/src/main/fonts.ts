// Enumerating installed system font families on Windows via GDI `EnumFontFamiliesExW` (koffi).

import { createRequire } from "node:module";
import type { SystemFont } from "../shared/ipc.ts";
import type { MainLog } from "./log.ts";

/** Win32 `DEFAULT_CHARSET`: asks GDI to report every character set of every installed family. */
const DEFAULT_CHARSET = 1;
/** Win32 `GB2312_CHARSET` (Simplified Chinese). */
const GB2312_CHARSET = 134;
/** Win32 `CHINESEBIG5_CHARSET` (Traditional Chinese). */
const CHINESEBIG5_CHARSET = 136;
/** Low two bits of `lfPitchAndFamily`: `FIXED_PITCH = 1`. */
const PITCH_MASK = 0x03;
const FIXED_PITCH = 1;

/** Raw observation from one OS font enumeration callback. */
export interface RawFontRecord {
  readonly name: string;
  readonly charSet: number;
  readonly pitchAndFamily: number;
}

/**
 * Deduplicates and classifies raw GDI font records into a sorted list of installed font families.
 * Filters vertical `@`-prefixed variants and control-character names.
 */
export function aggregateFontRecords(records: Iterable<RawFontRecord>): SystemFont[] {
  const map = new Map<string, { monospace: boolean; cjk: boolean }>();
  for (const record of records) {
    const name = record.name.trim();
    if (name === "" || name.startsWith("@")) continue;
    let invalid = false;
    for (let i = 0; i < name.length; i += 1) {
      if (name.charCodeAt(i) < 0x20) {
        invalid = true;
        break;
      }
    }
    if (invalid) continue;
    const isCjk = record.charSet === GB2312_CHARSET || record.charSet === CHINESEBIG5_CHARSET;
    const isMono = (record.pitchAndFamily & PITCH_MASK) === FIXED_PITCH;
    const existing = map.get(name);
    if (existing === undefined) {
      map.set(name, { monospace: isMono, cjk: isCjk });
    } else {
      if (isMono) existing.monospace = true;
      if (isCjk) existing.cjk = true;
    }
  }
  return [...map.entries()]
    .map(([name, flags]): SystemFont => ({ name, monospace: flags.monospace, cjk: flags.cjk }))
    .sort((a, b) => a.name.localeCompare(b.name, "zh-CN", { sensitivity: "base" }));
}

interface KoffiRuntime {
  struct(name: string, fields: Record<string, unknown>): unknown;
  array(type: unknown, length: number, hint?: string): unknown;
  proto(signature: string): unknown;
  pointer(type: unknown): unknown;
  load(lib: string): { func(signature: string): (...args: unknown[]) => unknown };
  register(fn: (...args: unknown[]) => unknown, ptrType: unknown): unknown;
  unregister(cb: unknown): void;
  decode(ptr: unknown, type: unknown): Record<string, unknown>;
}

interface Win32FontBinding {
  readonly logFontStruct: unknown;
  readonly callbackPtr: unknown;
  readonly getDC: (hwnd: unknown) => unknown;
  readonly releaseDC: (hwnd: unknown, hdc: unknown) => number;
  readonly enumFontFamiliesExW: (
    hdc: unknown,
    logFont: unknown,
    callback: unknown,
    lParam: number,
    flags: number,
  ) => number;
  readonly koffi: KoffiRuntime;
}

let cachedBinding: Win32FontBinding | null | undefined;

function loadWin32Binding(log?: MainLog): Win32FontBinding | null {
  if (cachedBinding !== undefined) return cachedBinding;
  if (process.platform !== "win32") {
    cachedBinding = null;
    return null;
  }
  try {
    const require = createRequire(import.meta.url);
    const koffi = require("koffi") as KoffiRuntime;
    const logFontStruct = koffi.struct("SokamiLogFontW", {
      lfHeight: "int32",
      lfWidth: "int32",
      lfEscapement: "int32",
      lfOrientation: "int32",
      lfWeight: "int32",
      lfItalic: "uint8",
      lfUnderline: "uint8",
      lfStrikeOut: "uint8",
      lfCharSet: "uint8",
      lfOutPrecision: "uint8",
      lfClipPrecision: "uint8",
      lfQuality: "uint8",
      lfPitchAndFamily: "uint8",
      lfFaceName: koffi.array("char16", 32, "String"),
    });
    const callbackProto = koffi.proto(
      "int __stdcall SokamiFontEnumProc(void *lpelfe, void *lpntme, uint32 fontType, intptr lParam)",
    );
    const callbackPtr = koffi.pointer(callbackProto);
    const user32 = koffi.load("user32.dll");
    const gdi32 = koffi.load("gdi32.dll");
    const getDC = user32.func("void* __stdcall GetDC(void *hWnd)") as (hwnd: unknown) => unknown;
    const releaseDC = user32.func("int __stdcall ReleaseDC(void *hWnd, void *hDC)") as (
      hwnd: unknown,
      hdc: unknown,
    ) => number;
    const enumFontFamiliesExW = gdi32.func(
      "int __stdcall EnumFontFamiliesExW(void *hdc, SokamiLogFontW *lpLogfont, SokamiFontEnumProc *lpProc, intptr lParam, uint32 dwFlags)",
    ) as Win32FontBinding["enumFontFamiliesExW"];

    cachedBinding = { logFontStruct, callbackPtr, getDC, releaseDC, enumFontFamiliesExW, koffi };
    return cachedBinding;
  } catch (error) {
    log?.warn("fonts", "failed to initialize Win32 font enumeration", { error });
    cachedBinding = null;
    return null;
  }
}

/** Lists installed font families on the current machine. Returns `[]` on unsupported platforms or GDI errors. */
export function listSystemFonts(log?: MainLog): readonly SystemFont[] {
  const binding = loadWin32Binding(log);
  if (binding === null) return [];

  const hdc = binding.getDC(null);
  if (!hdc) return [];

  const records: RawFontRecord[] = [];
  const callback = binding.koffi.register((lpelfe: unknown) => {
    try {
      const lf = binding.koffi.decode(lpelfe, binding.logFontStruct);
      const faceName = lf.lfFaceName;
      if (typeof faceName === "string") {
        records.push({
          name: faceName,
          charSet: Number(lf.lfCharSet ?? 0),
          pitchAndFamily: Number(lf.lfPitchAndFamily ?? 0),
        });
      }
    } catch {
      // Skip malformed entry without aborting the enumeration.
    }
    return 1;
  }, binding.callbackPtr);

  try {
    binding.enumFontFamiliesExW(
      hdc,
      {
        lfHeight: 0,
        lfWidth: 0,
        lfEscapement: 0,
        lfOrientation: 0,
        lfWeight: 0,
        lfItalic: 0,
        lfUnderline: 0,
        lfStrikeOut: 0,
        lfCharSet: DEFAULT_CHARSET,
        lfOutPrecision: 0,
        lfClipPrecision: 0,
        lfQuality: 0,
        lfPitchAndFamily: 0,
        lfFaceName: "",
      },
      callback,
      0,
      0,
    );
  } catch (error) {
    log?.warn("fonts", "Win32 EnumFontFamiliesExW failed", { error });
    return [];
  } finally {
    binding.koffi.unregister(callback);
    binding.releaseDC(null, hdc);
  }

  return aggregateFontRecords(records);
}
