// An assistant message: its thinking and text blocks in order, and the alert of a failed request below them.

import { Alert, AlertDescription } from "@sokami/ui-desktop/components/alert";
import { Button } from "@sokami/ui-desktop/components/button";
import { Message, MessageContent } from "@sokami/ui-desktop/components/message";
import { Trace } from "@sokami/ui-desktop/components/trace";
import { Details } from "@sokami/ui-desktop/composed/details";
import { CircleAlert } from "lucide-react";
import { useEffect, useLayoutEffect, useRef, useState } from "react";
import type { AssistantItemProps } from "../entries.ts";
import { failureNotice } from "../errors.ts";
import { firstVisibleTextIndex, isVisibleTextBlock, isVisibleThinkingBlock } from "../trace-grouping.ts";
import { thinkingInProgress } from "../turn-view.ts";
import { EMPTY_SESSION, thinkingKey } from "../view-store.ts";
import { watchVisibleReply } from "../visible-reply.ts";
import { Markdown } from "./markdown.tsx";
import { ThinkingBlock } from "./thinking-block.tsx";
import { useTurnCitations } from "./turn-sources.tsx";

const MAX_ANIMATED_MESSAGE_IDS = 500;
const animatedMessageIds = new Set<string>();

function rememberAnimatedMessage(id: string): void {
  if (animatedMessageIds.has(id)) return;
  if (animatedMessageIds.size >= MAX_ANIMATED_MESSAGE_IDS) {
    const oldest = animatedMessageIds.values().next().value;
    if (oldest !== undefined) animatedMessageIds.delete(oldest);
  }
  animatedMessageIds.add(id);
}

/** No bubble: the message stands on the background of the main area, as wide as the content column. */
export function AssistantMessage(props: AssistantItemProps) {
  const { sessionId, item, turn, streaming, showTraceIcons, renderMode = "all", t, useStore, actions } = props;
  const connected = props.useConnection((connection) => connection.state === "connected");
  const [compacting, setCompacting] = useState(false);
  const [shouldAnimateEnter, setShouldAnimateEnter] = useState(
    () => streaming && connected && !animatedMessageIds.has(item.id),
  );
  useEffect(() => {
    if (!shouldAnimateEnter) return;
    rememberAnimatedMessage(item.id);
    // Fallback timer clears the attribute even under `prefers-reduced-motion` when `animationend` may be skipped.
    const timer = setTimeout(() => setShouldAnimateEnter(false), 260);
    return () => clearTimeout(timer);
  }, [shouldAnimateEnter, item.id]);
  const canOpenModelSettings = props.useModelSettingsCommand((command) => command.registered);
  const canOpenNew = props.useNewCommand((command) => command.registered);
  const canOpenArtifact = props.useOpenArtifactCommand((command) => command.registered);
  const canOpenInBrowser = props.useOpenInBrowserCommand((command) => command.registered);
  const thinkingDisplay = props.useThinkingDisplay() ?? "preview";
  const citations = useTurnCitations();
  // The list keeps its reference until a block of this session is opened or closed.
  const openThinking = useStore((state) => state.sessions[sessionId]?.thinking ?? EMPTY_SESSION.thinking);
  const closedThinking = useStore((state) => state.sessions[sessionId]?.thinkingClosed ?? EMPTY_SESSION.thinkingClosed);
  const detailsOpen = useStore((state) => state.sessions[sessionId]?.details[item.id]);
  const content = useRef<HTMLDivElement>(null);
  const hasBody =
    turn.last &&
    renderMode !== "leadingThinkingOnly" &&
    item.type === "assistantMessage" &&
    item.blocks.some((block) => block.type === "text" && block.text.trim().length > 0);
  const observe = props.observeReply;
  useLayoutEffect(() => {
    if (!hasBody || !content.current) return;
    const observation = observe(sessionId, turn.id);
    if (observation) return watchVisibleReply(content.current, observation);
  }, [observe, sessionId, turn.id, hasBody]);
  if (item.type !== "assistantMessage") return null;
  const notice = failureNotice(item);
  const firstTextIndex = firstVisibleTextIndex(item);

  const renderThinkingBlock = (
    block: Extract<(typeof item.blocks)[number], { type: "thinking" }>,
    index: number,
    wrapInTrace: boolean,
  ) => {
    const key = thinkingKey(item.id, index);
    const userOverride = openThinking.includes(key) ? true : closedThinking.includes(key) ? false : undefined;
    const thinkingProps = {
      block,
      inProgress: thinkingInProgress(item, block),
      connected,
      displayMode: thinkingDisplay,
      showIcons: showTraceIcons,
      userOverride,
      t,
      formatDuration: props.formatDuration,
      onOpenChange: (open: boolean) => actions.setThinkingOpen(sessionId, item.id, index, open),
      onOpenExternal: props.onOpenExternal,
      onCopy: props.onCopy,
    };
    return wrapInTrace ? (
      <Trace key={key}>
        <ThinkingBlock {...thinkingProps} />
      </Trace>
    ) : (
      <ThinkingBlock key={key} {...thinkingProps} />
    );
  };

  // Leading thinking slice pulled into the preceding `<Trace>` fold (matches sibling trace rows with no extra nesting).
  if (renderMode === "leadingThinkingOnly") {
    const limit = firstTextIndex === -1 ? item.blocks.length : firstTextIndex;
    return (
      <>
        {item.blocks.map((block, index) =>
          index < limit && block?.type === "thinking" ? renderThinkingBlock(block, index, false) : null,
        )}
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
        {item.blocks.map((block, index) =>
          block?.type === "thinking" ? renderThinkingBlock(block, index, false) : null,
        )}
      </>
    );
  }

  // A retried turn is history: its alert says what happened and offers nothing.
  const action = turn.superseded ? null : (notice?.action ?? null);

  return (
    <Message
      align="start"
      data-message-enter={shouldAnimateEnter ? "true" : undefined}
      onAnimationEnd={(event) => {
        if (event.animationName === "sokami-message-enter") {
          setShouldAnimateEnter(false);
        }
      }}
    >
      <MessageContent ref={content} className="gap-4">
        {item.blocks.map((block, index) => {
          if (index < startIndex || block === undefined) return null;
          // Blocks only ever get appended: the index is the block's identity.
          if (block.type === "thinking") return renderThinkingBlock(block, index, true);
          if (block.type === "toolCall") return null;
          return (
            <Markdown
              key={thinkingKey(item.id, index)}
              className="sokami-reply-text"
              text={block.text}
              // The caret follows the text that is arriving, and only while the connection can bring more.
              streaming={streaming && connected && index === item.blocks.length - 1}
              t={t}
              {...(citations.size > 0 ? { citations } : {})}
              onOpenExternal={props.onOpenExternal}
              {...(canOpenInBrowser ? { onOpenInBrowser: props.onOpenInBrowser } : {})}
              {...(canOpenArtifact ? { onOpenArtifact: props.onOpenArtifact } : {})}
              onDownloadArtifact={props.onDownloadArtifact}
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
              {action === "compactOrNewSession" ? (
                <div className="flex flex-wrap items-center gap-2">
                  {props.onCompactSession !== undefined ? (
                    <Button
                      variant="secondary"
                      size="sm"
                      disabled={!connected || compacting}
                      onClick={() => {
                        if (props.onCompactSession === undefined || compacting) return;
                        setCompacting(true);
                        void props.onCompactSession(sessionId).finally(() => setCompacting(false));
                      }}
                    >
                      {t("conversation.error.compactSession")}
                    </Button>
                  ) : null}
                  {canOpenNew ? (
                    <Button variant="outline" size="sm" onClick={props.onNewSession}>
                      {t("conversation.error.newSession")}
                    </Button>
                  ) : null}
                </div>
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
