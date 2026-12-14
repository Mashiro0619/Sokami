// Native Windows WinRT ToastNotification backend via `koffi` (`combase.dll`).
// Releases WinRT event registration tokens (`Activated` / `Dismissed` / `Failed`) and COM references deterministically
// so repeated notifications never accumulate Windows Event/Semaphore kernel handles.

import { createRequire } from "node:module";
import type { NotificationFactory, NotificationLike } from "./notifications.ts";

const IID_IUNKNOWN = "00000000-0000-0000-c000-000000000046";
const IID_ITOAST_NOTIF_MGR_STATICS = "50ac103f-d235-4598-bbef-98fe4d1a3ad4";
const IID_ITOAST_NOTIF_MGR_STATICS2 = "7ab93c52-0e48-4750-ba9d-1a4113981847";
const IID_ITOAST_NOTIF_FACTORY = "04124b20-82c6-4229-b109-fd9ed4662b53";
const IID_ITOAST_NOTIF2 = "9dfb9fd1-143a-490e-90bf-b9fba7132de7";
const IID_IXML_DOCUMENT_IO = "6cd0e74e-ee65-4489-9ebf-ca43e87ba637";
const IID_ACTIVATED_HANDLER = "ab54de2d-97d9-5528-b6ad-105afe156530";
const IID_DISMISSED_HANDLER = "61c2402f-0ed0-5a18-ab69-59f4aa99a368";
const IID_FAILED_HANDLER = "95e3e803-c969-5e3a-9753-ea2ad22a9a33";

const S_OK = 0;
const E_NOINTERFACE = -2147467262;
const DISMISS_REASON_TIMED_OUT = 2;
const DEFAULT_TOAST_GROUP = "sokami";
const MAX_WINRT_TAG_LEN = 64;

type ToastEventName = "click" | "close" | "failed";

/** Converts a standard hyphenated UUID string into a 16-byte Windows little-endian GUID buffer. */
export function guidToBytes(guid: string): Uint8Array {
  const parts = guid.toLowerCase().split("-");
  if (parts.length !== 5) throw new Error(`Invalid GUID: ${guid}`);
  const p0 = parts[0] ?? "";
  const p1 = parts[1] ?? "";
  const p2 = parts[2] ?? "";
  const p3 = parts[3] ?? "";
  const p4 = parts[4] ?? "";
  if (p0.length !== 8 || p1.length !== 4 || p2.length !== 4 || p3.length !== 4 || p4.length !== 12) {
    throw new Error(`Invalid GUID: ${guid}`);
  }
  const buf = Buffer.alloc(16);
  buf.writeUInt32LE(Number.parseInt(p0, 16), 0);
  buf.writeUInt16LE(Number.parseInt(p1, 16), 4);
  buf.writeUInt16LE(Number.parseInt(p2, 16), 6);
  buf.writeUInt16BE(Number.parseInt(p3, 16), 8);
  Buffer.from(p4, "hex").copy(buf, 10);
  return buf;
}

/** Formats a 16-byte Windows GUID buffer into a lowercase hyphenated UUID string. */
export function bytesToGuid(bytes: Uint8Array): string {
  const buf = Buffer.from(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  if (buf.byteLength < 16) throw new Error(`GUID buffer too short: ${buf.byteLength}`);
  return [
    buf.readUInt32LE(0).toString(16).padStart(8, "0"),
    buf.readUInt16LE(4).toString(16).padStart(4, "0"),
    buf.readUInt16LE(6).toString(16).padStart(4, "0"),
    buf.readUInt16BE(8).toString(16).padStart(4, "0"),
    buf.subarray(10, 16).toString("hex"),
  ].join("-");
}

/** Strips invalid XML 1.0 control characters and lone surrogates, then escapes XML markup characters. */
export function escapeToastXml(value: string): string {
  let clean = "";
  for (let i = 0; i < value.length; i += 1) {
    const code = value.charCodeAt(i);
    if (code >= 0xd800 && code <= 0xdbff) {
      const next = value.charCodeAt(i + 1);
      if (next >= 0xdc00 && next <= 0xdfff) {
        clean += value.slice(i, i + 2);
        i += 1;
      } else {
        clean += "\uFFFD";
      }
      continue;
    }
    if (code >= 0xdc00 && code <= 0xdfff) {
      clean += "\uFFFD";
      continue;
    }
    if (code === 0x09 || code === 0x0a || code === 0x0d || (code >= 0x20 && code !== 0xfffe && code !== 0xffff)) {
      clean += value.charAt(i);
    }
  }
  return clean
    .replaceAll("&", "&amp;")
    .replaceAll("<", "&lt;")
    .replaceAll(">", "&gt;")
    .replaceAll('"', "&quot;")
    .replaceAll("'", "&apos;");
}

/** Builds a Windows ToastGeneric XML payload with escaped text and optional silent audio suppression. */
export function buildToastXml(options: {
  readonly title: string;
  readonly body: string;
  readonly silent: boolean;
}): string {
  const titleXml = escapeToastXml(options.title);
  const bodyXml = options.body !== "" ? `<text>${escapeToastXml(options.body)}</text>` : "";
  const audioXml = options.silent ? '<audio silent="true"/>' : "";
  return `<toast><visual><binding template="ToastGeneric"><text>${titleXml}</text>${bodyXml}</binding></visual>${audioXml}</toast>`;
}

/** Sanitizes a toast tag or group into a non-empty WinRT-safe identifier (<= 64 characters). */
export function normalizeToastTag(raw: string | undefined, fallback: string): string {
  const trimmed = (raw ?? "").trim();
  const value = trimmed === "" ? fallback : trimmed;
  return value.length <= MAX_WINRT_TAG_LEN ? value : value.slice(0, MAX_WINRT_TAG_LEN);
}

type PtrVal = number | bigint;

interface KoffiProtoLike {
  readonly name: string;
}

interface KoffiRuntime {
  sizeof(type: string): number;
  proto(signature: string): KoffiProtoLike;
  pointer(type: KoffiProtoLike): unknown;
  alloc(type: string, count: number): unknown;
  free(ptr: unknown): void;
  address(ptr: unknown): PtrVal;
  register(fn: (...args: PtrVal[]) => number, ptrType: unknown): unknown;
  encode(target: unknown, offsetOrType: number | string, typeOrVal: string | PtrVal, value?: PtrVal): void;
  decode(target: unknown, offsetOrType: number | string | KoffiProtoLike, typeOrLen?: string | number): unknown;
  load(lib: string): { func(signature: string): (...args: unknown[]) => unknown };
}

interface ComHandlerRecord {
  readonly mem: unknown;
  refCount: number;
  readonly expectedIid: string;
  readonly onInvoke: (sender: PtrVal, args: PtrVal) => void;
}

interface WinRtRuntime {
  readonly koffi: KoffiRuntime;
  readonly ptrSize: number;
  readonly roInitialize: (initType: number) => number;
  readonly windowsCreateString: (source: string, length: number, out: bigint[]) => number;
  readonly windowsDeleteString: (hstr: bigint) => number;
  readonly roGetActivationFactory: (classId: bigint, iid: Uint8Array, out: bigint[]) => number;
  readonly roActivateInstance: (classId: bigint, out: bigint[]) => number;
  readonly protoQI: KoffiProtoLike;
  readonly protoRelease: KoffiProtoLike;
  readonly protoPtrOut: KoffiProtoLike;
  readonly protoHstrPtrOut: KoffiProtoLike;
  readonly protoPtrPtrOut: KoffiProtoLike;
  readonly protoHstr: KoffiProtoLike;
  readonly protoPtr: KoffiProtoLike;
  readonly protoAddEvent: KoffiProtoLike;
  readonly protoRemoveEvent: KoffiProtoLike;
  readonly protoInt32Out: KoffiProtoLike;
  readonly proto3Hstr: KoffiProtoLike;
  readonly fnCache: Map<string, (...args: unknown[]) => unknown>;
  readonly staticVtableAddr: bigint;
  readonly comHandlers: Map<bigint, ComHandlerRecord>;
}

let cachedRuntime: WinRtRuntime | null | undefined;

function toBigInt(ptr: PtrVal): bigint {
  return typeof ptr === "bigint" ? ptr : BigInt(ptr);
}

function loadWinRtRuntime(logWarn?: (message: string, fields?: Record<string, unknown>) => void): WinRtRuntime | null {
  if (cachedRuntime !== undefined) return cachedRuntime;
  if (process.platform !== "win32") {
    cachedRuntime = null;
    return null;
  }
  try {
    const req = createRequire(import.meta.url);
    const koffi = req("koffi") as KoffiRuntime;
    const ptrSize = koffi.sizeof("uintptr");
    const combase = koffi.load("combase.dll");

    const roInitialize = combase.func("int32 RoInitialize(int32 initType)") as (initType: number) => number;
    const windowsCreateString = combase.func(
      "int32 WindowsCreateString(str16 sourceString, uint32 length, _Out_ uintptr *string)",
    ) as (source: string, length: number, out: bigint[]) => number;
    const windowsDeleteString = combase.func("int32 WindowsDeleteString(uintptr string)") as (hstr: bigint) => number;
    const roGetActivationFactory = combase.func(
      "int32 RoGetActivationFactory(uintptr activatableClassId, const uint8 *iid, _Out_ uintptr *factory)",
    ) as (classId: bigint, iid: Uint8Array, out: bigint[]) => number;
    const roActivateInstance = combase.func(
      "int32 RoActivateInstance(uintptr activatableClassId, _Out_ uintptr *instance)",
    ) as (classId: bigint, out: bigint[]) => number;

    const protoQI = koffi.proto("int32 __stdcall SokamiWinToastQI(uintptr self, const uint8 *iid, _Out_ uintptr *out)");
    const protoRelease = koffi.proto("uint32 __stdcall SokamiWinToastRelease(uintptr self)");
    const protoPtrOut = koffi.proto("int32 __stdcall SokamiWinToastPtrOut(uintptr self, _Out_ uintptr *out)");
    const protoHstrPtrOut = koffi.proto(
      "int32 __stdcall SokamiWinToastHstrPtrOut(uintptr self, uintptr hstr, _Out_ uintptr *out)",
    );
    const protoPtrPtrOut = koffi.proto(
      "int32 __stdcall SokamiWinToastPtrPtrOut(uintptr self, uintptr arg, _Out_ uintptr *out)",
    );
    const protoHstr = koffi.proto("int32 __stdcall SokamiWinToastHstr(uintptr self, uintptr hstr)");
    const protoPtr = koffi.proto("int32 __stdcall SokamiWinToastPtr(uintptr self, uintptr arg)");
    const protoAddEvent = koffi.proto(
      "int32 __stdcall SokamiWinToastAddEvent(uintptr self, uintptr handler, _Out_ int64 *token)",
    );
    const protoRemoveEvent = koffi.proto("int32 __stdcall SokamiWinToastRemoveEvent(uintptr self, int64 token)");
    const protoInt32Out = koffi.proto("int32 __stdcall SokamiWinToastInt32Out(uintptr self, _Out_ int32 *out)");
    const proto3Hstr = koffi.proto(
      "int32 __stdcall SokamiWinToast3Hstr(uintptr self, uintptr a, uintptr b, uintptr c)",
    );

    const cbQIProto = koffi.proto("int32 __stdcall SokamiWinToastCbQI(uintptr self, uintptr riid, uintptr ppv)");
    const cbAddRefProto = koffi.proto("uint32 __stdcall SokamiWinToastCbAddRef(uintptr self)");
    const cbReleaseProto = koffi.proto("uint32 __stdcall SokamiWinToastCbRelease(uintptr self)");
    const cbInvokeProto = koffi.proto(
      "int32 __stdcall SokamiWinToastCbInvoke(uintptr self, uintptr sender, uintptr args)",
    );

    // Non-agile STA COM handlers: Windows COM marshals all event callbacks onto the main UI STA thread.
    // Four process-lifetime trampolines are shared across every toast instance via a single static vtable.
    const comHandlers = new Map<bigint, ComHandlerRecord>();
    const cbQiPtr = koffi.register((self, riid, ppv) => {
      const rec = comHandlers.get(toBigInt(self));
      if (rec === undefined) return E_NOINTERFACE;
      const rawBytes = koffi.decode(riid, "uint8", 16) as ArrayLike<number>;
      const requested = bytesToGuid(Uint8Array.from(rawBytes));
      if (requested === IID_IUNKNOWN || requested === rec.expectedIid) {
        rec.refCount += 1;
        koffi.encode(ppv, "uintptr", self);
        return S_OK;
      }
      koffi.encode(ppv, "uintptr", 0n);
      return E_NOINTERFACE;
    }, koffi.pointer(cbQIProto));

    const cbAddRefPtr = koffi.register((self) => {
      const rec = comHandlers.get(toBigInt(self));
      if (rec === undefined) return 0;
      rec.refCount += 1;
      return rec.refCount;
    }, koffi.pointer(cbAddRefProto));

    const cbReleasePtr = koffi.register((self) => {
      const key = toBigInt(self);
      const rec = comHandlers.get(key);
      if (rec === undefined) return 0;
      rec.refCount -= 1;
      if (rec.refCount <= 0) {
        comHandlers.delete(key);
        koffi.free(rec.mem);
        return 0;
      }
      return rec.refCount;
    }, koffi.pointer(cbReleaseProto));

    const cbInvokePtr = koffi.register((self, sender, args) => {
      const rec = comHandlers.get(toBigInt(self));
      if (rec !== undefined) {
        try {
          rec.onInvoke(sender, args);
        } catch {
          // Never throw across COM ABI boundaries.
        }
      }
      return S_OK;
    }, koffi.pointer(cbInvokeProto));

    const staticVtable = koffi.alloc("uintptr", 4);
    koffi.encode(staticVtable, 0 * ptrSize, "uintptr", toBigInt(koffi.address(cbQiPtr)));
    koffi.encode(staticVtable, 1 * ptrSize, "uintptr", toBigInt(koffi.address(cbAddRefPtr)));
    koffi.encode(staticVtable, 2 * ptrSize, "uintptr", toBigInt(koffi.address(cbReleasePtr)));
    koffi.encode(staticVtable, 3 * ptrSize, "uintptr", toBigInt(koffi.address(cbInvokePtr)));

    cachedRuntime = {
      koffi,
      ptrSize,
      roInitialize,
      windowsCreateString,
      windowsDeleteString,
      roGetActivationFactory,
      roActivateInstance,
      protoQI,
      protoRelease,
      protoPtrOut,
      protoHstrPtrOut,
      protoPtrPtrOut,
      protoHstr,
      protoPtr,
      protoAddEvent,
      protoRemoveEvent,
      protoInt32Out,
      proto3Hstr,
      fnCache: new Map(),
      staticVtableAddr: toBigInt(koffi.address(staticVtable)),
      comHandlers,
    };
    return cachedRuntime;
  } catch (error) {
    logWarn?.("failed to initialize Windows WinRT toast runtime", { error });
    cachedRuntime = null;
    return null;
  }
}

export interface WindowsToastFactoryOptions {
  readonly appUserModelId: string;
  readonly group?: string;
  readonly logWarn?: (message: string, fields?: Record<string, unknown>) => void;
}

interface WinRtSession {
  readonly mgrStatics: bigint;
  readonly mgrStatics2: bigint;
  readonly history: bigint;
  readonly notifFactory: bigint;
  readonly notifier: bigint;
}

/**
 * Creates a Windows native WinRT `ToastNotification` factory that deterministically unregisters
 * COM event handlers and releases `IToastNotification` references on click, dismissal, replacement,
 * eviction, and shutdown. Returns `null` on non-Windows or when WinRT Toast APIs are unavailable.
 */
export function createWindowsToastFactory(options: WindowsToastFactoryOptions): NotificationFactory | null {
  const loaded = loadWinRtRuntime(options.logWarn);
  if (loaded === null) return null;
  const rt: WinRtRuntime = loaded;

  const aumid = options.appUserModelId;
  const group = normalizeToastTag(options.group, DEFAULT_TOAST_GROUP);
  const guidMgrStatics = guidToBytes(IID_ITOAST_NOTIF_MGR_STATICS);
  const guidMgrStatics2 = guidToBytes(IID_ITOAST_NOTIF_MGR_STATICS2);
  const guidNotifFactory = guidToBytes(IID_ITOAST_NOTIF_FACTORY);
  const guidNotif2 = guidToBytes(IID_ITOAST_NOTIF2);
  const guidXmlIo = guidToBytes(IID_IXML_DOCUMENT_IO);

  function vtableFn(objPtr: bigint, slot: number, proto: KoffiProtoLike): (...args: unknown[]) => unknown {
    const vtblPtr = toBigInt(rt.koffi.decode(objPtr, "uintptr") as PtrVal);
    const fnPtr = toBigInt(rt.koffi.decode(vtblPtr, slot * rt.ptrSize, "uintptr") as PtrVal);
    const cacheKey = `${fnPtr}:${proto.name}`;
    let fn = rt.fnCache.get(cacheKey);
    if (fn === undefined) {
      fn = rt.koffi.decode(fnPtr, proto) as (...args: unknown[]) => unknown;
      rt.fnCache.set(cacheKey, fn);
    }
    return fn;
  }

  function withHString<T>(value: string, fn: (hstr: bigint) => T): T {
    const out = [0n];
    const hr = rt.windowsCreateString(value, value.length, out);
    if (hr < 0) throw new Error(`WindowsCreateString failed: 0x${(hr >>> 0).toString(16)}`);
    const hstr = toBigInt(out[0] ?? 0n);
    try {
      return fn(hstr);
    } finally {
      rt.windowsDeleteString(hstr);
    }
  }

  function releaseCom(ptr: bigint | undefined): void {
    if (ptr === undefined || ptr === 0n) return;
    try {
      vtableFn(ptr, 2, rt.protoRelease)(ptr);
    } catch {
      // Ignore shutdown release errors.
    }
  }

  function createHandler(
    expectedIid: string,
    onInvoke: (sender: PtrVal, args: PtrVal) => void,
  ): { readonly addr: bigint; releaseLocal(): void } {
    const mem = rt.koffi.alloc("uintptr", 1);
    rt.koffi.encode(mem, "uintptr", rt.staticVtableAddr);
    const addr = toBigInt(rt.koffi.address(mem));
    rt.comHandlers.set(addr, { mem, refCount: 1, expectedIid, onInvoke });
    return {
      addr,
      releaseLocal() {
        const rec = rt.comHandlers.get(addr);
        if (rec === undefined) return;
        rec.refCount -= 1;
        if (rec.refCount <= 0) {
          rt.comHandlers.delete(addr);
          rt.koffi.free(rec.mem);
        }
      },
    };
  }

  let session: WinRtSession | null | undefined;
  let disposed = false;
  let seq = 0;

  function ensureSession(): WinRtSession | null {
    if (disposed) return null;
    if (session !== undefined) return session;
    let mgrStatics = 0n;
    let mgrStatics2 = 0n;
    let history = 0n;
    let notifFactory = 0n;
    let notifier = 0n;
    try {
      // Main process UI thread is already STA; S_OK (0), S_FALSE (1), or RPC_E_CHANGED_MODE (0x80010106) are all valid.
      rt.roInitialize(0);

      const mgrOut = [0n];
      const hrMgr = withHString("Windows.UI.Notifications.ToastNotificationManager", (h) =>
        rt.roGetActivationFactory(h, guidMgrStatics, mgrOut),
      );
      if (hrMgr < 0) throw new Error(`ToastNotificationManager statics failed: 0x${(hrMgr >>> 0).toString(16)}`);
      mgrStatics = toBigInt(mgrOut[0] ?? 0n);

      const mgr2Out = [0n];
      const hrMgr2 = withHString("Windows.UI.Notifications.ToastNotificationManager", (h) =>
        rt.roGetActivationFactory(h, guidMgrStatics2, mgr2Out),
      );
      if (hrMgr2 >= 0) {
        mgrStatics2 = toBigInt(mgr2Out[0] ?? 0n);
        const histOut = [0n];
        if ((vtableFn(mgrStatics2, 6, rt.protoPtrOut)(mgrStatics2, histOut) as number) >= 0) {
          history = toBigInt(histOut[0] ?? 0n);
        }
      }

      const factoryOut = [0n];
      const hrFactory = withHString("Windows.UI.Notifications.ToastNotification", (h) =>
        rt.roGetActivationFactory(h, guidNotifFactory, factoryOut),
      );
      if (hrFactory < 0) throw new Error(`ToastNotification factory failed: 0x${(hrFactory >>> 0).toString(16)}`);
      notifFactory = toBigInt(factoryOut[0] ?? 0n);

      const notifierOut = [0n];
      const hrNotifier = withHString(
        aumid,
        (h) => vtableFn(mgrStatics, 7, rt.protoHstrPtrOut)(mgrStatics, h, notifierOut) as number,
      );
      if (hrNotifier < 0) throw new Error(`CreateToastNotifierWithId failed: 0x${(hrNotifier >>> 0).toString(16)}`);
      notifier = toBigInt(notifierOut[0] ?? 0n);

      session = { mgrStatics, mgrStatics2, history, notifFactory, notifier };
      return session;
    } catch (error) {
      releaseCom(notifier);
      releaseCom(notifFactory);
      releaseCom(history);
      releaseCom(mgrStatics2);
      releaseCom(mgrStatics);
      options.logWarn?.("Windows WinRT toast session unavailable; notifications will fall back", { error });
      session = null;
      return null;
    }
  }

  // Probe eagerly at creation so main process can fall back cleanly if WinRT toast APIs are unavailable.
  if (ensureSession() === null) return null;

  return {
    isSupported() {
      return !disposed && ensureSession() !== null;
    },
    create({ tag, title, body, silent }): NotificationLike {
      const toastTag = normalizeToastTag(tag, `t-${++seq}`);
      const listeners: Record<ToastEventName, Set<() => void>> = {
        click: new Set(),
        close: new Set(),
        failed: new Set(),
      };
      let toastPtr = 0n;
      let tokDismissed: bigint | undefined;
      let tokActivated: bigint | undefined;
      let tokFailed: bigint | undefined;
      let closed = false;

      const emit = (event: ToastEventName): void => {
        for (const fn of [...listeners[event]]) {
          try {
            fn();
          } catch {
            // Isolate listener errors.
          }
        }
      };

      const unregisterDismissAndFail = (): void => {
        if (toastPtr === 0n) return;
        if (tokDismissed !== undefined) {
          const tok = tokDismissed;
          tokDismissed = undefined;
          try {
            vtableFn(toastPtr, 10, rt.protoRemoveEvent)(toastPtr, tok);
          } catch {
            // Ignore already-removed token.
          }
        }
        if (tokFailed !== undefined) {
          const tok = tokFailed;
          tokFailed = undefined;
          try {
            vtableFn(toastPtr, 14, rt.protoRemoveEvent)(toastPtr, tok);
          } catch {
            // Ignore already-removed token.
          }
        }
      };

      const releaseToast = (hideAndRemoveHistory: boolean): void => {
        const current = toastPtr;
        if (current === 0n) return;
        toastPtr = 0n;
        const activeSession = session;
        if (hideAndRemoveHistory && activeSession) {
          try {
            vtableFn(activeSession.notifier, 7, rt.protoPtr)(activeSession.notifier, current);
          } catch {
            // Ignore hide errors for already-dismissed toasts.
          }
        }
        if (tokDismissed !== undefined) {
          const tok = tokDismissed;
          tokDismissed = undefined;
          try {
            vtableFn(current, 10, rt.protoRemoveEvent)(current, tok);
          } catch {
            // Ignore.
          }
        }
        if (tokActivated !== undefined) {
          const tok = tokActivated;
          tokActivated = undefined;
          try {
            vtableFn(current, 12, rt.protoRemoveEvent)(current, tok);
          } catch {
            // Ignore.
          }
        }
        if (tokFailed !== undefined) {
          const tok = tokFailed;
          tokFailed = undefined;
          try {
            vtableFn(current, 14, rt.protoRemoveEvent)(current, tok);
          } catch {
            // Ignore.
          }
        }
        releaseCom(current);
        if (hideAndRemoveHistory && activeSession && activeSession.history !== 0n) {
          try {
            withHString(toastTag, (hTag) =>
              withHString(group, (hGroup) =>
                withHString(aumid, (hApp) =>
                  vtableFn(activeSession.history, 8, rt.proto3Hstr)(activeSession.history, hTag, hGroup, hApp),
                ),
              ),
            );
          } catch {
            // Ignore Action Center removal errors.
          }
        }
      };

      return {
        on(event, listener) {
          listeners[event].add(listener);
        },
        removeListener(event, listener) {
          listeners[event].delete(listener);
        },
        show() {
          if (closed) return;
          const activeSession = ensureSession();
          if (activeSession === null) {
            emit("failed");
            return;
          }
          if (toastPtr !== 0n) releaseToast(true);

          let xmlDoc = 0n;
          let xmlIo = 0n;
          let toast2 = 0n;
          let hAct: { readonly addr: bigint; releaseLocal(): void } | undefined;
          let hDis: { readonly addr: bigint; releaseLocal(): void } | undefined;
          let hFail: { readonly addr: bigint; releaseLocal(): void } | undefined;
          try {
            const xmlOut = [0n];
            const hrXml = withHString("Windows.Data.Xml.Dom.XmlDocument", (h) => rt.roActivateInstance(h, xmlOut));
            if (hrXml < 0) throw new Error(`XmlDocument activation failed: 0x${(hrXml >>> 0).toString(16)}`);
            xmlDoc = toBigInt(xmlOut[0] ?? 0n);

            const xmlIoOut = [0n];
            const hrQiXml = vtableFn(xmlDoc, 0, rt.protoQI)(xmlDoc, guidXmlIo, xmlIoOut) as number;
            if (hrQiXml < 0) throw new Error(`QI IXmlDocumentIO failed: 0x${(hrQiXml >>> 0).toString(16)}`);
            xmlIo = toBigInt(xmlIoOut[0] ?? 0n);

            const xmlText = buildToastXml({ title, body, silent });
            const hrLoad = withHString(xmlText, (h) => vtableFn(xmlIo, 6, rt.protoHstr)(xmlIo, h) as number);
            releaseCom(xmlIo);
            xmlIo = 0n;
            if (hrLoad < 0) throw new Error(`LoadXml failed: 0x${(hrLoad >>> 0).toString(16)}`);

            const createdOut = [0n];
            const hrCreate = vtableFn(activeSession.notifFactory, 6, rt.protoPtrPtrOut)(
              activeSession.notifFactory,
              xmlDoc,
              createdOut,
            ) as number;
            releaseCom(xmlDoc);
            xmlDoc = 0n;
            if (hrCreate < 0) throw new Error(`CreateToastNotification failed: 0x${(hrCreate >>> 0).toString(16)}`);
            toastPtr = toBigInt(createdOut[0] ?? 0n);

            const toast2Out = [0n];
            if ((vtableFn(toastPtr, 0, rt.protoQI)(toastPtr, guidNotif2, toast2Out) as number) >= 0) {
              toast2 = toBigInt(toast2Out[0] ?? 0n);
              withHString(toastTag, (h) => vtableFn(toast2, 6, rt.protoHstr)(toast2, h));
              withHString(group, (h) => vtableFn(toast2, 8, rt.protoHstr)(toast2, h));
              releaseCom(toast2);
              toast2 = 0n;
            }

            hDis = createHandler(IID_DISMISSED_HANDLER, (_sender, argsPtr) => {
              let reason = -1;
              const args = toBigInt(argsPtr);
              if (args !== 0n) {
                const reasonOut = [0];
                if ((vtableFn(args, 6, rt.protoInt32Out)(args, reasonOut) as number) >= 0) {
                  reason = reasonOut[0] ?? -1;
                }
              }
              if (reason === DISMISS_REASON_TIMED_OUT) {
                // Banner moved to Action Center: drop Dismissed/Failed handlers while keeping Activated clickable.
                setImmediate(unregisterDismissAndFail);
              } else {
                setImmediate(() => {
                  if (closed) return;
                  closed = true;
                  emit("close");
                  releaseToast(false);
                });
              }
            });
            hAct = createHandler(IID_ACTIVATED_HANDLER, () => {
              setImmediate(() => {
                if (closed) return;
                closed = true;
                emit("click");
                // Windows already removes an activated toast from Action Center; avoid removing a newer same-tag toast.
                releaseToast(false);
              });
            });
            hFail = createHandler(IID_FAILED_HANDLER, () => {
              setImmediate(() => {
                if (closed) return;
                closed = true;
                emit("failed");
                releaseToast(false);
              });
            });

            const outDis = [0n];
            const outAct = [0n];
            const outFail = [0n];
            const hrDis = vtableFn(toastPtr, 9, rt.protoAddEvent)(toastPtr, hDis.addr, outDis) as number;
            if (hrDis >= 0) tokDismissed = toBigInt(outDis[0] ?? 0n);
            const hrAct = vtableFn(toastPtr, 11, rt.protoAddEvent)(toastPtr, hAct.addr, outAct) as number;
            if (hrAct >= 0) tokActivated = toBigInt(outAct[0] ?? 0n);
            const hrFail = vtableFn(toastPtr, 13, rt.protoAddEvent)(toastPtr, hFail.addr, outFail) as number;
            if (hrFail >= 0) tokFailed = toBigInt(outFail[0] ?? 0n);

            hDis.releaseLocal();
            hAct.releaseLocal();
            hFail.releaseLocal();
            hDis = undefined;
            hAct = undefined;
            hFail = undefined;

            if (hrDis < 0 || hrAct < 0 || hrFail < 0) {
              throw new Error(`Registering WinRT toast events failed: ${hrDis}/${hrAct}/${hrFail}`);
            }

            const hrShow = vtableFn(activeSession.notifier, 6, rt.protoPtr)(activeSession.notifier, toastPtr) as number;
            if (hrShow < 0) {
              closed = true;
              releaseToast(false);
              emit("failed");
            }
          } catch (error) {
            hDis?.releaseLocal();
            hAct?.releaseLocal();
            hFail?.releaseLocal();
            releaseCom(toast2);
            releaseCom(xmlIo);
            releaseCom(xmlDoc);
            closed = true;
            releaseToast(false);
            options.logWarn?.("Windows WinRT toast show failed", { error });
            emit("failed");
          }
        },
        close() {
          if (closed && toastPtr === 0n) return;
          closed = true;
          releaseToast(true);
        },
      };
    },
    dispose() {
      if (disposed) return;
      disposed = true;
      const activeSession = session;
      session = null;
      if (activeSession) {
        releaseCom(activeSession.notifier);
        releaseCom(activeSession.history);
        releaseCom(activeSession.notifFactory);
        releaseCom(activeSession.mgrStatics2);
        releaseCom(activeSession.mgrStatics);
      }
    },
  };
}
