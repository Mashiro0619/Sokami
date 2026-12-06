import { memo, useEffect, useMemo, useRef } from "react";
import { renderSafeMarkdown } from "../markdown.ts";

interface MarkdownViewProps {
  readonly content: string;
  readonly copyLabel: string;
  readonly copiedLabel: string;
}

async function copyTextWithFallback(text: string): Promise<boolean> {
  if (typeof navigator !== "undefined" && navigator.clipboard?.writeText !== undefined) {
    try {
      await navigator.clipboard.writeText(text);
      return true;
    } catch {
      // Fall through to legacy textarea copy (needed on plain HTTP LAN origins).
    }
  }
  if (typeof document === "undefined") return false;
  const ta = document.createElement("textarea");
  ta.value = text;
  ta.setAttribute("readonly", "");
  ta.style.position = "fixed";
  ta.style.opacity = "0";
  ta.style.pointerEvents = "none";
  document.body.appendChild(ta);
  ta.select();
  try {
    return document.execCommand("copy");
  } catch {
    return false;
  } finally {
    ta.remove();
  }
}

export const MarkdownView = memo(function MarkdownView({ content, copyLabel, copiedLabel }: MarkdownViewProps) {
  const html = useMemo(() => renderSafeMarkdown(content, copyLabel), [content, copyLabel]);
  const containerRef = useRef<HTMLDivElement | null>(null);

  useEffect(() => {
    const el = containerRef.current;
    if (el === null) return;
    let alive = true;
    const timers = new Map<HTMLButtonElement, ReturnType<typeof setTimeout>>();

    const onClick = (event: Event): void => {
      const target = event.target;
      if (!(target instanceof HTMLElement)) return;
      const btn = target.closest<HTMLButtonElement>("button[data-copy-btn]");
      if (btn === null) return;
      const codeEl = btn.closest(".sw-code-wrap")?.querySelector("code.sw-code-block");
      const rawText = codeEl?.textContent ?? "";
      void copyTextWithFallback(rawText).then((ok) => {
        if (!alive || !ok || !btn.isConnected) return;
        const prev = timers.get(btn);
        if (prev !== undefined) clearTimeout(prev);
        btn.textContent = copiedLabel;
        const timer = setTimeout(() => {
          timers.delete(btn);
          if (alive && btn.isConnected) {
            btn.textContent = copyLabel;
          }
        }, 1400);
        timers.set(btn, timer);
      });
    };

    el.addEventListener("click", onClick);
    return () => {
      alive = false;
      el.removeEventListener("click", onClick);
      for (const timer of timers.values()) clearTimeout(timer);
      timers.clear();
    };
  }, [copyLabel, copiedLabel]);

  return (
    // biome-ignore lint/security/noDangerouslySetInnerHtml: HTML is strictly sanitized via namespace-aware allowlist in `renderSafeMarkdown`.
    <div ref={containerRef} className="typeset sw-md" dangerouslySetInnerHTML={{ __html: html }} />
  );
});
