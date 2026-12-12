// Lazy-loaded xterm.js surface: CSS-token theme sync, reduced-motion cursor blink,
// debounced deduplicated FitAddon ResizeObserver, CJK font fallback, snapshot reattach, and clickable URLs.

import type { TerminalId } from "@sokami/contracts";
import { prefersReducedMotion } from "@sokami/ui-desktop/lib/motion";
import { FitAddon } from "@xterm/addon-fit";
import { WebLinksAddon } from "@xterm/addon-web-links";
import { type ITheme, Terminal } from "@xterm/xterm";
import "@xterm/xterm/css/xterm.css";
import { useEffect, useRef } from "react";
import type { TerminalDataBus } from "../store.ts";

export interface XtermSurfaceProps {
  readonly terminalId: TerminalId;
  readonly active: boolean;
  readonly dataBus: TerminalDataBus;
  attach(terminalId: TerminalId, cols?: number, rows?: number): Promise<{ snapshot: string }>;
  write(terminalId: TerminalId, data: string): void;
  resize(terminalId: TerminalId, cols: number, rows: number): void;
  openExternal(url: string): void;
}

const DEFAULT_MONO_STACK =
  '"Geist Mono Variable", "Cascadia Mono", "Cascadia Code", Consolas, "Microsoft YaHei UI", "Microsoft YaHei", monospace';

function readCssToken(style: CSSStyleDeclaration, name: string, fallback: string): string {
  const value = style.getPropertyValue(name).trim();
  return value !== "" ? value : fallback;
}

/** Derives xterm base & ANSI semantic colors from `@sokami/ui-desktop` CSS tokens (eliminating duplicate base hex). */
function readXtermTheme(): ITheme {
  const dark = typeof document !== "undefined" && document.documentElement.classList.contains("dark");
  const style = typeof document !== "undefined" ? getComputedStyle(document.documentElement) : null;
  const tok = (name: string, fallback: string) => (style === null ? fallback : readCssToken(style, name, fallback));

  const background = tok("--background", dark ? "#0a0a0a" : "#ffffff");
  const foreground = tok("--foreground", dark ? "#fafafa" : "#0a0a0a");
  const cursor = dark ? foreground : tok("--primary", "#171717");
  const red = tok("--destructive", dark ? "#ff6568" : "#b13428");
  const green = tok("--success", dark ? "#73bd8b" : "#1a7f3c");
  const yellow = tok("--warning", dark ? "#d7b07a" : "#8a5a00");
  const blue = tok("--link", dark ? "#7ab7ff" : "#0b62d6");
  const brightBlack = tok("--ring", "#737373");

  if (dark) {
    return {
      background,
      foreground,
      cursor,
      cursorAccent: background,
      selectionBackground: "rgba(122, 183, 255, 0.28)",
      black: tok("--sidebar", "#171717"),
      red,
      green,
      yellow,
      blue,
      magenta: "#d2a8ff",
      cyan: "#76d7ea",
      white: tok("--primary", "#e5e5e5"),
      brightBlack,
      brightRed: "#ff8c8e",
      brightGreen: "#92d4a7",
      brightYellow: "#e8c897",
      brightBlue: "#9ecbff",
      brightMagenta: "#e2c5ff",
      brightCyan: "#9ee5f2",
      brightWhite: "#ffffff",
    };
  }
  return {
    background,
    foreground,
    cursor,
    cursorAccent: background,
    selectionBackground: "rgba(11, 98, 214, 0.2)",
    black: tok("--primary", "#171717"),
    red,
    green,
    yellow: "#7c4a03",
    blue,
    magenta: "#6f42c1",
    cyan: "#0f6d74",
    // Keep true light ANSI `white`/`brightWhite` so SGR 47/107 backgrounds & Powerline segments stay bright;
    // xterm's `minimumContrastRatio: 4.5` automatically darkens foreground white text on light surfaces.
    white: "#e5e7eb",
    brightBlack: "#525252",
    brightRed: "#b91c1c",
    brightGreen: "#15803d",
    brightYellow: "#6e4200",
    brightBlue: "#1d4ed8",
    brightMagenta: "#7e22ce",
    brightCyan: "#0e7490",
    brightWhite: "#ffffff",
  };
}

function readMonoFontFamily(): string {
  if (typeof document === "undefined") return DEFAULT_MONO_STACK;
  const value = getComputedStyle(document.documentElement).getPropertyValue("--font-mono").trim();
  if (value === "") return DEFAULT_MONO_STACK;
  if (/YaHei|PingFang|Noto Sans/i.test(value)) return value;
  return `${value}, "Cascadia Code", "Microsoft YaHei UI", "Microsoft YaHei", monospace`;
}

export default function XtermSurface({
  terminalId,
  active,
  dataBus,
  attach,
  write,
  resize,
  openExternal,
}: XtermSurfaceProps) {
  const containerRef = useRef<HTMLDivElement>(null);
  const termRef = useRef<Terminal | null>(null);
  const fitRef = useRef<FitAddon | null>(null);
  const lastSizeRef = useRef<{ cols: number; rows: number }>({ cols: 0, rows: 0 });
  const callbacksRef = useRef({ attach, write, resize, openExternal });
  callbacksRef.current = { attach, write, resize, openExternal };

  useEffect(() => {
    const container = containerRef.current;
    if (container === null) return;

    const term = new Terminal({
      fontFamily: readMonoFontFamily(),
      fontSize: 13,
      lineHeight: 1.35,
      cursorBlink: !prefersReducedMotion(),
      scrollback: 2000,
      minimumContrastRatio: 4.5,
      theme: readXtermTheme(),
      allowProposedApi: true,
    });
    const fitAddon = new FitAddon();
    const webLinksAddon = new WebLinksAddon((_event, uri) => {
      callbacksRef.current.openExternal(uri);
    });
    term.loadAddon(fitAddon);
    term.loadAddon(webLinksAddon);
    term.open(container);
    termRef.current = term;
    fitRef.current = fitAddon;
    lastSizeRef.current = { cols: 0, rows: 0 };
    let disposed = false;

    // Synchronize cursorBlink when OS reduced-motion setting changes live.
    const reducedMq =
      typeof window !== "undefined" && typeof window.matchMedia === "function"
        ? window.matchMedia("(prefers-reduced-motion: reduce)")
        : null;
    const onMotionChange = (): void => {
      if (!disposed) term.options.cursorBlink = !(reducedMq?.matches ?? false);
    };
    reducedMq?.addEventListener("change", onMotionChange);

    // Keyboard ergonomics: allow Ctrl+` to toggle terminal; Ctrl+C copies selection (or sends SIGINT when empty);
    // Ctrl+Shift+C / Ctrl+Shift+V copy/paste.
    term.attachCustomKeyEventHandler((event) => {
      if (event.type !== "keydown") return true;
      if (event.ctrlKey && !event.shiftKey && !event.altKey && (event.code === "Backquote" || event.key === "`")) {
        return false;
      }
      if (event.ctrlKey && !event.shiftKey && !event.altKey && !event.metaKey && event.key.toLowerCase() === "c") {
        if (term.hasSelection()) {
          const sel = term.getSelection();
          if (sel !== "") {
            event.preventDefault();
            void navigator.clipboard.writeText(sel).catch(() => {});
            term.clearSelection();
            return false;
          }
        }
        return true;
      }
      if (event.ctrlKey && event.shiftKey && event.key.toLowerCase() === "c") {
        const sel = term.getSelection();
        if (sel !== "") {
          event.preventDefault();
          void navigator.clipboard.writeText(sel).catch(() => {});
          term.clearSelection();
          return false;
        }
      }
      if (event.ctrlKey && event.shiftKey && event.key.toLowerCase() === "v") {
        event.preventDefault();
        void navigator.clipboard
          .readText()
          .then((text) => {
            if (!disposed && text !== "") term.paste(text);
          })
          .catch(() => {});
        return false;
      }
      return true;
    });

    // Right-click copies active selection or pastes clipboard text (matches Windows Terminal).
    const onContextMenu = (event: MouseEvent): void => {
      event.preventDefault();
      if (term.hasSelection()) {
        const sel = term.getSelection();
        if (sel !== "") {
          void navigator.clipboard.writeText(sel).catch(() => {});
          term.clearSelection();
        }
        return;
      }
      void navigator.clipboard
        .readText()
        .then((text) => {
          if (!disposed && text !== "") term.paste(text);
        })
        .catch(() => {});
    };
    container.addEventListener("contextmenu", onContextMenu);

    const onDataDisposable = term.onData((data) => {
      callbacksRef.current.write(terminalId, data);
    });

    // Safe fit helper: returns `null` when hidden (`0x0`) so background PTYs are never squashed to `80x24`.
    const syncSize = (notifyHost: boolean): { cols: number; rows: number } | null => {
      if (container.clientWidth === 0 || container.clientHeight === 0) return null;
      try {
        fitAddon.fit();
      } catch {
        return null;
      }
      const cols = Math.max(20, term.cols);
      const rows = Math.max(5, term.rows);
      if (notifyHost && (cols !== lastSizeRef.current.cols || rows !== lastSizeRef.current.rows)) {
        lastSizeRef.current = { cols, rows };
        callbacksRef.current.resize(terminalId, cols, rows);
      }
      return { cols, rows };
    };

    // Host `terminal/attach` flushes all already-captured `emitQueue` frames onto the ordered MessagePort BEFORE
    // returning `snapshot`, so discard pre-attach frames and stream only post-snapshot frames.
    let attached = false;
    const unsubscribeData = dataBus.subscribe(terminalId, (chunk) => {
      if (disposed || !attached) return;
      term.write(chunk);
    });

    const initialSize = syncSize(false);
    if (initialSize !== null) {
      lastSizeRef.current = initialSize;
    }

    void callbacksRef.current
      .attach(terminalId, initialSize?.cols, initialSize?.rows)
      .then(({ snapshot }) => {
        if (disposed) return;
        if (snapshot !== "") term.write(snapshot);
        attached = true;
      })
      .catch((error: unknown) => {
        if (disposed) return;
        attached = true;
        const message = error instanceof Error && error.message !== "" ? error.message : String(error);
        term.writeln(`\r\n\x1b[31m[attach failed] ${message}\x1b[0m`);
      });

    // Debounce ResizeObserver past 150ms drawer transitions to prevent repeated ConPTY/pwsh redraw flicker.
    let resizeTimer: ReturnType<typeof setTimeout> | null = null;
    const scheduleSync = (delayMs = 180): void => {
      if (resizeTimer !== null) clearTimeout(resizeTimer);
      resizeTimer = setTimeout(() => {
        resizeTimer = null;
        if (!disposed) syncSize(true);
      }, delayMs);
    };
    const resizeObserver = new ResizeObserver(() => scheduleSync(180));
    resizeObserver.observe(container);

    // Re-measure cell metrics once webfonts (Geist Mono Variable) finish loading.
    void document.fonts?.ready.then(() => {
      if (!disposed) scheduleSync(30);
    });

    // Keep xterm color theme synchronized with Light <-> Dark and font switches with zero remount.
    const themeObserver = new MutationObserver(() => {
      term.options.theme = readXtermTheme();
      term.options.fontFamily = readMonoFontFamily();
      scheduleSync(30);
    });
    themeObserver.observe(document.documentElement, {
      attributes: true,
      attributeFilter: ["class", "style", "data-base-color"],
    });

    return () => {
      disposed = true;
      if (resizeTimer !== null) clearTimeout(resizeTimer);
      reducedMq?.removeEventListener("change", onMotionChange);
      container.removeEventListener("contextmenu", onContextMenu);
      resizeObserver.disconnect();
      themeObserver.disconnect();
      unsubscribeData();
      onDataDisposable.dispose();
      term.dispose();
      termRef.current = null;
      fitRef.current = null;
    };
  }, [terminalId, dataBus]);

  // Refit (deduplicated against lastCols/lastRows) & focus cleanly whenever tab becomes visible.
  useEffect(() => {
    if (!active) return;
    const container = containerRef.current;
    const term = termRef.current;
    const fit = fitRef.current;
    if (container === null || term === null || fit === null) return;
    const id = requestAnimationFrame(() => {
      if (container.clientWidth > 0 && container.clientHeight > 0) {
        try {
          fit.fit();
          const cols = Math.max(20, term.cols);
          const rows = Math.max(5, term.rows);
          if (cols !== lastSizeRef.current.cols || rows !== lastSizeRef.current.rows) {
            lastSizeRef.current = { cols, rows };
            callbacksRef.current.resize(terminalId, cols, rows);
          }
        } catch {
          // Ignore transient layout error.
        }
      }
      // A restored dock or a late PTY attachment can coincide with a draft edit.
      const current = document.activeElement;
      if (
        container.clientWidth > 0 &&
        container.clientHeight > 0 &&
        !(
          current instanceof HTMLInputElement ||
          current instanceof HTMLTextAreaElement ||
          (current instanceof HTMLElement && current.isContentEditable)
        )
      ) {
        term.focus();
      }
    });
    return () => cancelAnimationFrame(id);
  }, [active, terminalId]);

  return (
    <div
      ref={containerRef}
      data-slot="xterm-surface"
      data-terminal-id={terminalId}
      className="size-full overflow-hidden px-3 py-2"
    />
  );
}
