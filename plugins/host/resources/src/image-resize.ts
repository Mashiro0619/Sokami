// Off-thread WASM image downscaling using `@silvia-odwyer/photon-node` in an ephemeral `worker_threads` Worker.
// Running each resize in a short-lived worker keeps the Host event loop responsive and reclaims WASM heap on exit.

import { existsSync } from "node:fs";
import { createRequire } from "node:module";
import { Worker } from "node:worker_threads";
import { SokamiError } from "@sokami/contracts";
import { MAX_IMAGE_EDGE, MAX_IMAGE_PIXELS } from "./image-meta.ts";
import { type ImageVariantLimits, ResourceErrorCode } from "./protocol.ts";

export interface ResizedImageOutput {
  buffer: Buffer;
  mimeType: "image/jpeg" | "image/webp" | "image/png";
  width: number;
  height: number;
}

export type ImageResizer = (
  source: Buffer,
  sourceMimeType: string,
  limits: ImageVariantLimits,
  signal?: AbortSignal,
) => Promise<ResizedImageOutput>;

const WORKER_TIMEOUT_MS = 15_000;
const MAX_CONCURRENT_WORKERS = 2;

let activeWorkers = 0;
const workerWaitQueue: (() => void)[] = [];

async function acquireWorkerSlot(signal?: AbortSignal): Promise<void> {
  signal?.throwIfAborted();
  if (activeWorkers < MAX_CONCURRENT_WORKERS) {
    activeWorkers += 1;
    return;
  }
  await new Promise<void>((resolve, reject) => {
    const start = () => {
      signal?.removeEventListener("abort", cancel);
      resolve();
    };
    const cancel = () => {
      const index = workerWaitQueue.indexOf(start);
      if (index >= 0) workerWaitQueue.splice(index, 1);
      reject(signal?.reason);
    };
    signal?.addEventListener("abort", cancel, { once: true });
    workerWaitQueue.push(start);
  });
}

function releaseWorkerSlot(): void {
  const next = workerWaitQueue.shift();
  if (next) next();
  else activeWorkers--;
}

/**
 * Resolves `@silvia-odwyer/photon-node` on the Host main thread and rewrites `app.asar` to `app.asar.unpacked`
 * because Electron does not apply its ASAR `fs`/`module` patch inside `node:worker_threads` workers.
 */
export function resolvePhotonEntryPath(): string {
  const req = createRequire(import.meta.url);
  const resolved = req.resolve("@silvia-odwyer/photon-node");
  const unpacked = resolved.replace(/(^|[\\/])app\.asar([\\/])/i, "$1app.asar.unpacked$2");
  if (unpacked !== resolved && existsSync(unpacked)) {
    return unpacked;
  }
  return resolved;
}

const WORKER_SCRIPT = `
(() => {
const { createRequire } = require("node:module");
const { parentPort, workerData } = require("node:worker_threads");

try {
  const req = createRequire(workerData.photonEntryPath);
  const photon = req(workerData.photonEntryPath);
  const sourceBytes = new Uint8Array(workerData.bytes);
  const { maxDimension, maxBytes, maxEdge, maxPixels } = workerData;

  const decoded = photon.PhotonImage.new_from_byteslice(sourceBytes);
  const origW = decoded.get_width();
  const origH = decoded.get_height();

  if (origW <= 0 || origH <= 0 || origW > maxEdge || origH > maxEdge || origW * origH > maxPixels) {
    decoded.free();
    parentPort.postMessage({ ok: false, code: "invalid_image", error: "image dimensions exceed safety limit" });
    return;
  }

  function computeTarget(w, h, cap) {
    if (w <= cap && h <= cap) return { width: w, height: h };
    if (w >= h) {
      return { width: cap, height: Math.max(1, Math.round((h * cap) / w)) };
    }
    return { width: Math.max(1, Math.round((w * cap) / h)), height: cap };
  }

  let cap = Math.min(maxDimension, Math.max(origW, origH));

  try {
    for (let round = 0; round < 5; round++) {
      const { width, height } = computeTarget(origW, origH, cap);
      const current =
        width === origW && height === origH
          ? decoded
          : photon.resize(decoded, width, height, photon.SamplingFilter.Lanczos3);

      try {
        for (const quality of [85, 75, 65, 50, 35]) {
          const jpeg = current.get_bytes_jpeg(quality);
          if (jpeg.length <= maxBytes) {
            parentPort.postMessage({ ok: true, bytes: jpeg, mimeType: "image/jpeg", width, height });
            return;
          }
        }
        const webp = current.get_bytes_webp();
        if (webp.length <= maxBytes) {
          parentPort.postMessage({ ok: true, bytes: webp, mimeType: "image/webp", width, height });
          return;
        }
      } finally {
        if (current !== decoded) current.free();
      }
      const nextCap = Math.max(64, Math.round(cap * 0.65));
      if (nextCap === cap) break;
      cap = nextCap;
    }
  } finally {
    decoded.free();
  }

  parentPort.postMessage({ ok: false, code: "too_large", error: "image could not be compressed within maxBytes" });
} catch (error) {
  parentPort.postMessage({
    ok: false,
    code: "error",
    error: error instanceof Error ? error.message : String(error),
  });
}
})();
`;

interface WorkerResponse {
  ok: boolean;
  code?: "too_large" | "invalid_image" | "error";
  bytes?: Uint8Array;
  mimeType?: "image/jpeg" | "image/webp" | "image/png";
  width?: number;
  height?: number;
  error?: string;
}

/** Resizes an image off the Host event loop using `@silvia-odwyer/photon-node` WASM. */
export async function resizeImageWithPhoton(
  source: Buffer,
  _sourceMimeType: string,
  limits: ImageVariantLimits,
  signal?: AbortSignal,
): Promise<ResizedImageOutput> {
  await acquireWorkerSlot(signal);
  try {
    signal?.throwIfAborted();
    const photonEntryPath = resolvePhotonEntryPath();
    return await new Promise<ResizedImageOutput>((resolve, reject) => {
      const worker = new Worker(WORKER_SCRIPT, {
        eval: true,
        workerData: {
          bytes: source,
          maxDimension: limits.maxDimension,
          maxBytes: limits.maxBytes,
          maxEdge: MAX_IMAGE_EDGE,
          maxPixels: MAX_IMAGE_PIXELS,
          photonEntryPath,
        },
      });
      let settled = false;
      const timer = setTimeout(() => {
        finish(() => reject(new SokamiError(ResourceErrorCode.readFailed, "Image resize worker timed out")));
      }, WORKER_TIMEOUT_MS);
      const finish = (fn: () => void): void => {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        signal?.removeEventListener("abort", cancel);
        void worker.terminate().then(fn, reject);
      };
      const cancel = () => finish(() => reject(signal?.reason));
      signal?.addEventListener("abort", cancel, { once: true });
      worker.once("message", (msg: WorkerResponse) => {
        if (
          msg.ok &&
          msg.bytes !== undefined &&
          msg.mimeType !== undefined &&
          msg.width !== undefined &&
          msg.height !== undefined
        ) {
          finish(() =>
            resolve({
              buffer: Buffer.from(msg.bytes as Uint8Array),
              mimeType: msg.mimeType as "image/jpeg" | "image/webp" | "image/png",
              width: msg.width as number,
              height: msg.height as number,
            }),
          );
        } else if (msg.code === "too_large") {
          finish(() =>
            reject(
              new SokamiError(ResourceErrorCode.tooLarge, msg.error ?? "Image exceeds target byte limit", {
                details: { maxBytes: limits.maxBytes, maxDimension: limits.maxDimension },
              }),
            ),
          );
        } else if (msg.code === "invalid_image") {
          finish(() =>
            reject(
              new SokamiError(ResourceErrorCode.invalidImage, msg.error ?? "Image dimensions exceed safety limit"),
            ),
          );
        } else {
          finish(() => reject(new Error(msg.error ?? "image resize worker failed")));
        }
      });
      worker.once("error", (error) => finish(() => reject(error)));
      worker.once("exit", (code) => {
        if (!settled) {
          finish(() => reject(new Error(`image resize worker exited with code ${code}`)));
        }
      });
    });
  } finally {
    releaseWorkerSlot();
  }
}
