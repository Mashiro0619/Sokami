import type { SessionId } from "@sokami/contracts";
import type { SessionAction, SessionSummary } from "@sokami/host-sessions/protocol";
import { useVirtualRows } from "@sokami/ui-desktop/hooks/use-virtual-rows";
import { Loader2, Pin } from "lucide-react";
import { type KeyboardEvent, useCallback, useLayoutEffect, useMemo, useRef, useState } from "react";
import type { createTranslator } from "../i18n.ts";
import { SessionActions } from "./session-actions.tsx";

const height = 52;

export function SessionNavigation({
  sessions,
  activeSessionId,
  query,
  showArchive,
  t,
  pendingCountFor,
  selectSession,
  onDelete,
  updateMeta,
  permits,
  connected,
}: {
  sessions: readonly SessionSummary[];
  activeSessionId: SessionId | null;
  query: string;
  showArchive: boolean;
  t: ReturnType<typeof createTranslator>;
  pendingCountFor: (id: SessionId) => number;
  selectSession: (id: SessionId) => Promise<void>;
  onDelete: (session: SessionSummary, trigger: HTMLButtonElement | null) => void;
  updateMeta: (id: SessionId, patch: { pinned?: boolean; archived?: boolean }) => Promise<void>;
  permits: (session: SessionSummary, action: SessionAction) => boolean;
  connected: boolean;
}) {
  const root = useRef<HTMLDivElement>(null);
  const [pinned, setPinned] = useState<SessionId | null>(null);
  const [focusTarget, setFocusTarget] = useState<SessionId | null>(null);
  const rows = useMemo(
    () =>
      sessions.filter(
        (session) =>
          (session.archivedAt !== undefined) === showArchive &&
          (!query || (session.title.trim() || t("sidebar.untitled")).toLowerCase().includes(query)),
      ),
    [sessions, showArchive, query, t],
  );
  const key = useCallback((index: number) => rows[index]?.id ?? String(index), [rows]);
  const pinnedIndex = useMemo(() => rows.findIndex((s) => s.id === pinned), [rows, pinned]);
  const virtual = useVirtualRows({
    count: rows.length,
    getScrollElement: () => root.current,
    getKey: key,
    rowHeight: height,
    pinnedIndex,
    overscan: 3,
  });
  useLayoutEffect(() => {
    if (focusTarget === null) return;
    const element = root.current?.querySelector<HTMLButtonElement>(`[data-open-session="${CSS.escape(focusTarget)}"]`);
    if (element) element.focus({ preventScroll: true });
    setFocusTarget(null);
  }, [focusTarget]);
  const navigate = (event: KeyboardEvent<HTMLLIElement>, index: number) => {
    if (
      event.nativeEvent.isComposing ||
      event.altKey ||
      event.metaKey ||
      event.ctrlKey ||
      event.shiftKey ||
      !(event.target instanceof HTMLElement) ||
      event.target.closest("[data-open-session]") === null ||
      !event.currentTarget.contains(event.target)
    )
      return;
    const page = Math.max(1, Math.floor((root.current?.clientHeight ?? 0) / height));
    const offset = {
      ArrowDown: index + 1,
      ArrowUp: index - 1,
      Home: 0,
      End: rows.length - 1,
      PageDown: index + page,
      PageUp: index - page,
    }[event.key];
    if (offset === undefined) return;
    event.preventDefault();
    const next = Math.max(0, Math.min(offset, rows.length - 1));
    const id = rows[next]?.id;
    if (id === undefined) return;
    setPinned(id);
    setFocusTarget(id);
    virtual.scrollToIndex(next, { align: "auto" });
  };
  return (
    <div ref={root} className="min-h-0 flex-1 overflow-y-auto px-2 pb-2">
      {rows.length === 0 ? (
        <p className="px-2 py-6 text-center text-xs text-muted">{t("sidebar.empty")}</p>
      ) : (
        <ul className="relative" style={{ height: virtual.getTotalSize() }}>
          {virtual.getVirtualItems().map((row) => {
            const session = rows[row.index];
            if (!session) return null;
            const selected = session.id === activeSessionId;
            const pending = pendingCountFor(session.id);
            const isRunning = session.lastTurn?.status === "running";
            const title = session.title.trim().length > 0 ? session.title : t("sidebar.untitled");
            return (
              <li
                key={row.key}
                aria-setsize={rows.length}
                aria-posinset={row.index + 1}
                style={{
                  position: "absolute",
                  insetInline: 0,
                  top: 0,
                  height: row.size,
                  transform: `translateY(${row.start}px)`,
                }}
                onFocus={() => setPinned(session.id)}
                onKeyDown={(event) => navigate(event, row.index)}
                className={`group flex items-center gap-1 rounded-lg px-2 py-2 text-xs transition ${
                  selected ? "bg-surface-2 text-fg" : "text-muted hover:bg-surface-2/60 hover:text-fg"
                }`}
              >
                <button
                  data-open-session={session.id}
                  type="button"
                  onClick={() => void selectSession(session.id)}
                  aria-current={selected ? "page" : undefined}
                  className="flex min-h-10 min-w-0 flex-1 flex-col justify-center text-left text-sm"
                >
                  <span className="flex items-center gap-1.5">
                    {session.pinned && <Pin className="size-3 shrink-0" aria-label={t("sidebar.pinned")} />}
                    {isRunning ? (
                      <Loader2 className="size-3 shrink-0 animate-spin text-ok" aria-label={t("sidebar.running")} />
                    ) : null}
                    <span className="truncate font-medium">{title}</span>
                  </span>
                  {pending > 0 ? (
                    <span className="mt-0.5 text-[10px] text-warn">
                      {t("sidebar.pendingCount", { count: pending })}
                    </span>
                  ) : null}
                </button>
                <SessionActions
                  session={session}
                  t={t}
                  disabled={!connected}
                  canUpdate={permits(session, "session/updateMeta")}
                  canDelete={permits(session, "session/delete")}
                  onUpdate={(patch) => void updateMeta(session.id, patch)}
                  onDelete={(trigger) => onDelete(session, trigger)}
                />
              </li>
            );
          })}
        </ul>
      )}
    </div>
  );
}
