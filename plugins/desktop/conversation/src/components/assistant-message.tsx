// An assistant message: its thinking and text blocks in order, and the alert of a failed request below them.

import { Alert, AlertDescription } from "@sokami/ui-desktop/components/alert";
import { Button } from "@sokami/ui-desktop/components/button";
import { Message, MessageContent } from "@sokami/ui-desktop/components/message";
import { Trace } from "@sokami/ui-desktop/components/trace";
import { Details } from "@sokami/ui-desktop/composed/details";
import { CircleAlert } from "lucide-react";
import type { AssistantItemProps } from "../entries.ts";
import { failureNotice } from "../errors.ts";
import { firstVisibleTextIndex, isVisibleTextBlock, isVisibleThinkingBlock } from "../trace-grouping.ts";
import { thinkingInProgress } from "../turn-view.ts";
import { EMPTY_SESSION, thinkingKey } from "../view-store.ts";
import { Markdown } from "./markdown.tsx";
import { ThinkingBlock } from "./thinking-block.tsx";

/** No bubble: the message stands on the background of the main area, as wide as the content column. */
export function AssistantMessage(props: AssistantItemProps) {
  const { sessionId, item, turn, streaming, showTraceIcons, renderMode = "all", t, useStore, actions } = props;
  const connected = props.useConnection((connection) => connection.state === "connected");
  const canOpenModelSettings = props.useModelSettingsCommand((command) => command.registered);
  const canOpenNew = props.useNewCommand((command) => command.registered);
  const thinkingDisplay = props.useThinkingDisplay() ?? "preview";
  // The list keeps its reference until a block of this session is opened or closed.
  const openThinking = useStore((state) => state.sessions[sessionId]?.thinking ?? EMPTY_SESSION.thinking);
  const closedThinking = useStore((state) => state.sessions[sessionId]?.thinkingClosed ?? EMPTY_SESSION.thinkingClosed);
  const detailsOpen = useStore((state) => state.sessions[sessionId]?.details[item.id]);
  if (item.type !== "assistantMessage") return null;
  const notice = failureNotice(item);
  const firstTextIndex = firstVisibleTextIndex(item);

  // Leading thinking slice pulled into the preceding `<Trace>` fold (matches sibling trace rows with no extra nesting).
  if (renderMode === "leadingThinkingOnly") {
    const limit = firstTextIndex === -1 ? item.blocks.length : firstTextIndex;
    return (
      <>
        {item.blocks.map((block, index) => {
          if (index >= limit || block === undefined || block.type !== "thinking") return null;
          const key = thinkingKey(item.id, index);
          const userOverride = openThinking.includes(key) ? true : closedThinking.includes(key) ? false : undefined;
          return (
            <ThinkingBlock
              key={key}
              block={block}
              inProgress={thinkingInProgress(item, block)}
              connected={connected}
              displayMode={thinkingDisplay}
              showIcons={showTraceIcons}
              userOverride={userOverride}
              t={t}
              formatDuration={props.formatDuration}
              onOpenChange={(open) => actions.setThinkingOpen(sessionId, item.id, index, open)}
              onOpenExternal={props.onOpenExternal}
              onCopy={props.onCopy}
            />
          );
        })}
      </>
    );
  }

  const startIndex = renderMode === "withoutLeadingThinking" && firstTextIndex !== -1 ? firstTextIndex : 0;
  const hasVisibleBlock = item.blocks.some(
    (block, index) =>
      index >= startIndex && (isVisibleThinkingBlock(item, block) || isVisibleTextBlock(item, block, index)),
  );
  if (!hasVisibleBlock && notice === null) return null;

  // Thinking-only assistant items sit directly inside `Turn`'s unified `<Trace>` container:
  // avoid extra `<Message><MessageContent><Trace>` nesting so vertical rhythm matches sibling tool rows.
  const isThinkingOnly =
    renderMode === "all" &&
    notice === null &&
    !item.blocks.some((block, index) => isVisibleTextBlock(item, block, index));
  if (isThinkingOnly) {
    return (
      <>
        {item.blocks.map((block, index) => {
          if (block === undefined || block.type !== "thinking") return null;
          const key = thinkingKey(item.id, index);
          const userOverride = openThinking.includes(key) ? true : closedThinking.includes(key) ? false : undefined;
          return (
            <ThinkingBlock
              key={key}
              block={block}
              inProgress={thinkingInProgress(item, block)}
              connected={connected}
              displayMode={thinkingDisplay}
              showIcons={showTraceIcons}
              userOverride={userOverride}
              t={t}
              formatDuration={props.formatDuration}
              onOpenChange={(open) => actions.setThinkingOpen(sessionId, item.id, index, open)}
              onOpenExternal={props.onOpenExternal}
              onCopy={props.onCopy}
            />
          );
        })}
      </>
    );
  }

  // A retried turn is history: its alert says what happened and offers nothing.
  const action = turn.superseded ? null : (notice?.action ?? null);

  return (
    <Message align="start">
      <MessageContent className="gap-4">
        {item.blocks.map((block, index) => {
          if (index < startIndex || block === undefined) return null;
          // Blocks only ever get appended: the index is the block's identity.
          const key = thinkingKey(item.id, index);
          if (block.type === "thinking") {
            const userOverride = openThinking.includes(key) ? true : closedThinking.includes(key) ? false : undefined;
            return (
              <Trace key={key}>
                <ThinkingBlock
                  block={block}
                  inProgress={thinkingInProgress(item, block)}
                  connected={connected}
                  displayMode={thinkingDisplay}
                  showIcons={showTraceIcons}
                  userOverride={userOverride}
                  t={t}
                  formatDuration={props.formatDuration}
                  onOpenChange={(open) => actions.setThinkingOpen(sessionId, item.id, index, open)}
                  onOpenExternal={props.onOpenExternal}
                  onCopy={props.onCopy}
                />
              </Trace>
            );
          }
          if (block.type === "toolCall") {
            return null;
          }
          return (
            <Markdown
              key={key}
              text={block.text}
              // The caret follows the text that is arriving, and only while the connection can bring more.
              streaming={streaming && connected && index === item.blocks.length - 1}
              t={t}
              onOpenExternal={props.onOpenExternal}
              onCopy={props.onCopy}
            />
          );
        })}
        {notice === null ? null : (
          <Alert variant="destructive">
            <CircleAlert aria-hidden="true" />
            <AlertDescription className="flex flex-col items-start gap-2">
              <span>{t(notice.message, notice.params)}</span>
              {action === "openModelSettings" && canOpenModelSettings ? (
                <Button variant="outline" size="sm" onClick={() => props.onOpenModelSettings(item.request.provider.id)}>
                  {t("conversation.error.openModelSettings")}
                </Button>
              ) : null}
              {action === "newSession" && canOpenNew ? (
                <Button variant="outline" size="sm" onClick={props.onNewSession}>
                  {t("conversation.error.newSession")}
                </Button>
              ) : null}
              {notice.details === null ? null : (
                <Details
                  className="w-full"
                  text={notice.details}
                  defaultOpen={detailsOpen ?? notice.detailsOpen}
                  onOpenChange={(open) => actions.setDetailsOpen(sessionId, item.id, open)}
                />
              )}
            </AlertDescription>
          </Alert>
        )}
      </MessageContent>
    </Message>
  );
}
