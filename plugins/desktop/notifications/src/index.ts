// Desktop plugin `notifications`: focus-aware Windows OS notifications, taskbar flash, optional gentle chimes & settings page.

import type { Context } from "@deepseek-ai/cordis";
import { isId, type SessionId, type TurnId } from "@sokami/contracts";
// Type only: brings in desktop services, slots, settings, and Host notification declarations.
import type { CommandId, Commands } from "@sokami/desktop-commands";
import type {} from "@sokami/desktop-connection";
import type {} from "@sokami/desktop-i18n";
import type {} from "@sokami/desktop-native";
import type {} from "@sokami/desktop-sessions";
import type {} from "@sokami/desktop-settings";
import type {} from "@sokami/desktop-shell";
import type {} from "@sokami/desktop-slots";
import type {} from "@sokami/host-permissions/protocol";
import type { TurnStatus } from "@sokami/host-sessions/protocol";
import { createStore } from "@sokami/store";
import { z } from "zod";
import {
  NotificationsSettingsPage,
  type NotificationsSettingsState,
} from "./components/notifications-settings-page.tsx";
import { enUS } from "./locales/en-US.ts";
import { zhCN } from "./locales/zh-CN.ts";
import { type ChimeKind, disposeAudioContext, playNotificationChime } from "./sound.ts";

const MAX_TAG_LEN = 160;
const MAX_TITLE_LEN = 200;
const MAX_BODY_LEN = 600;
const MAX_NOTIFIED_TURNS = 200;

function truncateForIpc(text: string, maxLen: number): string {
  if (text.length <= maxLen) return text;
  if (maxLen <= 1) return text.slice(0, maxLen);
  let cut = maxLen - 1;
  // Avoid slicing right between a UTF-16 surrogate pair.
  const code = text.charCodeAt(cut - 1);
  if (code >= 0xd800 && code <= 0xdbff) cut -= 1;
  return `${text.slice(0, cut)}…`;
}

export const KEY_APPROVAL = "view.notifications.onApprovalNeeded" as const;
export const KEY_COMPLETED = "view.notifications.onTurnCompleted" as const;
export const KEY_FAILED = "view.notifications.onTurnFailed" as const;
export const KEY_SOUND = "view.notifications.soundEnabled" as const;

declare module "@sokami/contracts" {
  interface SettingValues {
    "view.notifications.onApprovalNeeded": boolean;
    "view.notifications.onTurnCompleted": boolean;
    "view.notifications.onTurnFailed": boolean;
    "view.notifications.soundEnabled": boolean;
  }
}

export const name = "notifications";
export const inject = ["host", "sessions", "native", "settings", "shell", "slots", "i18n"];
export const Config = z.strictObject({});

export function apply(ctx: Context, _config: z.output<typeof Config>): void {
  const host = ctx.host;
  const sessions = ctx.sessions;
  const native = ctx.native;
  const settings = ctx.settings;
  const shell = ctx.shell;
  const i18n = ctx.i18n;
  i18n.register("zh-CN", zhCN);
  i18n.register("en-US", enUS);

  settings.define(KEY_APPROVAL, { schema: z.boolean(), default: true });
  settings.define(KEY_COMPLETED, { schema: z.boolean(), default: true });
  settings.define(KEY_FAILED, { schema: z.boolean(), default: true });
  settings.define(KEY_SOUND, { schema: z.boolean(), default: false });

  const approvalSrc = settings.source(KEY_APPROVAL);
  const completedSrc = settings.source(KEY_COMPLETED);
  const failedSrc = settings.source(KEY_FAILED);
  const soundSrc = settings.source(KEY_SOUND);

  const readState = (): NotificationsSettingsState => ({
    onApprovalNeeded: approvalSrc.getSnapshot() ?? true,
    onTurnCompleted: completedSrc.getSnapshot() ?? true,
    onTurnFailed: failedSrc.getSnapshot() ?? true,
    soundEnabled: soundSrc.getSnapshot() ?? false,
  });

  const stateStore = createStore<NotificationsSettingsState>(readState());
  const sync = (): void => stateStore.set(readState());
  ctx.effect(() => approvalSrc.subscribe(sync));
  ctx.effect(() => completedSrc.subscribe(sync));
  ctx.effect(() => failedSrc.subscribe(sync));
  ctx.effect(() => soundSrc.subscribe(sync));

  let disposed = false;
  ctx.effect(() => () => {
    disposed = true;
    disposeAudioContext();
  });

  let commands: Pick<Commands, "run"> | undefined;
  ctx.plugin({
    name: "notifications-commands",
    inject: ["commands"],
    apply(inner: Context) {
      commands = inner.commands;
      inner.effect(() => () => {
        commands = undefined;
      });
    },
  });

  const isModalOpen = (): boolean =>
    typeof document !== "undefined" && document.querySelector("[data-sokami-modal]:not([hidden])") !== null;

  const dismissTopModals = (): void => {
    const run =
      commands !== undefined ? (commands.run.bind(commands) as (id: CommandId) => Promise<unknown>) : undefined;
    if (run !== undefined) {
      for (const id of ["settings.close", "palette.close", "search.close"]) {
        void run(id as CommandId).catch(() => {});
      }
    }
  };

  const sessionTitle = (sessionId: SessionId): string => {
    const title = sessions.get(sessionId)?.title?.trim();
    return title !== undefined && title !== "" ? title : i18n.t("notifications.toast.untitled");
  };

  const notifyEvent = async (input: {
    tag: string;
    eventKey?: string;
    sessionId: SessionId;
    title: string;
    body: string;
    chime: ChimeKind;
    flash?: boolean;
  }): Promise<void> => {
    // A narrow split view keeps the inactive tab mounted. Its session is subscribed,
    // but the conversation isn't visible and still needs notifications.
    const visible =
      shell.view.getSnapshot() === "workbench" &&
      !isModalOpen() &&
      sessions.isSessionVisible(input.sessionId) &&
      typeof document !== "undefined" &&
      Array.from(document.querySelectorAll<HTMLElement>("[data-composer-session-id]")).some(
        (el) => el.dataset.composerSessionId === input.sessionId && el.checkVisibility({ visibilityProperty: true }),
      );
    try {
      const claimed = await native.notifications.claim(input.eventKey ?? input.tag, visible, input.flash === true);
      if (disposed || !claimed) return;
      const chimePlayed = soundSrc.getSnapshot() === true ? await playNotificationChime(input.chime) : false;
      if (disposed) return;
      await native.notifications.show({
        tag: truncateForIpc(input.tag, MAX_TAG_LEN),
        title: truncateForIpc(input.title, MAX_TITLE_LEN),
        body: truncateForIpc(input.body, MAX_BODY_LEN),
        silent: chimePlayed,
        sessionId: input.sessionId,
      });
    } catch (error) {
      if (!disposed) ctx.logger.warn("desktop notification failed", { error });
    }
  };

  // Track last known turn status per session so background (unsubscribed) sessions fire turn completion/failure notifications too.
  const lastTurnBySession = new Map<SessionId, { id: TurnId; status: TurnStatus } | null>();
  const notifiedTurns = new Set<string>();

  const seedFromSessionList = (): void => {
    for (const s of sessions.list()) {
      if (!lastTurnBySession.has(s.id)) {
        lastTurnBySession.set(s.id, s.lastTurn === null ? null : { id: s.lastTurn.id, status: s.lastTurn.status });
      }
    }
  };
  seedFromSessionList();
  ctx.effect(() => sessions.listSource.subscribe(seedFromSessionList));

  const notifyTurnTerminal = (
    sessionId: SessionId,
    turnId: TurnId,
    status: "completed" | "failed",
    isSubagent: boolean,
  ): void => {
    if (isSubagent) return;
    const dedupeKey = `${sessionId}:${turnId}:${status}`;
    if (notifiedTurns.has(dedupeKey)) return;
    notifiedTurns.add(dedupeKey);
    if (notifiedTurns.size > MAX_NOTIFIED_TURNS) {
      const oldest = notifiedTurns.values().next().value;
      if (oldest !== undefined) notifiedTurns.delete(oldest);
    }
    if (status === "completed") {
      if (!(completedSrc.getSnapshot() ?? true)) return;
      void notifyEvent({
        tag: `turn:${sessionId}`,
        eventKey: `turn:${dedupeKey}`,
        sessionId,
        title: i18n.t("notifications.toast.completedTitle", { session: sessionTitle(sessionId) }),
        body: i18n.t("notifications.toast.completedBody"),
        chime: "completed",
      });
    } else {
      if (!(failedSrc.getSnapshot() ?? true)) return;
      void notifyEvent({
        tag: `turn:${sessionId}`,
        eventKey: `turn:${dedupeKey}`,
        sessionId,
        title: i18n.t("notifications.toast.failedTitle", { session: sessionTitle(sessionId) }),
        body: i18n.t("notifications.toast.failedBody"),
        chime: "failed",
        flash: true,
      });
    }
  };

  // Click notification -> dismiss open top-level modals, switch to workbench, and open the target session!
  native.notifications.onClicked((event) => {
    if (event.sessionId !== undefined && isId("ses", event.sessionId)) {
      dismissTopModals();
      shell.showView("workbench");
      sessions.open(event.sessionId);
    }
  });

  host.onNotification("approval/requested", ({ approval }) => {
    if (!(approvalSrc.getSnapshot() ?? true)) return;
    void notifyEvent({
      tag: `approval:${approval.id}`,
      sessionId: approval.sessionId,
      title: i18n.t("notifications.toast.approvalTitle", { session: sessionTitle(approval.sessionId) }),
      body: approval.summary,
      chime: "approval",
      flash: true,
    });
  });

  host.onNotification("clarification/requested", ({ clarification }) => {
    if (!(approvalSrc.getSnapshot() ?? true)) return;
    const firstQuestion = clarification.questions[0]?.title ?? "";
    void notifyEvent({
      tag: `clarification:${clarification.id}`,
      sessionId: clarification.sessionId,
      title: i18n.t("notifications.toast.clarificationTitle", { session: sessionTitle(clarification.sessionId) }),
      body: firstQuestion,
      chime: "approval",
      flash: true,
    });
  });

  host.onNotification("plan/proposed", ({ plan }) => {
    if (!(approvalSrc.getSnapshot() ?? true)) return;
    void notifyEvent({
      tag: `plan:${plan.id}`,
      sessionId: plan.sessionId,
      title: i18n.t("notifications.toast.planTitle", { session: sessionTitle(plan.sessionId) }),
      body: plan.title,
      chime: "approval",
      flash: true,
    });
  });

  host.onNotification("session/updated", ({ session }) => {
    const prev = lastTurnBySession.get(session.id);
    const next = session.lastTurn === null ? null : { id: session.lastTurn.id, status: session.lastTurn.status };
    lastTurnBySession.set(session.id, next);
    if (next === null || (next.status !== "completed" && next.status !== "failed")) return;
    const transitioned =
      prev !== undefined &&
      (prev === null || prev.status === "running" || prev.id !== next.id || prev.status !== next.status);
    if (transitioned) {
      notifyTurnTerminal(session.id, next.id, next.status, session.kind === "subagent");
    }
  });

  host.onNotification("session/removed", ({ sessionId }) => {
    lastTurnBySession.delete(sessionId);
  });

  host.onNotification("turn/completed", ({ sessionId, turn }) => {
    if (turn.status !== "completed" && turn.status !== "failed") return;
    const isSubagent = sessions.get(sessionId)?.kind === "subagent";
    lastTurnBySession.set(sessionId, { id: turn.id, status: turn.status });
    notifyTurnTerminal(sessionId, turn.id, turn.status, isSubagent);
  });

  ctx.slots.register(
    {
      name: "settings.page",
      key: "notifications",
      order: 34,
      meta: {
        title: "notifications.settings.title",
        icon: "Bell",
        keywords: "notifications.settings.keywords",
      },
      inject: () => ({
        sources: { state: stateStore },
        onSetApproval: (enabled: boolean) => settings.set(KEY_APPROVAL, enabled),
        onSetCompleted: (enabled: boolean) => settings.set(KEY_COMPLETED, enabled),
        onSetFailed: (enabled: boolean) => settings.set(KEY_FAILED, enabled),
        onSetSound: (enabled: boolean) => settings.set(KEY_SOUND, enabled),
        onTestNotify: async () => {
          const soundEnabled = soundSrc.getSnapshot() ?? false;
          const chimePlayed = soundEnabled ? await playNotificationChime("completed") : false;
          return await native.notifications.show({
            tag: "sokami:test",
            title: i18n.t("notifications.toast.testTitle"),
            body: i18n.t("notifications.toast.testBody"),
            silent: chimePlayed,
          });
        },
        onTestSound: () => playNotificationChime("approval"),
      }),
    },
    NotificationsSettingsPage,
  );
}
