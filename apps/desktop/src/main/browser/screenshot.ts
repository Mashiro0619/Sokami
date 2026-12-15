// CDP 1.3 `Page.captureScreenshot` implementation with offscreen `fromSurface: true`, `fullPage`
// (`cssContentSize` + 16384px Chromium texture downscale guard), element clipping (`DOM.getBoxModel`),
// and Set-of-Marks (`annotate`) numbered overlay badges removed cleanly in `finally`.

import type { WebContents } from "electron";
import { computeFrameViewportOffset } from "./actionability.ts";
import { BrowserManagerError, type TabCdpSession } from "./cdp-session.ts";
import type { TabRefStore } from "./snapshot.ts";

export interface CachedSnapshot {
  readonly url: string;
  readonly dataBase64: string;
  readonly mimeType: "image/png" | "image/jpeg";
  readonly width: number;
  readonly height: number;
  readonly viewportCssWidth?: number;
  readonly viewportCssHeight?: number;
  readonly devicePixelRatio?: number;
  readonly capturedAt: number;
}

export interface ScreenshotAnnotation {
  readonly ref: string;
  readonly number: number;
  readonly role: string;
  readonly name: string;
  readonly box: { readonly x: number; readonly y: number; readonly width: number; readonly height: number };
}

export interface CaptureScreenshotResult {
  readonly snapshot: CachedSnapshot;
  readonly cached: boolean;
  readonly annotations?: readonly ScreenshotAnnotation[];
}

const MAX_CHROMIUM_TEXTURE_DIM = 16_384;

/** Pure helper: clamps clip scale so `width * dpr * scale` and `height * dpr * scale` stay within Chromium's 16,384px texture cap. */
export function computeSafeCaptureScale(width: number, height: number, dpr = 1): number {
  const safeDpr = Math.max(1, dpr);
  const maxW = MAX_CHROMIUM_TEXTURE_DIM / Math.max(1, width * safeDpr);
  const maxH = MAX_CHROMIUM_TEXTURE_DIM / Math.max(1, height * safeDpr);
  return Math.max(0.1, Math.min(1, maxW, maxH));
}

function quadBounds(
  quad: readonly number[],
): { readonly x: number; readonly y: number; readonly width: number; readonly height: number } | null {
  if (quad.length !== 8) return null;
  const xs = [quad[0] as number, quad[2] as number, quad[4] as number, quad[6] as number];
  const ys = [quad[1] as number, quad[3] as number, quad[5] as number, quad[7] as number];
  const minX = Math.min(...xs);
  const minY = Math.min(...ys);
  const maxX = Math.max(...xs);
  const maxY = Math.max(...ys);
  const width = maxX - minX;
  const height = maxY - minY;
  if (width < 1 || height < 1) return null;
  return { x: minX, y: minY, width, height };
}

/** Captures a screenshot via persistent CDP `Page.captureScreenshot` (works offscreen!), with `capturePage()` / cache fallback. */
export async function captureBrowserScreenshot(params: {
  readonly wc: WebContents;
  readonly cdp: TabCdpSession;
  readonly refStore: TabRefStore;
  readonly currentUrl: string;
  readonly cachedSnapshot: CachedSnapshot | null;
  readonly isVisibleOnScreen: boolean;
  readonly format: "png" | "jpeg";
  readonly quality: number;
  readonly fullPage?: boolean;
  readonly ref?: string;
  readonly selector?: string;
  readonly annotate?: boolean;
  readonly timeoutMs: number;
  readonly signal?: AbortSignal;
}): Promise<CaptureScreenshotResult> {
  const { wc, cdp, refStore, format, quality, timeoutMs, signal } = params;
  const wantedMime: "image/png" | "image/jpeg" = format === "jpeg" ? "image/jpeg" : "image/png";

  if (!wc.isDestroyed() && !wc.isCrashed() && cdp.currentDialog === null) {
    try {
      await cdp.ensureAttached();
      if (!params.isVisibleOnScreen) {
        await cdp.send("Emulation.setFocusEmulationEnabled", { enabled: true }, { timeoutMs: 1_500 }).catch(() => {});
      }

      let clip: { x: number; y: number; width: number; height: number; scale: number } | undefined;
      let captureBeyondViewport = false;
      let annotations: ScreenshotAnnotation[] | undefined;

      // Query real compositor devicePixelRatio and CSS logical viewport dimensions so both 16,384px texture
      // clamping and HiDPI screenshot -> CSS coordinate reverse-mapping stay exact.
      const viewportRes = await cdp
        .send<{
          readonly result?: {
            readonly value?: { readonly dpr?: number; readonly cssW?: number; readonly cssH?: number };
          };
        }>(
          "Runtime.evaluate",
          {
            expression:
              "({ dpr: Math.max(1, Number(window.devicePixelRatio) || 1), cssW: Math.max(0, Math.round(window.innerWidth || 0)), cssH: Math.max(0, Math.round(window.innerHeight || 0)) })",
            returnByValue: true,
          },
          { ...(signal !== undefined ? { signal } : {}), timeoutMs: 1_500 },
        )
        .catch(() => null);
      const dpr =
        typeof viewportRes?.result?.value?.dpr === "number" && Number.isFinite(viewportRes.result.value.dpr)
          ? Math.max(1, viewportRes.result.value.dpr)
          : 1;
      const viewportCssWidth =
        typeof viewportRes?.result?.value?.cssW === "number" && viewportRes.result.value.cssW > 0
          ? viewportRes.result.value.cssW
          : undefined;
      const viewportCssHeight =
        typeof viewportRes?.result?.value?.cssH === "number" && viewportRes.result.value.cssH > 0
          ? viewportRes.result.value.cssH
          : undefined;

      // Element clipping (`ref` or `selector`) via `DOM.getBoxModel`.
      if (params.ref !== undefined || params.selector !== undefined) {
        let backendNodeId: number | undefined;
        let sessionId: string | undefined;
        let frameId: string | undefined;
        if (params.ref !== undefined) {
          const entry = refStore.lookup(params.ref);
          if (entry === undefined) {
            throw new BrowserManagerError("platform.browser_failed", `Unknown element ref: ${params.ref}`);
          }
          backendNodeId = entry.backendDOMNodeId;
          sessionId = entry.sessionId;
          frameId = entry.frameId;
        } else if (params.selector !== undefined) {
          const evalRes = await cdp.send<{ readonly result?: { readonly objectId?: string } }>(
            "Runtime.evaluate",
            { expression: `document.querySelector(${JSON.stringify(params.selector)})`, returnByValue: false },
            { ...(signal !== undefined ? { signal } : {}), timeoutMs: 3_000 },
          );
          const objId = evalRes.result?.objectId;
          if (objId === undefined) {
            throw new BrowserManagerError("platform.browser_failed", `No element matched selector: ${params.selector}`);
          }
          try {
            const desc = await cdp.send<{ readonly node?: { readonly backendNodeId?: number } }>(
              "DOM.describeNode",
              { objectId: objId, depth: 0 },
              { ...(signal !== undefined ? { signal } : {}), timeoutMs: 2_500 },
            );
            backendNodeId = desc.node?.backendNodeId;
          } finally {
            void cdp.send("Runtime.releaseObject", { objectId: objId }, { timeoutMs: 1_000 }).catch(() => {});
          }
        }
        if (backendNodeId !== undefined) {
          await cdp
            .send(
              "DOM.scrollIntoViewIfNeeded",
              { backendNodeId },
              { ...(sessionId !== undefined ? { sessionId } : {}), timeoutMs: 2_000 },
            )
            .catch(() => {});
          const box = await cdp.send<{ readonly model?: { readonly border?: readonly number[] } }>(
            "DOM.getBoxModel",
            { backendNodeId },
            {
              ...(sessionId !== undefined ? { sessionId } : {}),
              ...(signal !== undefined ? { signal } : {}),
              timeoutMs: 2_500,
            },
          );
          const rawRect = box.model?.border !== undefined ? quadBounds(box.model.border) : null;
          if (rawRect === null) {
            throw new BrowserManagerError("platform.browser_failed", "Element has zero bounding box for screenshot.");
          }
          const frameOffset =
            sessionId !== undefined || (frameId !== undefined && frameId !== "")
              ? await computeFrameViewportOffset(cdp, frameId, sessionId, signal, true)
              : { x: 0, y: 0 };
          const rect = {
            x: rawRect.x + frameOffset.x,
            y: rawRect.y + frameOffset.y,
            width: rawRect.width,
            height: rawRect.height,
          };
          const metrics = await cdp
            .send<{
              readonly cssVisualViewport?: {
                readonly pageX?: number;
                readonly pageY?: number;
                readonly clientWidth?: number;
                readonly clientHeight?: number;
              };
            }>("Page.getLayoutMetrics", {}, { ...(signal !== undefined ? { signal } : {}), timeoutMs: 1_500 })
            .catch(() => null);
          const vp = metrics?.cssVisualViewport;
          const scrollX = vp?.pageX ?? 0;
          const scrollY = vp?.pageY ?? 0;
          const absX = Math.max(0, rect.x + scrollX);
          const absY = Math.max(0, rect.y + scrollY);
          const fitsInViewport =
            vp?.clientWidth !== undefined &&
            vp?.clientHeight !== undefined &&
            rect.x >= 0 &&
            rect.y >= 0 &&
            rect.x + rect.width <= vp.clientWidth &&
            rect.y + rect.height <= vp.clientHeight;
          clip = {
            x: absX,
            y: absY,
            width: rect.width,
            height: rect.height,
            scale: computeSafeCaptureScale(rect.width, rect.height, dpr),
          };
          captureBeyondViewport = !fitsInViewport;
        }
      } else if (params.fullPage === true) {
        const metrics = await cdp.send<{
          readonly cssContentSize?: { readonly width?: number; readonly height?: number };
          readonly contentSize?: { readonly width?: number; readonly height?: number };
        }>("Page.getLayoutMetrics", {}, { ...(signal !== undefined ? { signal } : {}), timeoutMs: 2_500 });
        const size = metrics.cssContentSize ?? metrics.contentSize;
        if (size?.width && size?.height) {
          const w = Math.max(1, Math.ceil(size.width));
          const h = Math.max(1, Math.ceil(size.height));
          clip = { x: 0, y: 0, width: w, height: h, scale: computeSafeCaptureScale(w, h, dpr) };
          captureBeyondViewport = true;
        }
      }

      // Optional Set-of-Marks (`annotate: true`): render temporary high-contrast numbered badges and remove in `finally`.
      let injectedOverlay = false;
      if (params.annotate === true) {
        const refs = refStore
          .listAll()
          .filter((r) => r.sessionId === undefined)
          .slice(0, 80);
        const collected: ScreenshotAnnotation[] = [];
        let num = 1;
        for (const entry of refs) {
          const box = await cdp
            .send<{ readonly model?: { readonly border?: readonly number[] } }>(
              "DOM.getBoxModel",
              { backendNodeId: entry.backendDOMNodeId },
              { ...(signal !== undefined ? { signal } : {}), timeoutMs: 1_000 },
            )
            .catch(() => null);
          const rect = box?.model?.border !== undefined ? quadBounds(box.model.border) : null;
          if (rect === null || rect.width < 2 || rect.height < 2) continue;
          collected.push({
            ref: entry.ref,
            number: num++,
            role: entry.role,
            name: entry.name,
            box: {
              x: Math.round(rect.x),
              y: Math.round(rect.y),
              width: Math.round(rect.width),
              height: Math.round(rect.height),
            },
          });
        }
        if (collected.length > 0) {
          annotations = collected;
          await cdp
            .send(
              "Runtime.evaluate",
              {
                returnByValue: true,
                expression: `(() => {
                  const prev = document.getElementById('__sokami_som_overlay__');
                  if (prev) prev.remove();
                  const root = document.createElement('div');
                  root.id = '__sokami_som_overlay__';
                  root.style.cssText = 'position:absolute;top:0;left:0;width:0;height:0;pointer-events:none;z-index:2147483647;';
                  const items = ${JSON.stringify(collected)};
                  const sx = window.scrollX || 0;
                  const sy = window.scrollY || 0;
                  for (const item of items) {
                    const box = document.createElement('div');
                    const bx = item.box.x + sx;
                    const by = item.box.y + sy;
                    box.style.cssText = 'position:absolute;left:' + bx + 'px;top:' + by + 'px;width:' + item.box.width + 'px;height:' + item.box.height + 'px;border:1.5px solid #e11d48;box-sizing:border-box;pointer-events:none;';
                    const badge = document.createElement('div');
                    badge.textContent = String(item.number);
                    const topOff = item.box.y < 16 ? '0px' : '-16px';
                    badge.style.cssText = 'position:absolute;left:-1px;top:' + topOff + ';background:#e11d48;color:#fff;font:700 11px/14px monospace;padding:1px 4px;border-radius:3px;white-space:nowrap;';
                    box.appendChild(badge);
                    root.appendChild(box);
                  }
                  (document.body || document.documentElement).appendChild(root);
                })()`,
              },
              { ...(signal !== undefined ? { signal } : {}), timeoutMs: 2_000 },
            )
            .then(() => {
              injectedOverlay = true;
            })
            .catch(() => {});
        }
      }

      try {
        const shot = await cdp.send<{ readonly data?: string }>(
          "Page.captureScreenshot",
          {
            format,
            ...(format === "jpeg" ? { quality } : {}),
            fromSurface: true,
            ...(clip !== undefined ? { clip } : {}),
            ...(captureBeyondViewport ? { captureBeyondViewport: true } : {}),
          },
          {
            timeoutMs: Math.max(timeoutMs, params.fullPage ? 8_000 : timeoutMs),
            ...(signal !== undefined ? { signal } : {}),
          },
        );
        if (typeof shot.data === "string" && shot.data.length > 0) {
          const { nativeImage } = await import("electron");
          const decoded = nativeImage.createFromBuffer(Buffer.from(shot.data, "base64"));
          const size = decoded.getSize();
          const isViewportShot = clip === undefined && params.fullPage !== true;
          const snapshot: CachedSnapshot = {
            url: params.currentUrl,
            dataBase64: shot.data,
            mimeType: wantedMime,
            width: size.width,
            height: size.height,
            devicePixelRatio: dpr,
            ...(isViewportShot && viewportCssWidth !== undefined && viewportCssHeight !== undefined
              ? { viewportCssWidth, viewportCssHeight }
              : {}),
            capturedAt: Date.now(),
          };
          return {
            snapshot,
            cached: false,
            ...(annotations !== undefined ? { annotations } : {}),
          };
        }
      } finally {
        if (injectedOverlay) {
          void cdp
            .send(
              "Runtime.evaluate",
              { expression: "document.getElementById('__sokami_som_overlay__')?.remove()", returnByValue: true },
              { timeoutMs: 1_500 },
            )
            .catch(() => {});
        }
        if (!params.isVisibleOnScreen) {
          void cdp.send("Emulation.setFocusEmulationEnabled", { enabled: false }, { timeoutMs: 1_000 }).catch(() => {});
        }
      }
    } catch (err) {
      if (signal?.aborted) throw err;
      if (err instanceof BrowserManagerError && (params.ref !== undefined || params.selector !== undefined)) {
        throw err;
      }
    }
  }

  // Fallback 1: Electron live `capturePage()` when visible on screen.
  if (params.isVisibleOnScreen && !wc.isDestroyed() && !wc.isCrashed()) {
    try {
      const img = await wc.capturePage();
      const dipSize = img.getSize();
      if (dipSize.width > 0 && dipSize.height > 0) {
        const buf = format === "jpeg" ? img.toJPEG(quality) : img.toPNG();
        const { nativeImage } = await import("electron");
        const encodedSize = nativeImage.createFromBuffer(buf).getSize();
        const imgW = encodedSize.width > 0 ? encodedSize.width : dipSize.width;
        const imgH = encodedSize.height > 0 ? encodedSize.height : dipSize.height;
        const inferredDpr = dipSize.width > 0 ? Math.max(1, imgW / dipSize.width) : 1;
        return {
          snapshot: {
            url: params.currentUrl,
            dataBase64: buf.toString("base64"),
            mimeType: wantedMime,
            width: imgW,
            height: imgH,
            viewportCssWidth: dipSize.width,
            viewportCssHeight: dipSize.height,
            devicePixelRatio: inferredDpr,
            capturedAt: Date.now(),
          },
          cached: false,
        };
      }
    } catch {
      // Fall through to cached pre-occlusion snapshot.
    }
  }

  // Fallback 2: cached snapshot for the same URL.
  if (params.cachedSnapshot !== null && params.cachedSnapshot.url === params.currentUrl) {
    if (params.cachedSnapshot.mimeType === wantedMime) {
      return { snapshot: params.cachedSnapshot, cached: true };
    }
    try {
      const { nativeImage } = await import("electron");
      const decoded = nativeImage.createFromBuffer(Buffer.from(params.cachedSnapshot.dataBase64, "base64"));
      const converted = format === "jpeg" ? decoded.toJPEG(quality) : decoded.toPNG();
      return {
        snapshot: {
          ...params.cachedSnapshot,
          dataBase64: converted.toString("base64"),
          mimeType: wantedMime,
        },
        cached: true,
      };
    } catch {
      return { snapshot: params.cachedSnapshot, cached: true };
    }
  }

  throw new BrowserManagerError(
    "platform.browser_failed",
    "Browser screenshot failed (tab renderer unavailable or blocked by a modal dialog).",
  );
}
