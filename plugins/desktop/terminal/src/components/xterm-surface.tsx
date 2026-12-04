// Lazy-loaded xterm.js surface: snapshot reattach, FitAddon ResizeObserver, clickable URLs, Light/Dark sync.

import type { TerminalId } from "@sokami/contracts";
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

function readXtermTheme(): ITheme {
  const dark = typeof document !== "undefined" && document.documentElement.classList.contains("dark");
  if (dark) {
    return {
      background: "#0a0a0a",
      foreground: "#fafafa",
      cursor: "#fafafa",
      cursorAccent: "#0a0a0a",
      selectionBackground: "rgba(122, 183, 255, 0.28)",
      black: "#171717",
      red: "#ff6568",
      green: "#73bd8b",
      yellow: "#d7b07a",
      blue: "#7ab7ff",
      magenta: "#d2a8ff",
      cyan: "#76d7ea",
      white: "#e5e5e5",
      brightBlack: "#737373",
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
    background: "#ffffff",
    foreground: "#0a0a0a",
    cursor: "#171717",
    cursorAccent: "#ffffff",
    selectionBackground: "rgba(11, 98, 214, 0.2)",
    black: "#171717",
    red: "#cf222e",
    green: "#1a7f3c",
    yellow: "#8a5a00",
    blue: "#0b62d6",
    magenta: "#8250df",
    cyan: "#1b7c83",
    white: "#d4d4d4",
    brightBlack: "#737373",
    brightRed: "#e40014",
    brightGreen: "#2da44e",
    brightYellow: "#9a6700",
    brightBlue: "#218bff",
    brightMagenta: "#a475f9",
    brightCyan: "#3192aa",
    brightWhite: "#fafafa",
  };
}

function readMonoFontFamily(): string {
  if (typeof document === "undefined") return "monospace";
  const value = getComputedStyle(document.documentElement).getPropertyValue("--font-mono").trim();
  return value || '"Geist Mono Variable", "Cascadia Mono", Consolas, monospace';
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
  const callbacksRef = useRef({ attach, write, resize, openExternal });
  callbacksRef.current = { attach, write, resize, openExternal };

  useEffect(() => {
    const container = containerRef.current;
    if (container === null) return;

    const term = new Terminal({
      fontFamily: readMonoFontFamily(),
      fontSize: 13,
      lineHeight: 1.35,
      cursorBlink: true,
      scrollback: 2000,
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
            if (text !== "") callbacksRef.current.write(terminalId, text);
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
          if (text !== "") callbacksRef.current.write(terminalId, text);
        })
        .catch(() => {});
    };
    container.addEventListener("contextmenu", onContextMenu);

    const onDataDisposable = term.onData((data) => {
      callbacksRef.current.write(terminalId, data);
    });

    // Safe fit helper: returns `null` when hidden (`0x0`) so background PTYs are never squashed to `80x24`.
    let lastCols = 0;
    let lastRows = 0;
    const syncSize = (notifyHost: boolean): { cols: number; rows: number } | null => {
      if (container.clientWidth === 0 || container.clientHeight === 0) return null;
      try {
        fitAddon.fit();
      } catch {
        return null;
      }
      const cols = Math.max(20, term.cols);
      const rows = Math.max(5, term.rows);
      if (notifyHost && (cols !== lastCols || rows !== lastRows)) {
        lastCols = cols;
        lastRows = rows;
        callbacksRef.current.resize(terminalId, cols, rows);
      }
      return { cols, rows };
    };

    // Host `terminal/attach` flushes all already-captured `emitQueue` frames onto the ordered MessagePort BEFORE
    // returning `snapshot`, so any `terminal/data` arriving prior to the attach response is ALREADY inside `snapshot`.
    // Discard pre-attach frames and stream only post-snapshot frames to guarantee zero duplicates and zero drops.
    let attached = false;
    let disposed = false;
    const unsubscribeData = dataBus.subscribe(terminalId, (chunk) => {
      if (disposed || !attached) return;
      term.write(chunk);
    });

    const initialSize = syncSize(false);
    if (initialSize !== null) {
      lastCols = initialSize.cols;
      lastRows = initialSize.rows;
    }

    void callbacksRef.current
      .attach(terminalId, initialSize?.cols, initialSize?.rows)
      .then(({ snapshot }) => {
        if (disposed) return;
        if (snapshot !== "") term.write(snapshot);
        attached = true;
      })
      .catch(() => {
        attached = true;
      });

    // Debounced ResizeObserver + drawer transitionend refit syncs cols/rows cleanly with Host ConPTY.
    let resizeTimer: ReturnType<typeof setTimeout> | null = null;
    const scheduleSync = (): void => {
      if (resizeTimer !== null) clearTimeout(resizeTimer);
      resizeTimer = setTimeout(() => {
        resizeTimer = null;
        syncSize(true);
      }, 60);
    };
    const resizeObserver = new ResizeObserver(scheduleSync);
    resizeObserver.observe(container);
    const drawerHost = container.closest("aside, [id]") ?? null;
    const onTransitionEnd = (event: Event): void => {
      if (event instanceof TransitionEvent && (event.propertyName === "height" || event.propertyName === "width")) {
        scheduleSync();
      }
    };
    drawerHost?.addEventListener("transitionend", onTransitionEnd);

    // Keep xterm color theme synchronized with Light <-> Dark switches with zero remount!
    const themeObserver = new MutationObserver(() => {
      term.options.theme = readXtermTheme();
      term.options.fontFamily = readMonoFontFamily();
    });
    themeObserver.observe(document.documentElement, {
      attributes: true,
      attributeFilter: ["class", "style"],
    });

    return () => {
      disposed = true;
      if (resizeTimer !== null) clearTimeout(resizeTimer);
      container.removeEventListener("contextmenu", onContextMenu);
      drawerHost?.removeEventListener("transitionend", onTransitionEnd);
      resizeObserver.disconnect();
      themeObserver.disconnect();
      unsubscribeData();
      onDataDisposable.dispose();
      term.dispose();
      termRef.current = null;
      fitRef.current = null;
    };
  }, [terminalId, dataBus]);

  // Refit & focus cleanly whenever tab becomes visible.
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
          callbacksRef.current.resize(terminalId, Math.max(20, term.cols), Math.max(5, term.rows));
        } catch {
          // Ignore transient layout error.
        }
      }
      term.focus();
    });
    return () => cancelAnimationFrame(id);
  }, [active, terminalId]);

  return (
    <div
      ref={containerRef}
      data-slot="xterm-surface"
      data-terminal-id={terminalId}
      className="size-full overflow-hidden p-1.5"
    />
  );
}
