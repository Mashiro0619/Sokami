import type { ResourceId } from "@sokami/contracts";
import type { ExecutorActivityStatus, Item, PlanProposalStatus, ToolCallItem } from "@sokami/host-sessions/protocol";
import {
  AlertCircle,
  Bot,
  Check,
  ChevronRight,
  CircleDashed,
  CircleDot,
  FileText,
  GitFork,
  ListTodo,
  Loader2,
  Minimize2,
  RotateCcw,
  Wrench,
  X,
} from "lucide-react";
import { useEffect, useMemo, useState } from "react";
import type { WebMessageKey } from "../i18n.ts";
import { formatModelErrorKey } from "../lib/model-error.ts";
import { extractTodoFromItem } from "../session-reducer.ts";
import { MarkdownView } from "./markdown-view.tsx";

const SAFE_RASTER_IMAGE_MIME = /^image\/(png|jpeg|webp|gif)$/i;

function safeDataImageUri(mimeType: string, base64: string): string | null {
  if (!SAFE_RASTER_IMAGE_MIME.test(mimeType) || base64.length === 0) return null;
  return `data:${mimeType};base64,${base64}`;
}

interface ItemViewProps {
  readonly item: Item;
  readonly t: (key: WebMessageKey, params?: Record<string, string | number>) => string;
  readonly canRetry?: boolean | undefined;
  readonly onRetry?: (() => void) | undefined;
  readonly canFork?: boolean | undefined;
  readonly onFork?: (() => void) | undefined;
  readonly canCompact?: boolean | undefined;
  readonly onCompact?: (() => void) | undefined;
  readonly onLoadImage?: ((resourceId: ResourceId) => Promise<string | null>) | undefined;
}

const PLAN_STATUS_KEY: Record<PlanProposalStatus, WebMessageKey> = {
  pending: "chat.planStatus.pending",
  approved_keep: "chat.planStatus.approved_keep",
  approved_clear: "chat.planStatus.approved_clear",
  revised: "chat.planStatus.revised",
  cancelled: "chat.planStatus.cancelled",
};

const ACTIVITY_STATUS_KEY: Record<ExecutorActivityStatus, WebMessageKey> = {
  running: "chat.activityStatus.running",
  completed: "chat.activityStatus.completed",
  error: "chat.activityStatus.error",
  interrupted: "chat.activityStatus.interrupted",
  unknown: "chat.activityStatus.unknown",
};

function toolBadge(item: ToolCallItem, t: (key: WebMessageKey) => string): { label: string; cls: string } {
  if (item.status === "running") {
    if (item.phase === "guardian_reviewing") {
      return { label: t("chat.toolGuardian"), cls: "text-warn" };
    }
    if (item.phase === "awaiting_approval") {
      return { label: t("chat.toolAwaiting"), cls: "text-warn" };
    }
    return { label: t("chat.toolRunning"), cls: "text-muted" };
  }
  if (item.status === "completed") return { label: t("chat.toolCompleted"), cls: "text-ok" };
  if (item.status === "denied") return { label: t("chat.toolDenied"), cls: "text-danger" };
  if (item.status === "interrupted") return { label: t("chat.toolInterrupted"), cls: "text-muted" };
  return { label: t("chat.toolError"), cls: "text-danger" };
}

function CollapsibleThinking({ text, label }: { readonly text: string; readonly label: string }) {
  const [open, setOpen] = useState(false);
  if (text.trim().length === 0) return null;
  return (
    <div className="text-xs">
      <button
        type="button"
        aria-expanded={open}
        onClick={() => setOpen((v) => !v)}
        className="-ml-1.5 inline-flex items-center gap-1.5 rounded-lg px-1.5 py-1 text-left text-muted transition hover:bg-surface-2/70 hover:text-fg"
      >
        <ChevronRight
          className={`size-3.5 transition-transform duration-150 ${open ? "rotate-90" : ""}`}
          aria-hidden="true"
        />
        <span>{label}</span>
      </button>
      {open ? (
        <div className="mt-1 ml-1.5 border-l border-border pl-3 leading-relaxed break-words whitespace-pre-wrap text-muted">
          {text}
        </div>
      ) : null}
    </div>
  );
}

function ToolCallCard({
  item,
  t,
}: {
  readonly item: ToolCallItem;
  readonly t: (key: WebMessageKey, params?: Record<string, string | number>) => string;
}) {
  const [open, setOpen] = useState(false);
  const badge = toolBadge(item, t);
  if (item.toolName === "todo_write" && item.status === "completed" && item.isError !== true) {
    const snap = extractTodoFromItem(item, "trn_view" as never);
    if (snap === null) {
      return (
        <div className="flex items-center gap-1.5 rounded-2xl bg-surface px-3 py-1.5 text-xs text-muted ring-1 ring-border">
          <ListTodo className="size-3.5 shrink-0" aria-hidden="true" />
          <span>{t("chat.todoCleared")}</span>
        </div>
      );
    }
    if (snap !== undefined) {
      const done = snap.todos.filter((entry) => entry.status === "completed").length;
      return (
        <div className="overflow-hidden rounded-2xl bg-surface text-xs ring-1 ring-border">
          <button
            type="button"
            aria-expanded={open}
            onClick={() => setOpen((v) => !v)}
            className="flex w-full items-center gap-1.5 px-3 py-2 text-left text-fg transition hover:bg-surface-2"
          >
            <ChevronRight
              className={`size-3.5 shrink-0 text-muted transition-transform duration-150 ${open ? "rotate-90" : ""}`}
              aria-hidden="true"
            />
            <ListTodo className="size-3.5 shrink-0 text-muted" aria-hidden="true" />
            <span className="truncate tabular-nums">{t("chat.todoUpdated", { done, total: snap.todos.length })}</span>
          </button>
          {open ? (
            <div className="border-t border-border bg-bg/60 px-3 py-2">
              {snap.explanation ? <p className="mb-1.5 text-muted">{snap.explanation}</p> : null}
              <ul className="flex flex-col gap-1">
                {snap.todos.map((entry, idx) => (
                  // biome-ignore lint/suspicious/noArrayIndexKey: todo items can share identical text across steps.
                  <li key={`${idx}:${entry.content}`} className="flex items-start gap-2">
                    {entry.status === "completed" ? (
                      <Check className="mt-0.5 size-3.5 shrink-0 text-ok" aria-hidden="true" />
                    ) : entry.status === "in_progress" ? (
                      <CircleDot className="mt-0.5 size-3.5 shrink-0 text-accent" aria-hidden="true" />
                    ) : (
                      <CircleDashed className="mt-0.5 size-3.5 shrink-0 text-muted" aria-hidden="true" />
                    )}
                    <span className={entry.status === "completed" ? "text-muted line-through" : "text-fg"}>
                      {entry.content}
                    </span>
                  </li>
                ))}
              </ul>
            </div>
          ) : null}
        </div>
      );
    }
  }

  return (
    <div className="overflow-hidden rounded-2xl bg-surface text-xs ring-1 ring-border">
      <button
        type="button"
        aria-expanded={open}
        onClick={() => setOpen((v) => !v)}
        className="flex w-full items-center justify-between gap-2 px-3 py-2 text-left transition hover:bg-surface-2"
      >
        <span className="flex min-w-0 items-center gap-1.5">
          {item.status === "running" ? (
            <Loader2 className="size-3.5 shrink-0 animate-spin text-muted" aria-hidden="true" />
          ) : (
            <Wrench className="size-3.5 shrink-0 text-muted" aria-hidden="true" />
          )}
          <span className="truncate font-mono font-medium text-fg">{item.toolName}</span>
        </span>
        <span className={`shrink-0 text-[11px] ${badge.cls}`}>{badge.label}</span>
      </button>
      {open ? <ToolOutput item={item} t={t} /> : null}
    </div>
  );
}

function ImagePreviewButton({
  src,
  alt,
  closeLabel,
}: {
  readonly src: string;
  readonly alt: string;
  readonly closeLabel: string;
}) {
  const [zoomed, setZoomed] = useState(false);
  return (
    <>
      <button
        type="button"
        onClick={() => setZoomed(true)}
        className="group relative overflow-hidden rounded-xl border border-border bg-bg transition hover:border-accent"
        aria-label={alt}
      >
        <img src={src} alt={alt} className="max-h-48 max-w-[260px] object-contain" loading="lazy" />
      </button>
      {zoomed ? (
        <div
          role="dialog"
          aria-modal="true"
          aria-label={alt}
          className="fixed inset-0 z-50 flex items-center justify-center bg-black/80 p-4"
          onClick={() => setZoomed(false)}
          onKeyDown={(e) => {
            if (e.key === "Escape") setZoomed(false);
          }}
        >
          <button
            type="button"
            aria-label={closeLabel}
            onClick={() => setZoomed(false)}
            className="absolute top-4 right-4 grid size-10 place-items-center rounded-full bg-surface/90 text-fg ring-1 ring-border hover:bg-surface"
          >
            <X className="size-4" aria-hidden="true" />
          </button>
          <img
            src={src}
            alt={alt}
            className="max-h-[85vh] max-w-[92vw] rounded-xl object-contain shadow-xl"
            onClick={(e) => e.stopPropagation()}
            onKeyDown={(e) => e.stopPropagation()}
          />
        </div>
      ) : null}
    </>
  );
}

function AttachmentImagePreview({
  resourceId,
  filename,
  onLoadImage,
  t,
}: {
  readonly resourceId: ResourceId;
  readonly filename: string;
  readonly onLoadImage?: ((resourceId: ResourceId) => Promise<string | null>) | undefined;
  readonly t: ItemViewProps["t"];
}) {
  const [src, setSrc] = useState<string | null>(null);
  useEffect(() => {
    if (onLoadImage === undefined) return;
    let active = true;
    void onLoadImage(resourceId).then((url) => {
      if (active && url !== null) setSrc(url);
    });
    return () => {
      active = false;
    };
  }, [resourceId, onLoadImage]);

  if (src === null) {
    return (
      <span className="max-w-full rounded-lg bg-surface px-2 py-0.5 text-[11px] text-muted [overflow-wrap:anywhere]">
        {filename}
      </span>
    );
  }
  return <ImagePreviewButton src={src} alt={filename || t("chat.imagePreview")} closeLabel={t("chat.closePreview")} />;
}

function ToolOutput({ item, t }: { item: ToolCallItem; t: ItemViewProps["t"] }) {
  const formattedArgs = useMemo(() => JSON.stringify(item.arguments, null, 2), [item.arguments]);
  const textOutput = useMemo(
    () =>
      item.content
        ?.filter((part) => part.type === "text")
        .map((part) => part.text)
        .join("\n") || item.outputPreview,
    [item.content, item.outputPreview],
  );
  const images = useMemo(() => {
    const out: { key: string; src: string; mimeType: string }[] = [];
    if (!item.content) return out;
    for (let i = 0; i < item.content.length; i += 1) {
      const part = item.content[i];
      if (part?.type !== "image") continue;
      const src = safeDataImageUri(part.mimeType, part.data);
      if (src !== null) out.push({ key: `${i}:${part.mimeType}`, src, mimeType: part.mimeType });
    }
    return out;
  }, [item.content]);
  return (
    <div className="flex flex-col gap-2 border-t border-border bg-bg/60 p-2.5 font-mono text-[11px]">
      <div className="max-h-40 overflow-auto whitespace-pre-wrap text-muted">{formattedArgs}</div>
      {images.length > 0 ? (
        <div className="flex flex-wrap gap-2">
          {images.map((img) => (
            <ImagePreviewButton
              key={img.key}
              src={img.src}
              alt={`${item.toolName} (${img.mimeType})`}
              closeLabel={t("chat.closePreview")}
            />
          ))}
        </div>
      ) : null}
      {textOutput !== undefined && textOutput.length > 0 ? (
        <div className="max-h-60 overflow-auto rounded-xl border border-border bg-bg p-2.5 whitespace-pre-wrap text-fg">
          {textOutput}
        </div>
      ) : null}
    </div>
  );
}

function MissingResources({ count, t }: { count: number; t: ItemViewProps["t"] }) {
  if (!count) return null;
  return (
    <div role="note" className="mt-1.5 flex items-start gap-1.5 text-xs text-warn">
      <AlertCircle className="mt-0.5 size-3.5 shrink-0" aria-hidden="true" />
      {count === 1 ? t("chat.forkResourceUnavailable") : t("chat.forkResourcesUnavailable", { count })}
    </div>
  );
}

export function MessageItemView({
  item,
  t,
  canRetry,
  onRetry,
  canFork,
  onFork,
  canCompact,
  onCompact,
  onLoadImage,
}: ItemViewProps) {
  if (item.type === "userMessage") {
    // Deferred previews omit attachments. Only count resources that can't be labelled on a file yet.
    const unlabelled = item.missingResourceIds?.filter((id) => !item.attachments?.some((a) => a.resourceId === id));
    return (
      <div className="flex justify-end">
        <div className="max-w-[88%] rounded-3xl rounded-br-lg bg-surface-2 px-4 py-2.5 text-sm leading-relaxed break-words whitespace-pre-wrap text-fg">
          {item.text}
          {item.attachments && item.attachments.length > 0 ? (
            <div className="mt-1.5 flex flex-wrap items-start gap-1.5">
              {item.attachments.map((att) => {
                const missing = item.missingResourceIds?.includes(att.resourceId);
                if (!missing && att.kind === "image" && onLoadImage !== undefined) {
                  return (
                    <AttachmentImagePreview
                      key={att.resourceId}
                      resourceId={att.resourceId}
                      filename={att.filename ?? att.kind}
                      onLoadImage={onLoadImage}
                      t={t}
                    />
                  );
                }
                return (
                  <span
                    key={att.resourceId}
                    className={`max-w-full rounded-lg bg-surface px-2 py-0.5 text-[11px] [overflow-wrap:anywhere] ${missing ? "text-warn" : "text-muted"}`}
                  >
                    {missing
                      ? t("chat.forkAttachmentUnavailable", { name: att.filename || att.resourceId })
                      : (att.filename ?? att.kind)}
                  </span>
                );
              })}
            </div>
          ) : null}
          <MissingResources count={unlabelled?.length ?? 0} t={t} />
        </div>
      </div>
    );
  }

  if (item.type === "assistantMessage") {
    // Render thinking & text blocks in their true interleaved stream order instead of gluing text blocks with "".
    const visibleBlocks = item.blocks.filter(
      (b) => (b.type === "thinking" && b.text.trim().length > 0) || (b.type === "text" && b.text.length > 0),
    );
    return (
      <div className="flex flex-col gap-2">
        {visibleBlocks.length > 0 ? (
          visibleBlocks.map((block, idx) =>
            block.type === "thinking" ? (
              // biome-ignore lint/suspicious/noArrayIndexKey: ordered block stream per assistant step.
              <CollapsibleThinking key={idx} text={block.text} label={t("chat.thinking")} />
            ) : block.type === "text" ? (
              <MarkdownView
                // biome-ignore lint/suspicious/noArrayIndexKey: ordered block stream per assistant step.
                key={idx}
                content={block.text}
                copyLabel={t("chat.copy")}
                copiedLabel={t("chat.copied")}
                t={t}
              />
            ) : null,
          )
        ) : item.completedAt === undefined ? (
          <div className="flex items-center gap-1.5 text-xs text-muted">
            <Loader2 className="size-3.5 animate-spin" aria-hidden="true" />
            <span>{item.request.model.name}</span>
          </div>
        ) : null}
        {item.outcome === "truncated" ? (
          <div role="status" className="flex items-start gap-2 text-xs text-warn">
            <AlertCircle className="mt-0.5 size-3.5 shrink-0" aria-hidden="true" />
            <span>{t("chat.replyTruncated")}</span>
          </div>
        ) : null}
        {item.retrying ? (
          <div className="text-xs text-warn">
            {t("chat.retrying", { attempt: item.retrying.attempt, max: item.retrying.maxAttempts })}
          </div>
        ) : null}
        {item.error ? (
          <div
            role="alert"
            className="flex flex-col gap-1.5 rounded-lg border border-danger/40 bg-danger-bg px-3 py-2 text-xs text-danger"
          >
            <div className="flex items-start gap-2">
              <AlertCircle className="mt-0.5 size-3.5 shrink-0" aria-hidden="true" />
              <div className="min-w-0 flex-1">
                <p className="font-medium text-danger">{t(formatModelErrorKey(item.error.code))}</p>
                <details className="mt-1">
                  <summary className="cursor-pointer text-[11px] text-muted hover:text-fg">
                    {t("chat.modelError.details")} ({item.error.code})
                  </summary>
                  <p className="mt-1 break-words font-mono text-[11px] text-fg/80">
                    {item.error.rawMessage ?? item.error.message}
                  </p>
                </details>
              </div>
              <div className="flex shrink-0 flex-wrap items-center gap-1.5">
                {item.error.code === "model.context_overflow" && canCompact && onCompact ? (
                  <button
                    type="button"
                    onClick={onCompact}
                    className="inline-flex shrink-0 items-center gap-1 rounded-full bg-surface px-2.5 py-1 text-[11px] text-fg ring-1 ring-border transition hover:bg-surface-2"
                  >
                    <Minimize2 className="size-3" aria-hidden="true" />
                    <span>{t("chat.compact")}</span>
                  </button>
                ) : null}
                {canRetry && onRetry ? (
                  <button
                    type="button"
                    onClick={onRetry}
                    className="inline-flex shrink-0 items-center gap-1 rounded-full bg-surface px-2.5 py-1 text-[11px] text-fg ring-1 ring-border transition hover:bg-surface-2"
                  >
                    <RotateCcw className="size-3" aria-hidden="true" />
                    <span>{t("chat.retry")}</span>
                  </button>
                ) : null}
              </div>
            </div>
          </div>
        ) : null}
        {item.usage || (item.completedAt !== undefined && canFork && onFork) ? (
          <div className="flex flex-wrap items-center gap-2 text-[11px] text-muted tabular-nums">
            {item.usage ? (
              <span>
                {item.request.model.name} ·{" "}
                {t("chat.tokens", { in: item.usage.inputTokens, out: item.usage.outputTokens })}
              </span>
            ) : null}
            {item.completedAt !== undefined && canFork && onFork ? (
              <button
                type="button"
                onClick={onFork}
                className="inline-flex items-center gap-1 rounded-full px-1.5 py-0.5 text-[11px] text-muted transition hover:bg-surface-2 hover:text-fg"
              >
                <GitFork className="size-3" aria-hidden="true" />
                <span>{t("chat.fork")}</span>
              </button>
            ) : null}
          </div>
        ) : null}
      </div>
    );
  }

  if (item.type === "toolCall") {
    return (
      <>
        <ToolCallCard item={item} t={t} />
        <MissingResources count={item.missingResourceIds?.length ?? 0} t={t} />
      </>
    );
  }

  if (item.type === "planProposal") {
    return (
      <div className="rounded-2xl bg-surface p-3.5 text-xs ring-1 ring-border">
        <div className="mb-1.5 flex items-center gap-1.5 text-fg">
          <FileText className="size-3.5 text-muted" aria-hidden="true" />
          <span className="truncate">{t("chat.planTitle", { title: item.title })}</span>
          <span className="ml-auto shrink-0 rounded-full bg-surface-2 px-2 py-0.5 text-[10px] text-muted">
            {t(PLAN_STATUS_KEY[item.status])}
          </span>
        </div>
        <MarkdownView content={item.markdown} copyLabel={t("chat.copy")} copiedLabel={t("chat.copied")} t={t} />
        <MissingResources count={item.missingResourceIds?.length ?? 0} t={t} />
      </div>
    );
  }

  if (item.type === "executorMessage") {
    return (
      <div className="flex flex-col gap-1.5">
        <div className="flex items-center gap-1.5 text-[11px] text-muted">
          <Bot className="size-3.5" aria-hidden="true" />
          <span>{item.executor.name ?? item.executor.kind}</span>
        </div>
        {item.thinking ? <CollapsibleThinking text={item.thinking} label={t("chat.thinking")} /> : null}
        {item.text.length > 0 ? (
          <MarkdownView content={item.text} copyLabel={t("chat.copy")} copiedLabel={t("chat.copied")} t={t} />
        ) : null}
        {item.error ? (
          <div className="break-words rounded-lg border border-danger/40 bg-danger-bg px-3 py-2 text-xs text-danger">
            {item.error}
          </div>
        ) : null}
      </div>
    );
  }

  return (
    <div className="rounded-lg border border-border bg-surface px-3 py-2 text-xs">
      <div className="flex items-center justify-between gap-2">
        <span className="font-medium text-fg">{item.title}</span>
        <span className="text-[11px] text-muted">{t(ACTIVITY_STATUS_KEY[item.status])}</span>
      </div>
      {item.detail ? <p className="mt-0.5 break-words text-muted">{item.detail}</p> : null}
      {item.output ? (
        <div className="mt-1.5 max-h-40 overflow-auto rounded border border-border bg-bg p-2 font-mono text-[11px] whitespace-pre-wrap text-fg">
          {item.output}
        </div>
      ) : null}
    </div>
  );
}
