// Offscreen SVG -> PNG/JPEG renderer for exporting Mermaid diagrams and SVG artifacts cleanly in Sokami Web.

export interface OffscreenRenderOptions {
  readonly width?: number;
  readonly height?: number;
  readonly scale?: number;
  readonly format?: "image/png" | "image/jpeg";
  readonly quality?: number;
  readonly backgroundColor?: string;
}

function parseSvgPixelLength(raw: string | null): number | null {
  if (raw === null) return null;
  const trimmed = raw.trim();
  if (trimmed === "" || trimmed.includes("%")) return null;
  const parsed = Number.parseFloat(trimmed);
  return Number.isFinite(parsed) && parsed > 0 ? parsed : null;
}

/**
 * Renders an SVG markup string into a HiDPI PNG/JPEG Blob via an offscreen `<canvas>`.
 * Correctly prefers `viewBox` dimensions when SVG declares responsive percentage dimensions (e.g. `width="100%"`).
 * Throws if DOM/Canvas APIs are unavailable or the image fails to decode.
 */
export async function renderSvgToImageBlob(svgMarkup: string, options: OffscreenRenderOptions = {}): Promise<Blob> {
  if (typeof document === "undefined" || typeof Image === "undefined") {
    throw new Error("Offscreen rendering requires a browser DOM context.");
  }
  const scale = Math.max(1, Math.min(4, options.scale ?? 2));
  const format = options.format ?? "image/png";
  const quality = options.quality ?? 0.92;
  const bg = options.backgroundColor ?? (format === "image/jpeg" ? "#ffffff" : "transparent");

  const parser = new DOMParser();
  const doc = parser.parseFromString(svgMarkup, "image/svg+xml");
  if (doc.getElementsByTagName("parsererror").length > 0) {
    throw new Error("Invalid SVG markup for offscreen export.");
  }
  const svgEl = doc.documentElement;
  const vbRaw = svgEl
    .getAttribute("viewBox")
    ?.trim()
    .split(/[\s,]+/)
    .map(Number);
  const vbWidth =
    vbRaw !== undefined && vbRaw.length >= 4 && Number.isFinite(vbRaw[2]) && (vbRaw[2] ?? 0) > 0 ? vbRaw[2] : undefined;
  const vbHeight =
    vbRaw !== undefined && vbRaw.length >= 4 && Number.isFinite(vbRaw[3]) && (vbRaw[3] ?? 0) > 0 ? vbRaw[3] : undefined;
  const pxWidth = parseSvgPixelLength(svgEl.getAttribute("width"));
  const pxHeight = parseSvgPixelLength(svgEl.getAttribute("height"));

  const width = Math.max(16, Math.min(4096, Math.round(options.width ?? pxWidth ?? vbWidth ?? 800)));
  const height = Math.max(16, Math.min(4096, Math.round(options.height ?? pxHeight ?? vbHeight ?? 600)));

  if (!svgEl.getAttribute("xmlns")) {
    svgEl.setAttribute("xmlns", "http://www.w3.org/2000/svg");
  }
  svgEl.setAttribute("width", String(width));
  svgEl.setAttribute("height", String(height));

  const serialized = new XMLSerializer().serializeToString(svgEl);
  const svgBlob = new Blob([serialized], { type: "image/svg+xml;charset=utf-8" });
  const objectUrl = URL.createObjectURL(svgBlob);

  try {
    const img = await new Promise<HTMLImageElement>((resolveImg, rejectImg) => {
      const el = new Image();
      el.onload = () => resolveImg(el);
      el.onerror = () => rejectImg(new Error("Failed to decode SVG for offscreen export."));
      el.src = objectUrl;
    });

    const canvas = document.createElement("canvas");
    canvas.width = Math.round(width * scale);
    canvas.height = Math.round(height * scale);
    const ctx = canvas.getContext("2d");
    if (ctx === null) throw new Error("2D canvas context unavailable.");
    ctx.scale(scale, scale);
    if (bg !== "transparent") {
      ctx.fillStyle = bg;
      ctx.fillRect(0, 0, width, height);
    }
    ctx.drawImage(img, 0, 0, width, height);

    const outBlob = await new Promise<Blob | null>((resolveBlob) => {
      canvas.toBlob((blob) => resolveBlob(blob), format, quality);
    });
    if (outBlob === null) throw new Error("Canvas export produced an empty image.");
    return outBlob;
  } finally {
    URL.revokeObjectURL(objectUrl);
  }
}

/** Triggers a browser download of a Blob safely. */
export function downloadBlob(blob: Blob, filename: string): void {
  const url = URL.createObjectURL(blob);
  const a = document.createElement("a");
  a.href = url;
  a.download = filename;
  a.style.display = "none";
  document.body.appendChild(a);
  a.click();
  a.remove();
  setTimeout(() => URL.revokeObjectURL(url), 1_000);
}
