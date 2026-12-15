// Lazy-loaded xterm.js surface: CSS-token theme sync, reduced-motion cursor blink,
// debounced deduplicated FitAddon ResizeObserver, CJK font fallback, snapshot reattach, and clickable URLs.

import type { TerminalId } from "@sokami/contracts";
import type { Translate } from "@sokami/desktop-i18n";
import { Alert, AlertDescription } from "@sokami/ui-desktop/components/alert";
import { Button } from "@sokami/ui-desktop/components/button";
import { toast } from "@sokami/ui-desktop/components/sonner";
import { Details } from "@sokami/ui-desktop/composed/details";
import { macKeyboard, primaryModifier } from "@sokami/ui-desktop/lib/keyboard";
import { prefersReducedMotion } from "@sokami/ui-desktop/lib/motion";
import { FitAddon } from "@xterm/addon-fit";
import { WebLinksAddon } from "@xterm/addon-web-links";
import { type ITheme, Terminal } from "@xterm/xterm";
import "@xterm/xterm/css/xterm.css";
import { useEffect, useRef, useState, useSyncExternalStore } from "react";
import type { TerminalDataBus } from "../store.ts";
import { createTerminalStream, terminalSize } from "../stream.ts";

export interface XtermSurfaceProps {
  readonly terminalId: TerminalId;
  readonly running: boolean;
  readonly t: Translate;
  onClose(): void;
  readonly dataBus: TerminalDataBus;
  attach(terminalId: TerminalId, cols?: number, rows?: number): Promise<{ snapshot: string; seq: number }>;
  detach(terminalId: TerminalId): void;
  write(terminalId: TerminalId, data: string): Promise<void>;
  resize(terminalId: TerminalId, cols: number, rows: number): Promise<void>;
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

function watchVisibility(onChange: () => void) {
  document.addEventListener("visibilitychange", onChange);
  return () => document.removeEventListener("visibilitychange", onChange);
}

export default function XtermSurface({
  terminalId,
  running,
  onClose,
  t,
  detach,
  dataBus,
  attach,
  write,
  resize,
  openExternal,
}: XtermSurfaceProps) {
  const containerRef = useRef<HTMLDivElement>(null);
  const termRef = useRef<Terminal | null>(null);
  const visible = useSyncExternalStore(watchVisibility, () => !document.hidden);
  const [failure, setFailure] = useState<{
    message: "terminal.failed" | "terminal.resizeFailed" | "terminal.writeFailed" | "terminal.gap";
    details: string | null;
  } | null>(null);
  const callbacksRef = useRef({ attach, detach, write, resize, openExternal, t, running });
  callbacksRef.current = { attach, detach, write, resize, openExternal, t, running };

  useEffect(() => {
    if (!running && termRef.current !== null) termRef.current.options.disableStdin = true;
  }, [running]);

  useEffect(() => {
    const container = containerRef.current;
    if (container === null || !visible || failure !== null) return;

    const term = new Terminal({
      disableStdin: true,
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
    let disposed = false;
    let attached = false;
    let lastSize: { cols: number; rows: number } | null = null;
    function fail(message: NonNullable<typeof failure>["message"], error?: unknown) {
      if (disposed) return;
      attached = false;
      term.options.disableStdin = true;
      const details = error === undefined ? null : error instanceof Error ? error.message : String(error);
      setFailure((previous) => previous ?? { message, details });
    }
    function clipboardFailed() {
      toast.error(callbacksRef.current.t("terminal.clipboardFailed"));
    }
    const copy = (text: string) => {
      void navigator.clipboard.writeText(text).then(() => {
        if (!disposed && term.getSelection() === text) term.clearSelection();
      }, clipboardFailed);
    };

    // Synchronize cursorBlink when OS reduced-motion setting changes live.
    const reducedMq =
      typeof window !== "undefined" && typeof window.matchMedia === "function"
        ? window.matchMedia("(prefers-reduced-motion: reduce)")
        : null;
    const onMotionChange = (): void => {
      if (!disposed) term.options.cursorBlink = !(reducedMq?.matches ?? false);
    };
    reducedMq?.addEventListener("change", onMotionChange);

    // On macOS, leave physical Control to the PTY, including SIGINT.
    term.attachCustomKeyEventHandler((event) => {
      if (event.type !== "keydown") return true;
      if (!primaryModifier(event) || event.altKey) return true;
      if (!event.shiftKey && (event.code === "Backquote" || event.key === "`")) {
        return false;
      }
      if (!event.shiftKey && event.key.toLowerCase() === "c") {
        if (term.hasSelection()) {
          const sel = term.getSelection();
          if (sel !== "") {
            event.preventDefault();
            copy(sel);
            return false;
          }
        }
        return !macKeyboard;
      }
      if (event.shiftKey && event.key.toLowerCase() === "c") {
        const sel = term.getSelection();
        if (sel !== "") {
          event.preventDefault();
          copy(sel);
          return false;
        }
      }
      if ((macKeyboard || event.shiftKey) && event.key.toLowerCase() === "v") {
        event.preventDefault();
        void navigator.clipboard
          .readText()
          .then((text) => {
            if (!disposed && text !== "") term.paste(text);
          })
          .catch(clipboardFailed);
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
          copy(sel);
        }
        return;
      }
      void navigator.clipboard
        .readText()
        .then((text) => {
          if (!disposed && text !== "") term.paste(text);
        })
        .catch(clipboardFailed);
    };
    container.addEventListener("contextmenu", onContextMenu);

    const onDataDisposable = term.onData((data) => {
      if (!attached || !callbacksRef.current.running) return;
      void callbacksRef.current.write(terminalId, data).catch((error: unknown) => {
        if (disposed)
          toast.error(callbacksRef.current.t("terminal.writeFailed"), {
            description: <Details text={error instanceof Error ? error.message : String(error)} />,
          });
        else fail("terminal.writeFailed", error);
      });
    });

    const syncSize = (notify: boolean) => {
      if (container.clientWidth === 0 || container.clientHeight === 0) return;
      const dimensions = fitAddon.proposeDimensions();
      if (!dimensions || !Number.isFinite(dimensions.cols) || !Number.isFinite(dimensions.rows)) return;
      const { cols, rows } = terminalSize(dimensions.cols, dimensions.rows);
      if (cols === lastSize?.cols && rows === lastSize.rows) return;
      term.resize(cols, rows);
      lastSize = { cols, rows };
      if (notify)
        void callbacksRef.current.resize(terminalId, cols, rows).catch((error) => fail("terminal.resizeFailed", error));
    };

    let resyncing = false;
    let consecutiveGapResyncs = 0;
    const resyncOnGap = async (): Promise<void> => {
      if (disposed || resyncing) return;
      if (consecutiveGapResyncs >= 5) {
        fail("terminal.gap");
        return;
      }
      resyncing = true;
      consecutiveGapResyncs += 1;
      try {
        const { snapshot, seq } = await callbacksRef.current.attach(terminalId, lastSize?.cols, lastSize?.rows);
        if (disposed) return;
        term.reset();
        attached = true;
        stream.start(snapshot, seq);
      } catch (error) {
        fail("terminal.gap", error);
      } finally {
        resyncing = false;
      }
    };

    const stream = createTerminalStream(
      (chunk) => {
        consecutiveGapResyncs = 0;
        term.write(chunk);
      },
      () => {
        // Self-heal stream sequence gaps via fresh full snapshot attach instead of permanently failing (F-P1-47).
        void resyncOnGap();
      },
    );
    const unsubscribeData = dataBus.subscribe(terminalId, stream.receive);
    const start = async () => {
      syncSize(false);
      const { snapshot, seq } = await callbacksRef.current.attach(terminalId, lastSize?.cols, lastSize?.rows);
      if (disposed) return;
      attached = true;
      stream.start(snapshot, seq);
      if (!attached) return;
      syncSize(true);
      term.options.disableStdin = !callbacksRef.current.running;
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
    };
    void start().catch((error) => fail("terminal.failed", error));

    // Debounce ResizeObserver past 150ms drawer transitions to prevent repeated ConPTY/pwsh redraw flicker.
    let resizeTimer: ReturnType<typeof setTimeout> | null = null;
    const scheduleSync = (delayMs = 180): void => {
      if (resizeTimer !== null) clearTimeout(resizeTimer);
      resizeTimer = setTimeout(() => {
        resizeTimer = null;
        if (!disposed && attached) {
          try {
            syncSize(true);
          } catch (error) {
            fail("terminal.resizeFailed", error);
          }
        }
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
      callbacksRef.current.detach(terminalId);
      onDataDisposable.dispose();
      term.dispose();
      termRef.current = null;
    };
  }, [terminalId, dataBus, visible, failure]);

  if (failure !== null) {
    return (
      <div className="h-full overflow-y-auto p-2">
        <Alert variant="destructive" className="flex flex-wrap items-center gap-2">
          <AlertDescription className="min-w-0 flex-[1_1_15rem] break-words whitespace-pre-wrap select-text">
            {t(failure.message)}
            {failure.details ? <Details text={failure.details} /> : null}
          </AlertDescription>
          <div className="flex flex-wrap gap-2">
            <Button size="xs" onClick={() => setFailure(null)}>
              {t("terminal.retry")}
            </Button>
            <Button size="xs" variant="outline" onClick={onClose}>
              {t("terminal.closeTab")}
            </Button>
          </div>
        </Alert>
      </div>
    );
  }

  return (
    <div
      ref={containerRef}
      data-slot="xterm-surface"
      data-terminal-id={terminalId}
      className="size-full overflow-hidden px-3 py-2"
    />
  );
}
