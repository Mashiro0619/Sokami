// CDP 1.3 Actionability, Hit-Test Occlusion Check, `WaitForHelper`, Forms, Dialogs, Uploads & Download Ledger.
// Uses `DOM.getContentQuads` (viewport px) + `Page.getLayoutMetrics` -> `DOM.getNodeForLocation` (document int px),
// verifies `loaderId` staleness before acting, and races input actions against `Page.javascriptDialogOpening`.

import { lstatSync, realpathSync, statSync } from "node:fs";
import { basename, isAbsolute, resolve } from "node:path";
import type { WebContents } from "electron";
import { sanitizeDisplayUrl } from "../browser-url.ts";
import { BrowserManagerError, type PendingJsDialog, type TabCdpSession } from "./cdp-session.ts";
import type { DurableRefEntry, TabRefStore } from "./snapshot.ts";

export interface DownloadLedgerEntry {
  readonly id: string;
  readonly url: string;
  readonly filename: string;
  readonly savePath: string;
  state: "inProgress" | "completed" | "canceled" | "interrupted";
  receivedBytes: number;
  totalBytes: number;
  readonly startedAt: number;
  completedAt?: number;
  claimed: boolean;
}

export interface Point2D {
  readonly x: number;
  readonly y: number;
}

/** Pure helper: picks the quad with the largest shoelace area (handles wrapped inline links) and returns its rounded CSS center. */
export function pickLargestQuadCenter(quads: readonly (readonly number[])[]): Point2D | null {
  let bestArea = 0;
  let bestCenter: Point2D | null = null;
  for (const q of quads) {
    if (q.length !== 8) continue;
    const x0 = q[0] as number;
    const y0 = q[1] as number;
    const x1 = q[2] as number;
    const y1 = q[3] as number;
    const x2 = q[4] as number;
    const y2 = q[5] as number;
    const x3 = q[6] as number;
    const y3 = q[7] as number;
    const area = 0.5 * Math.abs(x0 * y1 - x1 * y0 + x1 * y2 - x2 * y1 + x2 * y3 - x3 * y2 + x3 * y0 - x0 * y3);
    if (area > bestArea) {
      bestArea = area;
      bestCenter = {
        x: Math.round((x0 + x1 + x2 + x3) / 4),
        y: Math.round((y0 + y1 + y2 + y3) / 4),
      };
    }
  }
  return bestArea >= 0.5 ? bestCenter : null;
}

/** Pure helper: converts viewport-relative CSS coordinates (`DOM.getContentQuads`) into document-relative integer coords (`DOM.getNodeForLocation`). */
export function toDocumentHitPoint(
  viewportPoint: Point2D,
  visualViewport: { readonly pageX?: number; readonly pageY?: number },
): Point2D {
  return {
    x: Math.round(viewportPoint.x + (visualViewport.pageX ?? 0)),
    y: Math.round(viewportPoint.y + (visualViewport.pageY ?? 0)),
  };
}

function quadTopLeft(quad: readonly number[]): Point2D | null {
  if (quad.length !== 8) return null;
  const xs = [quad[0] as number, quad[2] as number, quad[4] as number, quad[6] as number];
  const ys = [quad[1] as number, quad[3] as number, quad[5] as number, quad[7] as number];
  return { x: Math.min(...xs), y: Math.min(...ys) };
}

/**
 * Computes the cumulative CSS viewport `(x, y)` offset of a nested iframe (same-process or OOPIF) relative to
 * the top-level document viewport by walking `DOM.getFrameOwner` + `DOM.getBoxModel` (`content` quad) up to top frame.
 */
export async function computeFrameViewportOffset(
  cdp: TabCdpSession,
  frameId: string | undefined,
  sessionId: string | undefined,
  signal?: AbortSignal,
  scrollEnclosingFramesIntoView = false,
): Promise<Point2D> {
  if (frameId === undefined || frameId === "") return { x: 0, y: 0 };
  const { topFrameId, frames } = await cdp.collectFrameSessions(signal);
  if (frameId === topFrameId) return { x: 0, y: 0 };

  let cur = frames.get(frameId);
  if (cur === undefined && sessionId !== undefined) {
    // Fallback: locate root frame owned by this OOPIF session if `frameId` wasn't keyed directly.
    for (const entry of frames.values()) {
      if (entry.sessionId === sessionId && entry.isDedicatedOopif) {
        cur = entry;
        break;
      }
    }
  }
  if (cur === undefined || cur.frameId === topFrameId) return { x: 0, y: 0 };

  // Build chain from child up to top frame, then scroll outer frames first if requested.
  const chain: Array<{ readonly childFrameId: string; readonly parentSessionId?: string }> = [];
  const visited = new Set<string>();
  while (cur !== undefined && cur.frameId !== topFrameId && cur.parentId !== undefined && !visited.has(cur.frameId)) {
    visited.add(cur.frameId);
    const parent = frames.get(cur.parentId);
    if (parent === undefined) break;
    chain.push({
      childFrameId: cur.frameId,
      ...(parent.sessionId !== undefined ? { parentSessionId: parent.sessionId } : {}),
    });
    cur = parent;
  }

  let offsetX = 0;
  let offsetY = 0;
  // Walk from outermost enclosing iframe inward so scrolling an outer frame settles before measuring inner frames.
  for (let i = chain.length - 1; i >= 0; i -= 1) {
    const hop = chain[i];
    if (hop === undefined) continue;
    const owner = await cdp
      .send<{ readonly backendNodeId?: number }>(
        "DOM.getFrameOwner",
        { frameId: hop.childFrameId },
        {
          ...(hop.parentSessionId !== undefined ? { sessionId: hop.parentSessionId } : {}),
          ...(signal !== undefined ? { signal } : {}),
          timeoutMs: 2_500,
        },
      )
      .catch(() => null);
    const ownerNodeId = owner?.backendNodeId;
    if (ownerNodeId === undefined) continue;

    if (scrollEnclosingFramesIntoView) {
      await cdp
        .send(
          "DOM.scrollIntoViewIfNeeded",
          { backendNodeId: ownerNodeId },
          {
            ...(hop.parentSessionId !== undefined ? { sessionId: hop.parentSessionId } : {}),
            ...(signal !== undefined ? { signal } : {}),
            timeoutMs: 2_000,
          },
        )
        .catch(() => {});
    }

    const box = await cdp
      .send<{ readonly model?: { readonly content?: readonly number[]; readonly border?: readonly number[] } }>(
        "DOM.getBoxModel",
        { backendNodeId: ownerNodeId },
        {
          ...(hop.parentSessionId !== undefined ? { sessionId: hop.parentSessionId } : {}),
          ...(signal !== undefined ? { signal } : {}),
          timeoutMs: 2_500,
        },
      )
      .catch(() => null);
    const quad = box?.model?.content ?? box?.model?.border;
    const tl = quad !== undefined ? quadTopLeft(quad) : null;
    if (tl !== null) {
      offsetX += tl.x;
      offsetY += tl.y;
    }
  }

  return { x: Math.round(offsetX), y: Math.round(offsetY) };
}

/** Pure helper: verifies a downloaded file path stays strictly inside `downloadRoot` after symlink resolution. */
export function isSafeDownloadPath(downloadRoot: string, candidatePath: string): boolean {
  try {
    const canonRoot = realpathSync.native(downloadRoot);
    const canonFile = realpathSync.native(candidatePath);
    const sep = process.platform === "win32" ? "\\" : "/";
    const normRoot = process.platform === "win32" ? canonRoot.toLowerCase() : canonRoot;
    const normFile = process.platform === "win32" ? canonFile.toLowerCase() : canonFile;
    return normFile.startsWith(normRoot.endsWith(sep) ? normRoot : `${normRoot}${sep}`);
  } catch {
    return false;
  }
}

/** Per-tab FIFO ledger tracking safe downloads inside the isolated browser download directory. */
export class TabDownloadLedger {
  private readonly entries: DownloadLedgerEntry[] = [];
  readonly downloadDir: string;

  constructor(downloadDir: string) {
    this.downloadDir = downloadDir;
  }

  add(entry: DownloadLedgerEntry): void {
    this.entries.push(entry);
    if (this.entries.length > 50) {
      this.entries.splice(0, this.entries.length - 50);
    }
  }

  list(): readonly DownloadLedgerEntry[] {
    return this.entries.map((e) => ({ ...e }));
  }

  claimNext(): DownloadLedgerEntry | null {
    const found = this.entries.find((e) => !e.claimed && e.state === "completed");
    if (found === undefined) return null;
    if (!isSafeDownloadPath(this.downloadDir, found.savePath)) return null;
    found.claimed = true;
    return { ...found };
  }
}

export interface CdpKeyCombo {
  readonly key: string;
  readonly code: string;
  readonly windowsVirtualKeyCode: number;
  readonly nativeVirtualKeyCode: number;
  /** CDP modifier bitmask: Alt=1, Ctrl=2, Meta=4, Shift=8. */
  readonly modifiers: number;
  readonly text?: string;
  readonly unmodifiedText?: string;
}

const CDP_NAMED_KEYS: Readonly<
  Record<string, { readonly key: string; readonly code: string; readonly vk: number; readonly text?: string }>
> = {
  enter: { key: "Enter", code: "Enter", vk: 13, text: "\r" },
  return: { key: "Enter", code: "Enter", vk: 13, text: "\r" },
  tab: { key: "Tab", code: "Tab", vk: 9 },
  escape: { key: "Escape", code: "Escape", vk: 27 },
  esc: { key: "Escape", code: "Escape", vk: 27 },
  backspace: { key: "Backspace", code: "Backspace", vk: 8 },
  delete: { key: "Delete", code: "Delete", vk: 46 },
  del: { key: "Delete", code: "Delete", vk: 46 },
  space: { key: " ", code: "Space", vk: 32, text: " " },
  " ": { key: " ", code: "Space", vk: 32, text: " " },
  arrowup: { key: "ArrowUp", code: "ArrowUp", vk: 38 },
  up: { key: "ArrowUp", code: "ArrowUp", vk: 38 },
  arrowdown: { key: "ArrowDown", code: "ArrowDown", vk: 40 },
  down: { key: "ArrowDown", code: "ArrowDown", vk: 40 },
  arrowleft: { key: "ArrowLeft", code: "ArrowLeft", vk: 37 },
  left: { key: "ArrowLeft", code: "ArrowLeft", vk: 37 },
  arrowright: { key: "ArrowRight", code: "ArrowRight", vk: 39 },
  right: { key: "ArrowRight", code: "ArrowRight", vk: 39 },
  home: { key: "Home", code: "Home", vk: 36 },
  end: { key: "End", code: "End", vk: 35 },
  pageup: { key: "PageUp", code: "PageUp", vk: 33 },
  pagedown: { key: "PageDown", code: "PageDown", vk: 34 },
  insert: { key: "Insert", code: "Insert", vk: 45 },
};

/** Parses a DOM key/chord string (e.g. `"ArrowDown"`, `"Control+a"`, `"Enter"`) into CDP `Input.dispatchKeyEvent` parameters (F-P1-43). */
export function resolveCdpKeyCombo(raw: string): CdpKeyCombo {
  const parts = raw
    .split("+")
    .map((p) => p.trim())
    .filter((p) => p !== "");
  let modifiers = 0;
  const main = parts.pop() ?? "Enter";
  for (const mod of parts) {
    const lower = mod.toLowerCase();
    if (lower === "alt" || lower === "option") modifiers |= 1;
    else if (lower === "ctrl" || lower === "control") modifiers |= 2;
    else if (lower === "meta" || lower === "cmd" || lower === "command") modifiers |= 4;
    else if (lower === "shift") modifiers |= 8;
  }

  const lowerMain = main.toLowerCase();
  const named = CDP_NAMED_KEYS[lowerMain];
  if (named !== undefined) {
    const hasCommandMod = (modifiers & (1 | 2 | 4)) !== 0;
    return {
      key: named.key,
      code: named.code,
      windowsVirtualKeyCode: named.vk,
      nativeVirtualKeyCode: named.vk,
      modifiers,
      ...(!hasCommandMod && named.text !== undefined ? { text: named.text, unmodifiedText: named.text } : {}),
    };
  }

  const fMatch = /^f([1-9]|1[0-2])$/i.exec(main);
  if (fMatch !== null) {
    const num = Number(fMatch[1]);
    const vk = 111 + num;
    const key = `F${num}`;
    return { key, code: key, windowsVirtualKeyCode: vk, nativeVirtualKeyCode: vk, modifiers };
  }

  if (main.length === 1) {
    const upper = main.toUpperCase();
    const charCode = upper.charCodeAt(0);
    const isLetter = charCode >= 65 && charCode <= 90;
    const isDigit = charCode >= 48 && charCode <= 57;
    if (isLetter && main === upper && main !== main.toLowerCase()) {
      modifiers |= 8;
    }
    const code = isLetter ? `Key${upper}` : isDigit ? `Digit${upper}` : "";
    const vk = isLetter || isDigit ? charCode : main.charCodeAt(0);
    const hasCommandMod = (modifiers & (1 | 2 | 4)) !== 0;
    return {
      key: main,
      code,
      windowsVirtualKeyCode: vk,
      nativeVirtualKeyCode: vk,
      modifiers,
      ...(!hasCommandMod ? { text: main, unmodifiedText: main.toLowerCase() } : {}),
    };
  }

  return {
    key: main,
    code: main,
    windowsVirtualKeyCode: 0,
    nativeVirtualKeyCode: 0,
    modifiers,
  };
}

/**
 * Registers pre-action CDP listeners (`Page.javascriptDialogOpening`, `Page.frameStartedNavigating`),
 * executes the mutating action, races for navigation start (100ms), and settles DOM via `MutationObserver` (100ms quiet / 3s cap).
 */
export async function withWaitForHelper<T>(
  cdp: TabCdpSession,
  action: () => Promise<T>,
  options: {
    readonly expectNavigationInMs?: number;
    readonly navigationTimeoutMs?: number;
    readonly stableDomForMs?: number;
    readonly stableDomTimeoutMs?: number;
    readonly signal?: AbortSignal;
  } = {},
): Promise<{ readonly result: T; readonly dialog?: PendingJsDialog; readonly navigated: boolean }> {
  const expectNavMs = options.expectNavigationInMs ?? 100;
  const navTimeoutMs = options.navigationTimeoutMs ?? 3_000;
  const stableDomForMs = options.stableDomForMs ?? 100;
  const stableDomTimeoutMs = options.stableDomTimeoutMs ?? 2_000;

  let dialogOpened: PendingJsDialog | undefined;
  let navStarted = false;
  let resolveNavStart: (() => void) | undefined;
  let resolveNavDone: (() => void) | undefined;
  let navDone = false;

  const navStartPromise = new Promise<void>((r) => {
    resolveNavStart = r;
  });
  const navDonePromise = new Promise<void>((r) => {
    resolveNavDone = r;
  });

  const unsub = cdp.onEvent((method, params, sessionId) => {
    if (sessionId !== undefined) return;
    if (method === "Page.javascriptDialogOpening") {
      dialogOpened = cdp.currentDialog ?? undefined;
      resolveNavDone?.();
    } else if (method === "Page.frameStartedNavigating") {
      const navType = typeof params.navigationType === "string" ? params.navigationType : "";
      if (navType !== "sameDocument" && navType !== "historySameDocument") {
        navStarted = true;
        resolveNavStart?.();
      }
    } else if (method === "Page.loadEventFired" || method === "Page.domContentEventFired") {
      if (navStarted) {
        navDone = true;
        resolveNavDone?.();
      }
    }
  });

  try {
    const raced = await cdp.raceWithDialog(action());
    if (raced.kind === "dialog") {
      return { result: undefined as unknown as T, dialog: raced.dialog, navigated: false };
    }
    const result = raced.value;
    if (dialogOpened !== undefined || cdp.currentDialog !== null) {
      return { result, dialog: dialogOpened ?? (cdp.currentDialog as PendingJsDialog), navigated: false };
    }

    // Race for navigation start within `expectNavMs`.
    await Promise.race([navStartPromise, new Promise<void>((r) => setTimeout(r, expectNavMs))]);
    if (navStarted && !navDone && cdp.currentDialog === null) {
      await Promise.race([navDonePromise, new Promise<void>((r) => setTimeout(r, navTimeoutMs))]);
    }
    if (cdp.currentDialog !== null) {
      return { result, dialog: cdp.currentDialog, navigated: navStarted };
    }

    // Wait for DOM mutations to settle (never run when dialog is open or renderer crashed).
    if (!cdp.isCrashed && cdp.isAttached && !options.signal?.aborted) {
      await Promise.race([
        cdp
          .send(
            "Runtime.evaluate",
            {
              awaitPromise: true,
              returnByValue: true,
              expression: `new Promise((resolve) => {
                if (!document.body) { resolve(); return; }
                let timer = setTimeout(() => { obs.disconnect(); resolve(); }, ${stableDomForMs});
                const obs = new MutationObserver(() => {
                  clearTimeout(timer);
                  timer = setTimeout(() => { obs.disconnect(); resolve(); }, ${stableDomForMs});
                });
                obs.observe(document.body, { childList: true, subtree: true, attributes: true });
                setTimeout(() => { clearTimeout(timer); obs.disconnect(); resolve(); }, ${stableDomTimeoutMs});
              })`,
            },
            {
              timeoutMs: stableDomTimeoutMs + 400,
              ...(options.signal !== undefined ? { signal: options.signal } : {}),
            },
          )
          .catch(() => {}),
        new Promise<void>((r) => setTimeout(r, stableDomTimeoutMs + 100)),
      ]);
    }
    return {
      result,
      ...(cdp.currentDialog !== null ? { dialog: cdp.currentDialog } : {}),
      navigated: navStarted,
    };
  } finally {
    unsub();
  }
}

/** Waits for network quiescence (500ms with zero in-flight CDP requests). */
export async function waitForNetworkIdle(
  cdp: TabCdpSession,
  timeoutMs: number,
  quietMs = 500,
  signal?: AbortSignal,
): Promise<void> {
  await cdp.ensureAttached();
  const inflight = new Set<string>();
  return await new Promise<void>((resolveIdle, rejectIdle) => {
    let settled = false;
    let quietTimer: ReturnType<typeof setTimeout> | undefined;
    let maxTimer: ReturnType<typeof setTimeout> | undefined;

    const cleanup = (): void => {
      if (quietTimer !== undefined) clearTimeout(quietTimer);
      if (maxTimer !== undefined) clearTimeout(maxTimer);
      signal?.removeEventListener("abort", onAbort);
      unsub();
    };
    const finish = (): void => {
      if (settled) return;
      settled = true;
      cleanup();
      resolveIdle();
    };
    const onAbort = (): void => {
      if (settled) return;
      settled = true;
      cleanup();
      rejectIdle(new BrowserManagerError("platform.browser_timeout", "Browser wait was cancelled"));
    };
    const armQuiet = (): void => {
      if (quietTimer !== undefined) clearTimeout(quietTimer);
      if (inflight.size === 0) {
        quietTimer = setTimeout(finish, quietMs);
      }
    };

    const unsub = cdp.onEvent((method, params, sessionId) => {
      const rid = typeof params.requestId === "string" ? `${sessionId ?? "top"}:${params.requestId}` : "";
      if (method === "Network.requestWillBeSent" && rid !== "") {
        inflight.add(rid);
        if (quietTimer !== undefined) {
          clearTimeout(quietTimer);
          quietTimer = undefined;
        }
      } else if ((method === "Network.loadingFinished" || method === "Network.loadingFailed") && rid !== "") {
        inflight.delete(rid);
        armQuiet();
      } else if (method === "Page.loadEventFired") {
        armQuiet();
      }
    });

    maxTimer = setTimeout(() => {
      if (settled) return;
      settled = true;
      cleanup();
      rejectIdle(
        new BrowserManagerError("platform.browser_timeout", `Network did not become idle within ${timeoutMs}ms`),
      );
    }, timeoutMs);
    signal?.addEventListener("abort", onAbort, { once: true });
    armQuiet();
  });
}

interface ResolvedTarget {
  readonly backendDOMNodeId: number;
  readonly sessionId?: string;
  readonly frameId?: string;
  readonly tag?: string;
  readonly name?: string;
}

/** Verifies ref document `loaderId` currency & live `isConnected` status, or resolves a CSS selector to `backendDOMNodeId`. */
async function resolveActionTarget(
  cdp: TabCdpSession,
  refStore: TabRefStore,
  target: { readonly ref?: string; readonly selector?: string },
  signal?: AbortSignal,
): Promise<ResolvedTarget> {
  if (target.ref !== undefined && target.ref.trim() !== "") {
    const entry: DurableRefEntry | undefined = refStore.lookup(target.ref);
    if (entry === undefined) {
      throw new BrowserManagerError(
        "platform.browser_failed",
        `Unknown element ref "${target.ref}"; call browser_snapshot first.`,
      );
    }
    if (entry.loaderId !== "") {
      const liveLoader = await cdp.getFrameLoaderId(entry.frameId, entry.sessionId, signal).catch(() => null);
      if (liveLoader !== null && liveLoader !== "" && liveLoader !== entry.loaderId) {
        throw new BrowserManagerError(
          "platform.browser_failed",
          `Element ref "${target.ref}" belongs to a previous document; call browser_snapshot again.`,
        );
      }
    }
    const resolved = await cdp
      .send<{ readonly object?: { readonly objectId?: string } }>(
        "DOM.resolveNode",
        { backendNodeId: entry.backendDOMNodeId },
        {
          ...(entry.sessionId !== undefined ? { sessionId: entry.sessionId } : {}),
          ...(signal !== undefined ? { signal } : {}),
          timeoutMs: 3_000,
        },
      )
      .catch(() => null);
    const objId = resolved?.object?.objectId;
    if (objId !== undefined) {
      try {
        const connected = await cdp
          .send<{ readonly result?: { readonly value?: { readonly ok: boolean; readonly tag?: string } } }>(
            "Runtime.callFunctionOn",
            {
              objectId: objId,
              returnByValue: true,
              functionDeclaration:
                "function() { return { ok: Boolean(this && this.isConnected), tag: this && this.tagName ? this.tagName.toLowerCase() : '' }; }",
            },
            {
              ...(entry.sessionId !== undefined ? { sessionId: entry.sessionId } : {}),
              ...(signal !== undefined ? { signal } : {}),
              timeoutMs: 2_500,
            },
          )
          .catch(() => null);
        if (connected?.result?.value?.ok === true) {
          return {
            backendDOMNodeId: entry.backendDOMNodeId,
            ...(entry.sessionId !== undefined ? { sessionId: entry.sessionId } : {}),
            frameId: entry.frameId,
            tag: connected.result.value.tag || entry.tag || entry.role,
            name: entry.name,
          };
        }
      } finally {
        void cdp
          .send(
            "Runtime.releaseObject",
            { objectId: objId },
            {
              ...(entry.sessionId !== undefined ? { sessionId: entry.sessionId } : {}),
              timeoutMs: 1_500,
            },
          )
          .catch(() => {});
      }
    }
    throw new BrowserManagerError(
      "platform.browser_failed",
      `Element ref "${target.ref}" is detached or stale; call browser_snapshot again.`,
    );
  }

  if (target.selector !== undefined && target.selector.trim() !== "") {
    const selJson = JSON.stringify(target.selector);
    const evalRes = await cdp.send<{
      readonly result?: { readonly objectId?: string; readonly subtype?: string };
      readonly exceptionDetails?: { readonly text?: string };
    }>(
      "Runtime.evaluate",
      { expression: `document.querySelector(${selJson})`, returnByValue: false },
      { ...(signal !== undefined ? { signal } : {}), timeoutMs: 4_000 },
    );
    if (evalRes.exceptionDetails !== undefined) {
      throw new BrowserManagerError("platform.browser_failed", `Invalid CSS selector: ${target.selector}`);
    }
    const objId = evalRes.result?.objectId;
    if (objId === undefined || evalRes.result?.subtype === "null") {
      throw new BrowserManagerError("platform.browser_failed", `No element matched selector: ${target.selector}`);
    }
    try {
      const desc = await cdp.send<{ readonly node?: { readonly backendNodeId?: number; readonly localName?: string } }>(
        "DOM.describeNode",
        { objectId: objId, depth: 0 },
        { ...(signal !== undefined ? { signal } : {}), timeoutMs: 3_000 },
      );
      if (desc.node?.backendNodeId === undefined) {
        throw new BrowserManagerError("platform.browser_failed", `Unable to inspect selector: ${target.selector}`);
      }
      return {
        backendDOMNodeId: desc.node.backendNodeId,
        ...(desc.node.localName !== undefined ? { tag: desc.node.localName } : {}),
      };
    } finally {
      void cdp.send("Runtime.releaseObject", { objectId: objId }, { timeoutMs: 1_500 }).catch(() => {});
    }
  }

  throw new BrowserManagerError("platform.browser_failed", "Must provide ref, selector, or x/y coordinates.");
}

/** Scrolls into view via CDP, computes largest-area `DOM.getContentQuads` center, and verifies occlusion via `DOM.getNodeForLocation`. */
async function resolveActionablePoint(
  cdp: TabCdpSession,
  target: ResolvedTarget,
  force: boolean,
  signal?: AbortSignal,
): Promise<Point2D> {
  await cdp
    .send(
      "DOM.scrollIntoViewIfNeeded",
      { backendNodeId: target.backendDOMNodeId },
      {
        ...(target.sessionId !== undefined ? { sessionId: target.sessionId } : {}),
        ...(signal !== undefined ? { signal } : {}),
        timeoutMs: 3_000,
      },
    )
    .catch(() => {});

  // Let layout settle across 2 animation frames.
  await cdp
    .send(
      "Runtime.evaluate",
      {
        awaitPromise: true,
        returnByValue: true,
        expression: "new Promise((r) => requestAnimationFrame(() => requestAnimationFrame(() => r())))",
      },
      {
        ...(target.sessionId !== undefined ? { sessionId: target.sessionId } : {}),
        ...(signal !== undefined ? { signal } : {}),
        timeoutMs: 1_500,
      },
    )
    .catch(() => {});

  const quadsRes = await cdp.send<{ readonly quads?: readonly (readonly number[])[] }>(
    "DOM.getContentQuads",
    { backendNodeId: target.backendDOMNodeId },
    {
      ...(target.sessionId !== undefined ? { sessionId: target.sessionId } : {}),
      ...(signal !== undefined ? { signal } : {}),
      timeoutMs: 3_000,
    },
  );
  const localPoint = pickLargestQuadCenter(quadsRes.quads ?? []);
  if (localPoint === null) {
    throw new BrowserManagerError("platform.browser_failed", "Target element is not visible (zero area quads).");
  }

  // Translate OOPIF / nested subframe viewport coordinates into top-level viewport coordinates.
  const frameOffset =
    target.sessionId !== undefined || (target.frameId !== undefined && target.frameId !== "")
      ? await computeFrameViewportOffset(cdp, target.frameId, target.sessionId, signal, true)
      : { x: 0, y: 0 };
  const point: Point2D = {
    x: Math.round(localPoint.x + frameOffset.x),
    y: Math.round(localPoint.y + frameOffset.y),
  };

  // Hit-test occlusion check on main session unless `force: true` was explicitly passed.
  if (!force && target.sessionId === undefined) {
    const metrics = await cdp
      .send<{
        readonly cssVisualViewport?: { readonly pageX?: number; readonly pageY?: number };
        readonly visualViewport?: { readonly pageX?: number; readonly pageY?: number };
      }>("Page.getLayoutMetrics", {}, { ...(signal !== undefined ? { signal } : {}), timeoutMs: 2_000 })
      .catch(() => null);
    const vp = metrics?.cssVisualViewport ?? metrics?.visualViewport ?? { pageX: 0, pageY: 0 };
    const docPoint = toDocumentHitPoint(point, vp);
    const hit = await cdp
      .send<{ readonly backendNodeId?: number; readonly frameId?: string }>(
        "DOM.getNodeForLocation",
        { x: docPoint.x, y: docPoint.y, includeUserAgentShadowDOM: false, ignorePointerEventsNone: false },
        { ...(signal !== undefined ? { signal } : {}), timeoutMs: 2_500 },
      )
      .catch(() => null);

    if (hit?.backendNodeId !== undefined && hit.backendNodeId !== target.backendDOMNodeId) {
      // Check shadow-piercing containment or associated <label> relationship before reporting occlusion.
      const targetObj = await cdp
        .send<{ readonly object?: { readonly objectId?: string } }>(
          "DOM.resolveNode",
          { backendNodeId: target.backendDOMNodeId },
          { ...(signal !== undefined ? { signal } : {}), timeoutMs: 2_000 },
        )
        .catch(() => null);
      const hitObj = await cdp
        .send<{ readonly object?: { readonly objectId?: string } }>(
          "DOM.resolveNode",
          { backendNodeId: hit.backendNodeId },
          { ...(signal !== undefined ? { signal } : {}), timeoutMs: 2_000 },
        )
        .catch(() => null);
      const tId = targetObj?.object?.objectId;
      const hId = hitObj?.object?.objectId;
      let related = false;
      try {
        if (tId !== undefined && hId !== undefined) {
          const relRes = await cdp
            .send<{ readonly result?: { readonly value?: boolean } }>(
              "Runtime.callFunctionOn",
              {
                objectId: tId,
                arguments: [{ objectId: hId }],
                returnByValue: true,
                functionDeclaration: `function(hitNode) {
                  function isAncestor(anc, node) {
                    let cur = node;
                    while (cur) {
                      if (cur === anc) return true;
                      cur = cur.parentNode || cur.host || (cur.getRootNode && cur.getRootNode() !== cur ? cur.getRootNode().host : null);
                    }
                    return false;
                  }
                  if (isAncestor(this, hitNode) || isAncestor(hitNode, this)) return true;
                  if (hitNode && hitNode.closest) {
                    const lbl = hitNode.closest('label');
                    if (lbl && lbl.control === this) return true;
                  }
                  return false;
                }`,
              },
              { ...(signal !== undefined ? { signal } : {}), timeoutMs: 2_000 },
            )
            .catch(() => null);
          related = relRes?.result?.value === true;
        }
      } finally {
        if (tId !== undefined)
          void cdp.send("Runtime.releaseObject", { objectId: tId }, { timeoutMs: 1_000 }).catch(() => {});
        if (hId !== undefined)
          void cdp.send("Runtime.releaseObject", { objectId: hId }, { timeoutMs: 1_000 }).catch(() => {});
      }

      if (!related) {
        const desc = await cdp
          .send<{ readonly node?: { readonly localName?: string; readonly attributes?: readonly string[] } }>(
            "DOM.describeNode",
            { backendNodeId: hit.backendNodeId, depth: 0 },
            { ...(signal !== undefined ? { signal } : {}), timeoutMs: 2_000 },
          )
          .catch(() => null);
        const tag = desc?.node?.localName ?? "element";
        const attrs = desc?.node?.attributes ?? [];
        const idIdx = attrs.indexOf("id");
        const clsIdx = attrs.indexOf("class");
        const idPart = idIdx >= 0 && attrs[idIdx + 1] ? `#${attrs[idIdx + 1]}` : "";
        const clsPart =
          clsIdx >= 0 && attrs[clsIdx + 1]
            ? `.${String(attrs[clsIdx + 1])
                .trim()
                .split(/\s+/u)
                .slice(0, 2)
                .join(".")}`
            : "";
        throw new BrowserManagerError(
          "platform.browser_failed",
          `Target element is occluded at (${point.x}, ${point.y}) by <${tag}${idPart}${clsPart}>. Dismiss the overlay or pass force: true.`,
        );
      }
    }
  }

  return point;
}

/** Fills a single resolved target cleanly (supports `<select>`, checkbox/radio, date/color/range value inputs, and text/contentEditable). */
async function fillSingleTarget(
  cdp: TabCdpSession,
  target: ResolvedTarget,
  value: string,
  signal?: AbortSignal,
): Promise<{ readonly tag: string; readonly redacted: boolean }> {
  const resolved = await cdp.send<{ readonly object?: { readonly objectId?: string } }>(
    "DOM.resolveNode",
    { backendNodeId: target.backendDOMNodeId },
    {
      ...(target.sessionId !== undefined ? { sessionId: target.sessionId } : {}),
      ...(signal !== undefined ? { signal } : {}),
      timeoutMs: 3_000,
    },
  );
  const objectId = resolved.object?.objectId;
  if (objectId === undefined) {
    throw new BrowserManagerError("platform.browser_failed", "Could not resolve element for fill.");
  }
  try {
    const res = await cdp.send<{
      readonly result?: {
        readonly value?:
          | { readonly ok: true; readonly tag: string; readonly redacted: boolean; readonly useInsertText?: boolean }
          | { readonly ok: false; readonly reason: string };
      };
    }>(
      "Runtime.callFunctionOn",
      {
        objectId,
        arguments: [{ value }],
        returnByValue: true,
        functionDeclaration: `function(val) {
          let el = this;
          if (!el || !el.isConnected) return { ok: false, reason: 'Element is disconnected.' };
          if (el.tagName === 'LABEL' && el.control) el = el.control;
          if (el.disabled || el.getAttribute('aria-disabled') === 'true') return { ok: false, reason: 'Target element is disabled.' };
          if (el.readOnly) return { ok: false, reason: 'Target element is read-only.' };
          el.scrollIntoView({ block: 'center', inline: 'center', behavior: 'instant' });
          el.focus();
          const tag = el.tagName.toLowerCase();
          const inputType = tag === 'input' ? (el.type || 'text').toLowerCase() : '';
          const sensitive = inputType === 'password' || /password|one-time-code|cc-/i.test(el.getAttribute('autocomplete') || '');
          if (tag === 'select') {
            const opts = Array.from(el.options);
            const match = opts.find((o) => o.value === val) || opts.find((o) => o.text.trim() === val);
            if (!match) return { ok: false, reason: 'Option not found: ' + val };
            el.value = match.value;
            el.dispatchEvent(new Event('input', { bubbles: true, composed: true }));
            el.dispatchEvent(new Event('change', { bubbles: true }));
            return { ok: true, tag, redacted: false };
          }
          if (tag === 'input' && (inputType === 'checkbox' || inputType === 'radio')) {
            const want = val === 'true' || val === '1' || val === 'on';
            if (Boolean(el.checked) !== want) el.click();
            return { ok: true, tag, redacted: false };
          }
          const VALUE_INPUTS = new Set(['color','date','time','datetime-local','month','week','range']);
          if (tag === 'input' && VALUE_INPUTS.has(inputType)) {
            const desc = Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value');
            if (desc && desc.set) desc.set.call(el, val); else el.value = val;
            el.dispatchEvent(new Event('input', { bubbles: true, composed: true }));
            el.dispatchEvent(new Event('change', { bubbles: true }));
            return { ok: true, tag, redacted: false };
          }
          if (tag === 'input' || tag === 'textarea') {
            const proto = tag === 'textarea' ? HTMLTextAreaElement.prototype : HTMLInputElement.prototype;
            const desc = Object.getOwnPropertyDescriptor(proto, 'value');
            if (desc && desc.set) desc.set.call(el, ''); else el.value = '';
            el.dispatchEvent(new Event('input', { bubbles: true, composed: true }));
            return { ok: true, tag, redacted: sensitive, useInsertText: true };
          }
          if (el.isContentEditable) {
            try { document.execCommand('selectAll', false); document.execCommand('delete', false); } catch { el.textContent = ''; }
            return { ok: true, tag, redacted: sensitive, useInsertText: true };
          }
          return { ok: false, reason: 'Target <' + tag + '> is not editable.' };
        }`,
      },
      {
        ...(target.sessionId !== undefined ? { sessionId: target.sessionId } : {}),
        ...(signal !== undefined ? { signal } : {}),
        timeoutMs: 4_000,
      },
    );
    const out = res.result?.value;
    if (out === undefined || !out.ok) {
      throw new BrowserManagerError("platform.browser_failed", out?.reason ?? "Fill failed.");
    }
    if (out.useInsertText === true && value !== "") {
      await cdp.send(
        "Input.insertText",
        { text: value },
        {
          ...(target.sessionId !== undefined ? { sessionId: target.sessionId } : {}),
          ...(signal !== undefined ? { signal } : {}),
          timeoutMs: 4_000,
        },
      );
      await cdp
        .send(
          "Runtime.callFunctionOn",
          {
            objectId,
            returnByValue: true,
            functionDeclaration: "function() { this.dispatchEvent(new Event('change', { bubbles: true })); }",
          },
          {
            ...(target.sessionId !== undefined ? { sessionId: target.sessionId } : {}),
            ...(signal !== undefined ? { signal } : {}),
            timeoutMs: 2_000,
          },
        )
        .catch(() => {});
    }
    return { tag: out.tag, redacted: out.redacted };
  } finally {
    void cdp
      .send(
        "Runtime.releaseObject",
        { objectId },
        {
          ...(target.sessionId !== undefined ? { sessionId: target.sessionId } : {}),
          timeoutMs: 1_500,
        },
      )
      .catch(() => {});
  }
}

/** Dispatches all `browser_act` actions using persistent CDP 1.3 actionability & `WaitForHelper`. */
export async function executeBrowserAction(ctx: {
  readonly wc: WebContents;
  readonly cdp: TabCdpSession;
  readonly refStore: TabRefStore;
  readonly downloadLedger: TabDownloadLedger;
  readonly params: Record<string, unknown>;
  readonly invalidateSnapshot: () => void;
  readonly signal?: AbortSignal;
}): Promise<Record<string, unknown>> {
  const { wc, cdp, refStore, downloadLedger, params, invalidateSnapshot, signal } = ctx;
  const kind = typeof params.kind === "string" ? params.kind : "";
  const ref = typeof params.ref === "string" ? params.ref : undefined;
  const selector = typeof params.selector === "string" ? params.selector : undefined;
  const x = typeof params.x === "number" && Number.isFinite(params.x) ? params.x : undefined;
  const y = typeof params.y === "number" && Number.isFinite(params.y) ? params.y : undefined;
  const value = typeof params.value === "string" ? params.value : undefined;
  const key = typeof params.key === "string" ? params.key : undefined;
  const deltaX = typeof params.deltaX === "number" && Number.isFinite(params.deltaX) ? params.deltaX : 0;
  const deltaY = typeof params.deltaY === "number" && Number.isFinite(params.deltaY) ? params.deltaY : 480;
  const waitMs = typeof params.waitMs === "number" && Number.isFinite(params.waitMs) ? params.waitMs : undefined;
  const waitForSelector = typeof params.waitForSelector === "string" ? params.waitForSelector : undefined;
  const waitForNetworkIdleFlag = params.waitForNetworkIdle === true;
  const force = params.force === true;
  const timeoutMs = Math.max(
    500,
    Math.min(20_000, Math.round(typeof params.timeoutMs === "number" ? params.timeoutMs : 10_000)),
  );

  // Dialog handling & downloads inspection work even while a JS dialog is pausing the renderer!
  if (kind === "dialog") {
    const dialogAction = typeof params.dialogAction === "string" ? params.dialogAction : "accept";
    const accept = dialogAction !== "dismiss";
    const promptText = typeof params.promptText === "string" ? params.promptText : value;
    const res = await cdp.handleDialog({
      accept,
      ...(promptText !== undefined ? { promptText } : {}),
      ...(signal !== undefined ? { signal } : {}),
    });
    return {
      ok: true,
      kind,
      handled: res.handled,
      ...(res.dialog !== null ? { dialogType: res.dialog.type, message: res.dialog.message } : {}),
    };
  }

  if (kind === "downloads") {
    const claim = params.claim === true;
    const claimed = claim ? downloadLedger.claimNext() : null;
    return {
      ok: true,
      kind,
      downloadDir: downloadLedger.downloadDir,
      ...(claimed !== null ? { claimed } : {}),
      downloads: downloadLedger.list(),
    };
  }

  await cdp.ensureAttached();
  if (cdp.currentDialog !== null) {
    throw new BrowserManagerError(
      "platform.browser_failed",
      `Page has an open JavaScript ${cdp.currentDialog.type} dialog ("${cdp.currentDialog.message}"). Handle it with browser_act(kind: "dialog") first.`,
    );
  }

  switch (kind) {
    case "click":
    case "dblclick":
    case "hover": {
      let point: Point2D;
      let targetMeta: { readonly tag?: string; readonly name?: string } = {};
      if (x !== undefined && y !== undefined && ref === undefined && selector === undefined) {
        point = { x: Math.round(x), y: Math.round(y) };
      } else {
        const resolved = await resolveActionTarget(
          cdp,
          refStore,
          { ...(ref !== undefined ? { ref } : {}), ...(selector !== undefined ? { selector } : {}) },
          signal,
        );
        point = await resolveActionablePoint(cdp, resolved, force, signal);
        targetMeta = {
          ...(resolved.tag !== undefined ? { tag: resolved.tag } : {}),
          ...(resolved.name !== undefined ? { name: resolved.name } : {}),
        };
      }

      const settled = await withWaitForHelper(
        cdp,
        async () => {
          await cdp.send(
            "Input.dispatchMouseEvent",
            { type: "mouseMoved", x: point.x, y: point.y },
            { ...(signal !== undefined ? { signal } : {}), timeoutMs: 4_000 },
          );
          if (kind === "click" || kind === "dblclick") {
            const clickCount = kind === "dblclick" ? 2 : 1;
            await cdp.send(
              "Input.dispatchMouseEvent",
              { type: "mousePressed", x: point.x, y: point.y, button: "left", clickCount },
              { ...(signal !== undefined ? { signal } : {}), timeoutMs: 4_000 },
            );
            await cdp.send(
              "Input.dispatchMouseEvent",
              { type: "mouseReleased", x: point.x, y: point.y, button: "left", clickCount },
              { ...(signal !== undefined ? { signal } : {}), timeoutMs: 4_000 },
            );
            invalidateSnapshot();
          }
        },
        { ...(signal !== undefined ? { signal } : {}), stableDomTimeoutMs: kind === "hover" ? 300 : 2_000 },
      );

      return {
        ok: true,
        kind,
        x: point.x,
        y: point.y,
        ...targetMeta,
        navigated: settled.navigated,
        ...(settled.dialog !== undefined
          ? { dialogOpened: { type: settled.dialog.type, message: settled.dialog.message } }
          : {}),
        url: sanitizeDisplayUrl(wc.getURL(), 2048),
        title: wc.getTitle(),
      };
    }

    case "fill": {
      if (value === undefined) {
        throw new BrowserManagerError("platform.browser_failed", "fill requires a string value");
      }
      const resolved = await resolveActionTarget(
        cdp,
        refStore,
        { ...(ref !== undefined ? { ref } : {}), ...(selector !== undefined ? { selector } : {}) },
        signal,
      );
      const settled = await withWaitForHelper(cdp, () => fillSingleTarget(cdp, resolved, value, signal), {
        ...(signal !== undefined ? { signal } : {}),
        expectNavigationInMs: 60,
        stableDomTimeoutMs: 1_200,
      });
      invalidateSnapshot();
      return {
        ok: true,
        kind,
        ...(settled.result !== undefined ? { tag: settled.result.tag, redacted: settled.result.redacted } : {}),
        ...(settled.dialog !== undefined
          ? { dialogOpened: { type: settled.dialog.type, message: settled.dialog.message } }
          : {}),
      };
    }

    case "fill_form": {
      const rawFields = Array.isArray(params.fields) ? params.fields : [];
      if (rawFields.length === 0) {
        throw new BrowserManagerError("platform.browser_failed", "fill_form requires a non-empty fields array");
      }
      const filled: Array<{ readonly target: string; readonly tag: string; readonly redacted: boolean }> = [];
      let interruptedAt: string | undefined;
      let dialogOpened: PendingJsDialog | undefined;

      for (const raw of rawFields) {
        if (typeof raw !== "object" || raw === null) continue;
        const f = raw as Record<string, unknown>;
        const fRef = typeof f.ref === "string" ? f.ref : undefined;
        const fSel = typeof f.selector === "string" ? f.selector : undefined;
        const fVal = typeof f.value === "string" ? f.value : "";
        const label = fRef ?? fSel ?? "(unknown)";
        if (cdp.currentDialog !== null) {
          interruptedAt = label;
          dialogOpened = cdp.currentDialog;
          break;
        }
        const resolved = await resolveActionTarget(
          cdp,
          refStore,
          { ...(fRef !== undefined ? { ref: fRef } : {}), ...(fSel !== undefined ? { selector: fSel } : {}) },
          signal,
        );
        const raced = await cdp.raceWithDialog(fillSingleTarget(cdp, resolved, fVal, signal));
        if (raced.kind === "dialog") {
          interruptedAt = label;
          dialogOpened = raced.dialog;
          break;
        }
        filled.push({ target: label, tag: raced.value.tag, redacted: raced.value.redacted });
      }
      invalidateSnapshot();
      return {
        ok: true,
        kind,
        filled,
        ...(interruptedAt !== undefined ? { interruptedAt } : {}),
        ...(dialogOpened !== undefined
          ? { dialogOpened: { type: dialogOpened.type, message: dialogOpened.message } }
          : {}),
      };
    }

    case "type": {
      if (value === undefined) {
        throw new BrowserManagerError("platform.browser_failed", "type requires a string value");
      }
      if (ref !== undefined || selector !== undefined || (x !== undefined && y !== undefined)) {
        const point =
          x !== undefined && y !== undefined && ref === undefined && selector === undefined
            ? { x: Math.round(x), y: Math.round(y) }
            : await resolveActionablePoint(
                cdp,
                await resolveActionTarget(
                  cdp,
                  refStore,
                  { ...(ref !== undefined ? { ref } : {}), ...(selector !== undefined ? { selector } : {}) },
                  signal,
                ),
                force,
                signal,
              );
        await cdp.send(
          "Input.dispatchMouseEvent",
          { type: "mousePressed", x: point.x, y: point.y, button: "left", clickCount: 1 },
          { ...(signal !== undefined ? { signal } : {}), timeoutMs: 3_000 },
        );
        await cdp.send(
          "Input.dispatchMouseEvent",
          { type: "mouseReleased", x: point.x, y: point.y, button: "left", clickCount: 1 },
          { ...(signal !== undefined ? { signal } : {}), timeoutMs: 3_000 },
        );
      }
      await cdp.send("Input.insertText", { text: value }, { ...(signal !== undefined ? { signal } : {}), timeoutMs });
      invalidateSnapshot();
      return { ok: true, kind, length: value.length };
    }

    case "press": {
      const combo = resolveCdpKeyCombo(key ?? value ?? "Enter");
      const settled = await withWaitForHelper(
        cdp,
        async () => {
          const basePayload: Record<string, unknown> = {
            key: combo.key,
            code: combo.code,
            windowsVirtualKeyCode: combo.windowsVirtualKeyCode,
            nativeVirtualKeyCode: combo.nativeVirtualKeyCode,
            modifiers: combo.modifiers,
          };
          await cdp.send(
            "Input.dispatchKeyEvent",
            {
              ...basePayload,
              type: combo.text !== undefined ? "keyDown" : "rawKeyDown",
              ...(combo.text !== undefined ? { text: combo.text } : {}),
              ...(combo.unmodifiedText !== undefined ? { unmodifiedText: combo.unmodifiedText } : {}),
            },
            { ...(signal !== undefined ? { signal } : {}), timeoutMs: 3_000 },
          );
          await cdp.send(
            "Input.dispatchKeyEvent",
            { ...basePayload, type: "keyUp" },
            { ...(signal !== undefined ? { signal } : {}), timeoutMs: 3_000 },
          );
        },
        { ...(signal !== undefined ? { signal } : {}), stableDomTimeoutMs: 1_200 },
      );
      invalidateSnapshot();
      return {
        ok: true,
        kind,
        key: key ?? value ?? "Enter",
        navigated: settled.navigated,
        ...(settled.dialog !== undefined
          ? { dialogOpened: { type: settled.dialog.type, message: settled.dialog.message } }
          : {}),
        url: sanitizeDisplayUrl(wc.getURL(), 2048),
      };
    }

    case "select": {
      if (value === undefined) {
        throw new BrowserManagerError("platform.browser_failed", "select requires a string value");
      }
      const resolved = await resolveActionTarget(
        cdp,
        refStore,
        { ...(ref !== undefined ? { ref } : {}), ...(selector !== undefined ? { selector } : {}) },
        signal,
      );
      const out = await fillSingleTarget(cdp, resolved, value, signal);
      invalidateSnapshot();
      return { ok: true, kind, tag: out.tag, selected: value };
    }

    case "upload": {
      const rawFiles = Array.isArray(params.files)
        ? params.files.filter((f): f is string => typeof f === "string" && f.trim() !== "")
        : [];
      if (rawFiles.length === 0) {
        throw new BrowserManagerError("platform.browser_failed", "upload requires a non-empty files array");
      }
      const resolvedFiles: string[] = [];
      for (const f of rawFiles) {
        if (!isAbsolute(f)) {
          throw new BrowserManagerError("platform.browser_blocked", `Upload path must be absolute: ${f}`);
        }
        const abs = resolve(f);
        let realPath: string;
        try {
          const lstat = lstatSync(abs);
          if (!lstat.isFile() && !lstat.isSymbolicLink()) {
            throw new BrowserManagerError("platform.browser_blocked", `Upload target must be a regular file: ${abs}`);
          }
          realPath = realpathSync(abs);
          const rstat = statSync(realPath);
          if (!rstat.isFile()) {
            throw new BrowserManagerError("platform.browser_blocked", `Upload target must be a regular file: ${abs}`);
          }
        } catch (err) {
          if (err instanceof BrowserManagerError) throw err;
          throw new BrowserManagerError(
            "platform.browser_blocked",
            `Upload path is unreadable or does not exist: ${abs}`,
          );
        }
        resolvedFiles.push(realPath);
      }
      const target = await resolveActionTarget(
        cdp,
        refStore,
        { ...(ref !== undefined ? { ref } : {}), ...(selector !== undefined ? { selector } : {}) },
        signal,
      );
      const desc = await cdp.send<{
        readonly node?: { readonly nodeName?: string; readonly attributes?: readonly string[] };
      }>(
        "DOM.describeNode",
        { backendNodeId: target.backendDOMNodeId, depth: 0 },
        {
          ...(target.sessionId !== undefined ? { sessionId: target.sessionId } : {}),
          ...(signal !== undefined ? { signal } : {}),
          timeoutMs: 3_000,
        },
      );
      const attrs = desc.node?.attributes ?? [];
      const typeIdx = attrs.indexOf("type");
      const isFileInput =
        desc.node?.nodeName?.toUpperCase() === "INPUT" &&
        typeIdx >= 0 &&
        String(attrs[typeIdx + 1] ?? "").toLowerCase() === "file";

      if (isFileInput) {
        if (resolvedFiles.length > 1 && !attrs.includes("multiple")) {
          throw new BrowserManagerError(
            "platform.browser_failed",
            'Target <input type="file"> does not accept multiple files.',
          );
        }
        await cdp.send(
          "DOM.setFileInputFiles",
          { files: resolvedFiles, backendNodeId: target.backendDOMNodeId },
          {
            ...(target.sessionId !== undefined ? { sessionId: target.sessionId } : {}),
            ...(signal !== undefined ? { signal } : {}),
            timeoutMs: 5_000,
          },
        );
      } else {
        // Proxy button fallback: intercept the native file chooser dialog triggered by clicking the custom button.
        await cdp.send(
          "Page.setInterceptFileChooserDialog",
          { enabled: true },
          { ...(target.sessionId !== undefined ? { sessionId: target.sessionId } : {}), timeoutMs: 3_000 },
        );
        try {
          let chooserResolve: ((backendNodeId: number) => void) | undefined;
          const chooserPromise = new Promise<number>((r) => {
            chooserResolve = r;
          });
          const unsub = cdp.onEvent((method, evParams) => {
            if (method === "Page.fileChooserOpened" && typeof evParams.backendNodeId === "number") {
              chooserResolve?.(evParams.backendNodeId);
            }
          });
          try {
            const point = await resolveActionablePoint(cdp, target, force, signal);
            await cdp.send(
              "Input.dispatchMouseEvent",
              { type: "mousePressed", x: point.x, y: point.y, button: "left", clickCount: 1 },
              { timeoutMs: 3_000 },
            );
            await cdp.send(
              "Input.dispatchMouseEvent",
              { type: "mouseReleased", x: point.x, y: point.y, button: "left", clickCount: 1 },
              { timeoutMs: 3_000 },
            );
            const chooserNodeId = await Promise.race([
              chooserPromise,
              new Promise<never>((_r, rej) =>
                setTimeout(
                  () =>
                    rej(
                      new BrowserManagerError("platform.browser_timeout", "Timed out waiting for file chooser dialog"),
                    ),
                  3_000,
                ),
              ),
            ]);
            await cdp.send(
              "DOM.setFileInputFiles",
              { files: resolvedFiles, backendNodeId: chooserNodeId },
              {
                ...(target.sessionId !== undefined ? { sessionId: target.sessionId } : {}),
                ...(signal !== undefined ? { signal } : {}),
                timeoutMs: 5_000,
              },
            );
          } finally {
            unsub();
          }
        } finally {
          void cdp
            .send(
              "Page.setInterceptFileChooserDialog",
              { enabled: false },
              { ...(target.sessionId !== undefined ? { sessionId: target.sessionId } : {}), timeoutMs: 2_000 },
            )
            .catch(() => {});
        }
      }
      invalidateSnapshot();
      return {
        ok: true,
        kind,
        files: resolvedFiles.map((f) => basename(f)),
        count: resolvedFiles.length,
      };
    }

    case "scroll": {
      if (ref !== undefined || selector !== undefined) {
        const target = await resolveActionTarget(
          cdp,
          refStore,
          { ...(ref !== undefined ? { ref } : {}), ...(selector !== undefined ? { selector } : {}) },
          signal,
        );
        const resolved = await cdp.send<{ readonly object?: { readonly objectId?: string } }>(
          "DOM.resolveNode",
          { backendNodeId: target.backendDOMNodeId },
          {
            ...(target.sessionId !== undefined ? { sessionId: target.sessionId } : {}),
            ...(signal !== undefined ? { signal } : {}),
            timeoutMs: 3_000,
          },
        );
        const objId = resolved.object?.objectId;
        if (objId !== undefined) {
          try {
            const res = await cdp.send<{
              readonly result?: { readonly value?: { readonly scrollX: number; readonly scrollY: number } };
            }>(
              "Runtime.callFunctionOn",
              {
                objectId: objId,
                arguments: [{ value: deltaX }, { value: deltaY }],
                returnByValue: true,
                functionDeclaration:
                  "function(dx, dy) { this.scrollBy({ left: dx, top: dy, behavior: 'instant' }); return { scrollX: Math.round(this.scrollLeft), scrollY: Math.round(this.scrollTop) }; }",
              },
              {
                ...(target.sessionId !== undefined ? { sessionId: target.sessionId } : {}),
                ...(signal !== undefined ? { signal } : {}),
                timeoutMs: 3_000,
              },
            );
            invalidateSnapshot();
            return {
              ok: true,
              kind,
              scrollX: res.result?.value?.scrollX ?? 0,
              scrollY: res.result?.value?.scrollY ?? 0,
            };
          } finally {
            void cdp
              .send(
                "Runtime.releaseObject",
                { objectId: objId },
                {
                  ...(target.sessionId !== undefined ? { sessionId: target.sessionId } : {}),
                  timeoutMs: 1_500,
                },
              )
              .catch(() => {});
          }
        }
      }
      const res = await cdp.send<{
        readonly result?: { readonly value?: { readonly scrollX: number; readonly scrollY: number } };
      }>(
        "Runtime.evaluate",
        {
          returnByValue: true,
          expression: `(() => { window.scrollBy({ left: ${deltaX}, top: ${deltaY}, behavior: 'instant' }); return { scrollX: Math.round(window.scrollX), scrollY: Math.round(window.scrollY) }; })()`,
        },
        { ...(signal !== undefined ? { signal } : {}), timeoutMs: 3_000 },
      );
      invalidateSnapshot();
      return {
        ok: true,
        kind,
        scrollX: res.result?.value?.scrollX ?? 0,
        scrollY: res.result?.value?.scrollY ?? 0,
      };
    }

    case "wait": {
      if (waitForNetworkIdleFlag) {
        await waitForNetworkIdle(cdp, timeoutMs, 500, signal);
        return { ok: true, kind, networkIdle: true };
      }
      if (waitForSelector !== undefined && waitForSelector !== "") {
        const deadline = Date.now() + timeoutMs;
        const escaped = JSON.stringify(waitForSelector);
        while (Date.now() < deadline) {
          if (signal?.aborted) {
            throw new BrowserManagerError("platform.browser_timeout", "Browser wait was cancelled");
          }
          const probe = await cdp.send<{
            readonly result?: { readonly value?: { readonly matched: boolean; readonly error?: string } };
          }>(
            "Runtime.evaluate",
            {
              returnByValue: true,
              expression: `(() => { try { return { matched: Boolean(document.querySelector(${escaped})) }; } catch (e) { return { matched: false, error: 'Invalid CSS selector: ' + String(e) }; } })()`,
            },
            { ...(signal !== undefined ? { signal } : {}), timeoutMs: 3_000 },
          );
          const val = probe.result?.value;
          if (val?.error !== undefined) throw new BrowserManagerError("platform.browser_failed", val.error);
          if (val?.matched === true) return { ok: true, kind, matched: true, selector: waitForSelector };
          await new Promise<void>((r) => setTimeout(r, 150));
        }
        throw new BrowserManagerError(
          "platform.browser_timeout",
          `Timed out waiting for selector "${waitForSelector}" after ${timeoutMs}ms`,
        );
      }
      if (signal?.aborted) {
        throw new BrowserManagerError("platform.browser_timeout", "Browser wait was cancelled");
      }
      const delay = Math.max(50, Math.min(10_000, Math.round(waitMs ?? 1_000)));
      await new Promise<void>((resolveSleep, rejectSleep) => {
        const timer = setTimeout(() => {
          signal?.removeEventListener("abort", onAbort);
          resolveSleep();
        }, delay);
        const onAbort = (): void => {
          clearTimeout(timer);
          rejectSleep(new BrowserManagerError("platform.browser_timeout", "Browser wait was cancelled"));
        };
        signal?.addEventListener("abort", onAbort, { once: true });
      });
      return { ok: true, kind, waitedMs: delay };
    }

    default:
      throw new BrowserManagerError("platform.browser_failed", `Unsupported browser action: ${kind}`);
  }
}
