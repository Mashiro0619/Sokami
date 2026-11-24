// A user message: a bubble on the right, folded after twelve lines, with its time and "copy" below it.

import { Button } from "@sokami/ui-desktop/components/button";
import {
  ContextMenu,
  ContextMenuContent,
  ContextMenuItem,
  ContextMenuTrigger,
} from "@sokami/ui-desktop/components/context-menu";
import { cn } from "@sokami/ui-desktop/lib/utils";
import { useLayoutEffect, useRef, useState } from "react";
import type { UserItemProps } from "../entries.ts";
import { CopyButton } from "./copy-button.tsx";
import { useStayInPlace } from "./stay-in-place.ts";

/** Twelve lines of the bubble's 26px line height. */
const FOLDED_HEIGHT = 312;

/** Plain text: line breaks and spaces are kept, nothing is rendered as Markdown. */
export function UserMessage({ sessionId, item, t, useStore, actions, formatRelativeTime, onCopy }: UserItemProps) {
  const open = useStore((state) => state.sessions[sessionId]?.userMessages.includes(item.id) ?? false);
  // Whether the text is longer than what a folded bubble shows. Measured: it depends on the width.
  const [long, setLong] = useState(false);
  const [selection, setSelection] = useState("");
  const text = useRef<HTMLDivElement>(null);
  const place = useStayInPlace<HTMLButtonElement>(open);
  useLayoutEffect(() => {
    const element = text.current;
    if (element === null) return;
    const measure = (): void => setLong(element.scrollHeight > FOLDED_HEIGHT);
    measure();
    const observer = new ResizeObserver(measure);
    observer.observe(element);
    return () => observer.disconnect();
  }, []);
  if (item.type !== "userMessage") return null;

  return (
    <div className="group/user relative flex flex-col items-end">
      <ContextMenu
        onOpenChange={(next) => {
          // What is selected inside the bubble when the menu opens is what "copy selection" copies.
          if (!next) return;
          const selected = window.getSelection();
          const inside =
            selected !== null && text.current?.contains(selected.anchorNode) === true ? selected.toString() : "";
          setSelection(inside);
        }}
      >
        <ContextMenuTrigger
          // biome-ignore lint/a11y/noNoninteractiveTabindex: the bubble takes the focus so that its time and "copy" show for the keyboard too.
          render={<div tabIndex={0} />}
          className="max-w-[80%] rounded-xl bg-card px-3.5 py-2.5 outline-none select-text focus-visible:ring-2 focus-visible:ring-ring"
        >
          <div
            ref={text}
            className={cn(
              "text-prose wrap-anywhere whitespace-pre-wrap",
              long && !open && "max-h-[312px] overflow-hidden",
            )}
          >
            {item.text}
          </div>
          {long ? (
            <Button
              ref={place.ref}
              variant="link"
              size="xs"
              className="mt-1 -ml-2"
              aria-expanded={open}
              onClick={() => {
                place.mark();
                actions.setUserMessageOpen(sessionId, item.id, !open);
              }}
            >
              {open ? t("conversation.user.collapse") : t("conversation.user.expand")}
            </Button>
          ) : null}
        </ContextMenuTrigger>
        <ContextMenuContent className="w-auto min-w-44">
          {selection === "" ? null : (
            <ContextMenuItem onClick={() => void onCopy(selection)}>
              {t("conversation.user.copySelection")}
            </ContextMenuItem>
          )}
          <ContextMenuItem onClick={() => void onCopy(item.text)}>{t("conversation.user.copyMessage")}</ContextMenuItem>
        </ContextMenuContent>
      </ContextMenu>
      {/* Laid over the gap below the bubble, so that showing it moves nothing. */}
      <div className="absolute top-full right-0 z-10 flex h-6 items-center gap-1 text-xs text-muted-foreground opacity-0 group-focus-within/user:opacity-100 group-hover/user:opacity-100">
        <time dateTime={new Date(item.startedAt).toISOString()}>{formatRelativeTime(item.startedAt)}</time>
        <CopyButton label={t("conversation.user.copy")} variant="icon" onCopy={() => onCopy(item.text)} />
      </div>
    </div>
  );
}
