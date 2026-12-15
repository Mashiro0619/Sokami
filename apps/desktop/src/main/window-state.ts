// window-state.json: the saved window bounds, maximized flag and last resolved theme; reading, fitting, writing.

import { readFileSync, rmSync, writeFileSync } from "node:fs";
import { renameWithRetrySync } from "@sokami/text-io";
import { z } from "zod";
import type { AppLocale, CloseBehavior, Theme, ThemeBaseColor } from "../shared/ipc.ts";

export const DEFAULT_WIDTH = 1280;
export const DEFAULT_HEIGHT = 800;
export const MIN_WIDTH = 720;
export const MIN_HEIGHT = 480;

/** A saved position counts as on screen when it overlaps some work area by at least this much in both directions. */
const MIN_VISIBLE = 100;

/** A rectangle in device-independent pixels. */
export interface Rect {
  x: number;
  y: number;
  width: number;
  height: number;
}

/** The content of `window-state.json`. */
export interface WindowState {
  /** Position and size while not maximized. */
  bounds: Rect;
  maximized: boolean;
  /** The last resolved theme; only used for the window background before the page paints. */
  theme: Theme;
  /** The last selected neutral base color palette; avoids cold-start flash back to `neutral`. */
  baseColor?: ThemeBaseColor;
  /** What closing the last visible window does (`when_busy` | `tray` | `quit`). */
  closeBehavior?: CloseBehavior;
  /** Whether the Windows system tray icon stays visible even while a window is open. */
  trayAlwaysShow?: boolean;
  /** Whether the one-time "minimized to tray" OS notice has already been shown. */
  trayNoticeShown?: boolean;
  /** Last selected UI language, used by main-process dialogs, tray menu, and early renderer boot. */
  locale?: AppLocale;
  /** Last launched application version, used to detect post-update launches. */
  lastLaunchedVersion?: string;
}

/** Minor fractional-DPI rounding slack (e.g. 125%/150% reporting 719x479 instead of 720x480) clamped on read. */
const DPI_ROUNDING_TOLERANCE = 16;

const windowStateSchema: z.ZodType<WindowState> = z.strictObject({
  bounds: z.strictObject({
    x: z.number().int(),
    y: z.number().int(),
    width: z
      .number()
      .int()
      .min(MIN_WIDTH - DPI_ROUNDING_TOLERANCE)
      .transform((value) => Math.max(MIN_WIDTH, value)),
    height: z
      .number()
      .int()
      .min(MIN_HEIGHT - DPI_ROUNDING_TOLERANCE)
      .transform((value) => Math.max(MIN_HEIGHT, value)),
  }),
  maximized: z.boolean(),
  theme: z.enum(["light", "dark"]),
  baseColor: z.enum(["neutral", "stone", "zinc", "mauve", "olive", "mist", "taupe"]).exactOptional(),
  closeBehavior: z.enum(["when_busy", "tray", "quit"]).exactOptional(),
  trayAlwaysShow: z.boolean().exactOptional(),
  trayNoticeShown: z.boolean().exactOptional(),
  locale: z.enum(["zh-CN", "en-US"]).exactOptional(),
  lastLaunchedVersion: z.string().min(1).max(64).exactOptional(),
});

/** The outcome of reading the file: the state, nothing saved, or a file that cannot be understood. */
export type WindowStateRead =
  | { kind: "ok"; state: WindowState }
  | { kind: "missing" }
  | { kind: "invalid"; issues: string[] };

/** Parses the file content. Anything that does not match the schema is `invalid`, never a thrown error. */
export function parseWindowState(text: string): WindowStateRead {
  let json: unknown;
  try {
    json = JSON.parse(text);
  } catch {
    return { kind: "invalid", issues: ["(file): not valid JSON"] };
  }
  const parsed = windowStateSchema.safeParse(json);
  if (parsed.success) return { kind: "ok", state: parsed.data };
  return {
    kind: "invalid",
    issues: parsed.error.issues.map((issue) => `${issue.path.join(".") || "(root)"}: ${issue.message}`),
  };
}

/** Reads the file. A missing file is `missing`; any other read error is `invalid`. */
export function readWindowState(path: string): WindowStateRead {
  let text: string;
  try {
    text = readFileSync(path, "utf8");
  } catch (error) {
    if (error instanceof Error && "code" in error && error.code === "ENOENT") return { kind: "missing" };
    return { kind: "invalid", issues: [`(file): ${error instanceof Error ? error.message : String(error)}`] };
  }
  return parseWindowState(text);
}

/** Replaces the file as a whole: writes a temporary file, then renames it over the target. */
export function writeWindowState(path: string, state: WindowState): void {
  const temporary = `${path}.tmp`;
  writeFileSync(temporary, `${JSON.stringify(state, null, 2)}\n`, "utf8");
  try {
    renameWithRetrySync(temporary, path);
  } catch (error) {
    try {
      rmSync(temporary, { force: true });
    } catch {
      // Best-effort cleanup of abandoned temp file.
    }
    throw error;
  }
}

function overlap(a: Rect, b: Rect): { width: number; height: number } {
  return {
    width: Math.min(a.x + a.width, b.x + b.width) - Math.max(a.x, b.x),
    height: Math.min(a.y + a.height, b.y + b.height) - Math.max(a.y, b.y),
  };
}

function centered(width: number, height: number, area: Rect): Rect {
  const w = Math.min(width, area.width);
  const h = Math.min(height, area.height);
  return {
    x: area.x + Math.round((area.width - w) / 2),
    y: area.y + Math.round((area.height - h) / 2),
    width: w,
    height: h,
  };
}

/**
 * Decides where the window opens. Without saved bounds it is the default size centred on the primary display.
 * Saved bounds that are no longer on any display keep their size and are centred; a size larger than its
 * display's work area is shrunk to it.
 */
export function fitBounds(saved: Rect | undefined, workAreas: readonly Rect[], primary: Rect): Rect {
  if (saved === undefined) return centered(DEFAULT_WIDTH, DEFAULT_HEIGHT, primary);
  let best: { area: Rect; visible: number } | undefined;
  for (const area of workAreas) {
    const { width, height } = overlap(saved, area);
    if (width < MIN_VISIBLE || height < MIN_VISIBLE) continue;
    if (best === undefined || width * height > best.visible) best = { area, visible: width * height };
  }
  if (best === undefined) return centered(saved.width, saved.height, primary);
  const width = Math.min(saved.width, best.area.width);
  const height = Math.min(saved.height, best.area.height);
  // Keep the window title bar below the work-area top edge so the user can always drag/close it.
  const y = Math.max(saved.y, best.area.y);
  return {
    x: saved.x,
    y,
    width,
    height,
  };
}

const CASCADE_STEP_PX = 32;

/** Computes a cascaded rect (+32px X/Y per extra window, wrapping cleanly) clamped inside visible work areas. */
export function cascadeBounds(base: Rect, offsetIndex: number, workAreas: readonly Rect[], primary: Rect): Rect {
  const step = ((offsetIndex % 6) + 1) * CASCADE_STEP_PX;
  const fitted = fitBounds(
    { x: base.x + step, y: base.y + step, width: base.width, height: base.height },
    workAreas,
    primary,
  );
  const host =
    workAreas.find(
      (area) =>
        fitted.x >= area.x && fitted.y >= area.y && fitted.x < area.x + area.width && fitted.y < area.y + area.height,
    ) ?? primary;
  const width = Math.min(fitted.width, host.width);
  const height = Math.min(fitted.height, host.height);
  const maxX = host.x + host.width - width;
  const maxY = host.y + host.height - height;
  return {
    x: Math.max(host.x, Math.min(fitted.x, maxX)),
    y: Math.max(host.y, Math.min(fitted.y, maxY)),
    width,
    height,
  };
}
