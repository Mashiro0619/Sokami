// A user message: shadcn Message + Bubble on the right, folded after twelve lines, with its time, "copy" and
// "rewrite and resend" below it.

import { Bubble, BubbleContent } from "@sokami/ui-desktop/components/bubble";
import { Button } from "@sokami/ui-desktop/components/button";
import {
  ContextMenu,
  ContextMenuContent,
  ContextMenuItem,
  ContextMenuTrigger,
} from "@sokami/ui-desktop/components/context-menu";
import { Message, MessageContent } from "@sokami/ui-desktop/components/message";
import { Spinner } from "@sokami/ui-desktop/components/spinner";
import { Tooltip, TooltipContent, TooltipTrigger } from "@sokami/ui-desktop/components/tooltip";
import { Details } from "@sokami/ui-desktop/composed/details";
import { RowError } from "@sokami/ui-desktop/composed/row-error";
import { useLasting } from "@sokami/ui-desktop/hooks/use-lasting";
import { cn } from "@sokami/ui-desktop/lib/utils";
import { PencilLine } from "lucide-react";
import { useLayoutEffect, useRef, useState } from "react";
import type { UserItemProps } from "../entries.ts";
import { rewriteAction } from "../turn-view.ts";
import { CopyButton } from "./copy-button.tsx";
import { useStayInPlace } from "./stay-in-place.ts";

/** Twelve lines of the bubble's 26px line height. */
const FOLDED_HEIGHT = 312;

/** Plain text: line breaks and spaces are kept, nothing is rendered as Markdown. */
export function UserMessage({
  sessionId,
  item,
  turn,
  t,
  useStore,
  useConnection,
  actions,
  formatRelativeTime,
  onCopy,
  onRewrite,
}: UserItemProps) {
  const open = useStore((state) => state.sessions[sessionId]?.userMessages.includes(item.id) ?? false);
  const fork = useStore((state) => state.sessions[sessionId]?.fork ?? null);
  const connected = useConnection((connection) => connection.state === "connected");
  const rewrite = rewriteAction(fork, turn.id, connected);
  // A request that answers at once shows no progress.
  const rewriteSlow = useLasting(rewrite.pending);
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
  const rewriteLabel = t("conversation.user.rewrite");

  return (
    <Message align="end" className="group/user">
      <MessageContent className="relative items-end">
        <Bubble variant="card" align="end">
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
              render={
                <BubbleContent
                  tabIndex={0}
                  className="outline-none select-text focus-visible:ring-2 focus-visible:ring-ring"
                />
              }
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
              <ContextMenuItem onClick={() => void onCopy(item.text)}>
                {t("conversation.user.copyMessage")}
              </ContextMenuItem>
              <ContextMenuItem disabled={rewrite.disabled} onClick={() => onRewrite(sessionId, turn.id)}>
                {rewriteLabel}
              </ContextMenuItem>
            </ContextMenuContent>
          </ContextMenu>
        </Bubble>
        {rewrite.error === null ? null : (
          <div className="flex max-w-[80%] flex-col items-end">
            <RowError className="mt-0">{t(rewrite.error.message)}</RowError>
            {rewrite.error.details === null ? null : <Details className="mt-1" text={rewrite.error.details} />}
          </div>
        )}
        {/* Laid over the gap below the bubble, so that showing it moves nothing. It stays while its request runs. */}
        <div
          className={cn(
            "absolute top-full right-0 z-10 flex h-6 items-center gap-1 text-xs text-muted-foreground",
            !rewrite.pending && "opacity-0 group-focus-within/user:opacity-100 group-hover/user:opacity-100",
          )}
        >
          <time dateTime={new Date(item.startedAt).toISOString()}>{formatRelativeTime(item.startedAt)}</time>
          <CopyButton label={t("conversation.user.copy")} variant="icon" onCopy={() => onCopy(item.text)} />
          <Tooltip>
            <TooltipTrigger
              render={
                <Button
                  variant="ghost"
                  size="icon-xs"
                  aria-label={rewriteLabel}
                  disabled={rewrite.disabled}
                  // The focus stays on the button while its request runs.
                  focusableWhenDisabled={rewrite.pending}
                />
              }
              onClick={() => onRewrite(sessionId, turn.id)}
            >
              {rewriteSlow ? <Spinner className="size-3" /> : <PencilLine />}
            </TooltipTrigger>
            <TooltipContent>{rewriteLabel}</TooltipContent>
          </Tooltip>
        </div>
      </MessageContent>
    </Message>
  );
}
