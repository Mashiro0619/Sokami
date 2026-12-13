// Hold the original by identity throughout the last content check. No async work
// (including hashing a large file) belongs between the two no-replace renames.
import { createRequire } from "node:module";
import { toNamespacedPath } from "node:path";
import { SokamiError } from "@sokami/contracts";
import { ChangesErrorCode } from "./protocol.ts";

function bindings() {
  const koffi = createRequire(import.meta.url)("koffi") as typeof import("koffi");
  const kernel = koffi.load("kernel32.dll");
  const open = kernel.func(
    "intptr_t __stdcall CreateFileW(str16, uint32_t, uint32_t, void *, uint32_t, uint32_t, void *)",
  );
  const close = kernel.func("int __stdcall CloseHandle(intptr_t)");
  const setInfo = kernel.func("int __stdcall SetFileInformationByHandle(intptr_t, uint32_t, void *, uint32_t)");
  const lastError = kernel.func("uint32_t __stdcall GetLastError()");
  const layout = koffi.struct(null, { flags: "uint32_t", root: "void *", bytes: "uint32_t", name: "uint16_t" });

  function claim(path: string): number | bigint {
    // GENERIC_READ | DELETE, FILE_SHARE_READ, OPEN_EXISTING, FILE_FLAG_OPEN_REPARSE_POINT.
    // An existing writer or delete handle must prevent both replacement and removal.
    const handle = open(toNamespacedPath(path), 0x80010000, 1, null, 3, 0x00200000, null);
    if (handle === -1 || handle === -1n) {
      const code = lastError();
      throw new SokamiError(ChangesErrorCode.changed, "Cannot reserve the file for restoration", {
        details: { path, win32: code },
      });
    }
    return handle;
  }

  function destination(path: string) {
    // FILE_RENAME_INFO with ReplaceIfExists = FALSE and RootDirectory = NULL.
    const name = Buffer.from(toNamespacedPath(path), "utf16le");
    const bytes = Buffer.alloc(koffi.sizeof(layout) + name.length);
    bytes.writeUInt32LE(name.length, koffi.offsetof(layout, "bytes"));
    name.copy(bytes, koffi.offsetof(layout, "name"));
    return bytes;
  }

  function move(handle: number | bigint, target: Buffer) {
    return setInfo(handle, 3, target, target.length) !== 0;
  }
  return { claim, close, destination, move, lastError };
}

let api: ReturnType<typeof bindings> | undefined;

/** Caller owns the journal and directory. If the original could not be returned,
 * its parking path must survive cleanup. */
export async function publishWindowsChange(
  path: string,
  parked: string,
  next: string | null,
  validateLocked: () => Promise<void>,
) {
  api ??= bindings();
  const win = api;
  const original = win.destination(path);
  const backup = win.destination(parked);
  const source = win.claim(path);
  try {
    const replacement = next === null ? null : win.claim(next);
    try {
      await validateLocked();
      if (!win.move(source, backup)) {
        throw new SokamiError(ChangesErrorCode.restoreFailed, "Could not move the original file", {
          details: { path, win32: win.lastError() },
        });
      }
      if (replacement !== null && !win.move(replacement, original)) {
        const code = win.lastError();
        if (!win.move(source, original)) {
          throw new SokamiError(ChangesErrorCode.interrupted, `File preserved at ${parked}`, {
            details: { path, retainedPath: parked, win32: code, returnError: win.lastError() },
          });
        }
        throw new SokamiError(ChangesErrorCode.restoreFailed, "Could not publish replacement file", {
          details: { path, win32: code },
        });
      }
    } finally {
      if (replacement !== null) win.close(replacement);
    }
  } finally {
    win.close(source);
  }
}
