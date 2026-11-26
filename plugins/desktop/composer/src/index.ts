// Desktop plugin `composer`: the input area — writing, sending, stopping and keeping drafts.

import type { Context } from "@deepseek-ai/cordis";
import type { SessionId } from "@sokami/contracts";
import type { Target } from "@sokami/desktop-sessions";
import { z } from "zod";
import type {} from "./commands.ts";
import { Composer } from "./components/composer.tsx";
import { ComposerSettingsSection } from "./components/composer-settings.tsx";
import { createDrafts } from "./draft.ts";
import type { ComposerInjected, ComposerSettingsInjected } from "./entries.ts";
import { zhCN } from "./locales/zh-CN.ts";
import { createComposerFlow } from "./send.ts";
import { SEND_KEY_SETTING, sendKeySchema } from "./settings.ts";
import { COMPOSER_CHILDREN } from "./slots.ts";
import { createComposerViewStore } from "./view-store.ts";

export type { ComposerControlProps, ComposerHeaderProps, ComposerNoticeProps } from "./slots.ts";

export const name = "composer";
export const inject = ["host", "sessions", "models", "shell", "settings", "slots", "commands", "i18n"];

export const Config = z.strictObject({});

/** Creates the view store and the flows, follows the current place, and registers the commands and the input area. */
export function apply(ctx: Context, _config: z.output<typeof Config>): void {
  const logger = ctx.logger;
  const host = ctx.host;
  const sessions = ctx.sessions;
  const models = ctx.models;
  const shell = ctx.shell;
  const settings = ctx.settings;
  ctx.i18n.register("zh-CN", zhCN);

  settings.define(SEND_KEY_SETTING, { schema: sendKeySchema, default: "enter" });
  const sendKey = settings.source(SEND_KEY_SETTING);

  const store = createComposerViewStore();
  const drafts = createDrafts({
    request: (method, params) => host.request(method, params),
    store,
    setTimeout: (callback, ms) => setTimeout(callback, ms),
    clearTimeout: (timer) => clearTimeout(timer),
    logWarn: (message, fields) => logger.warn(message, fields),
  });
  const flow = createComposerFlow({
    request: (method, params) => host.request(method, params),
    store,
    drafts,
    current: () => sessions.currentSource.getSnapshot(),
    open: (sessionId) => sessions.open(sessionId),
    connected: () => host.connection.getSnapshot().state === "connected",
    inWorkbench: () => shell.view.getSnapshot() === "workbench",
    modelsStatus: () => models.status,
    selectionFor: (target) => models.selectionFor(target),
    defaultSelection: () => models.defaultSelection(),
  });

  // The place the input area is at follows `ctx.sessions`: its draft is read on entering, saved on leaving.
  let place: Target | null = null;
  const follow = (): void => {
    const next = sessions.currentSource.getSnapshot().current;
    const from = place;
    place = next;
    flow.placeChanged(from, next);
  };
  follow();
  ctx.effect(() => sessions.currentSource.subscribe(follow));
  // Connected, at first and again: unsaved drafts are sent, and a draft that could not be read is read.
  host.onConnected(() => drafts.connected(place));
  // A deleted session takes its draft with it.
  ctx.effect(() => {
    let known = new Set<SessionId>(sessions.list().map((session) => session.id));
    return sessions.listSource.subscribe(() => {
      const now = new Set<SessionId>(sessions.list().map((session) => session.id));
      for (const id of known) if (!now.has(id)) drafts.sessionRemoved(id);
      known = now;
    });
  });
  // The window is hidden or closed: nothing waits for the debounce.
  ctx.effect(() => {
    const save = (): void => drafts.saveAll();
    window.addEventListener("pagehide", save);
    return () => window.removeEventListener("pagehide", save);
  });
  ctx.effect(() => () => drafts.dispose());

  // What the conditions read. The selection of a place follows the configuration and the session list.
  const watch = [
    host.connection,
    shell.view,
    sessions.currentSource,
    sessions.listSource,
    models.stateSource,
    models.providersSource,
    store,
  ];
  ctx.commands.register({
    id: "composer.send",
    title: "composer.command.send",
    enabled: flow.sendEnabled,
    watch,
    run: () => flow.send(),
  });
  ctx.commands.register({
    id: "composer.stop",
    title: "composer.command.stop",
    keys: ["Esc"],
    enabled: flow.stopEnabled,
    watch,
    run: () => flow.stop(),
  });
  ctx.commands.register({
    id: "composer.focus",
    title: "composer.command.focus",
    keys: ["Ctrl+L"],
    enabled: flow.focusEnabled,
    watch: [shell.view, sessions.currentSource],
    run: flow.focus,
  });

  const stopCommand = ctx.commands.state("composer.stop");
  ctx.slots.register(
    {
      name: "conversation.composer",
      children: COMPOSER_CHILDREN,
      store,
      inject: (): ComposerInjected => ({
        sources: {
          current: sessions.currentSource,
          connection: host.connection,
          models: models.stateSource,
          selection: (target) => models.selectionSource(target),
          stopCommand,
          sendKey,
        },
        onChange: (target, text, composing) => drafts.change(target, text, composing),
        onBlur: (target) => drafts.save(target),
        onSend: () => void ctx.commands.run("composer.send"),
        onStop: () => void ctx.commands.run("composer.stop"),
        onDismissError: flow.dismissError,
      }),
    },
    Composer,
  );
  ctx.slots.register(
    {
      name: "settings.chat.section",
      id: "composer-input",
      order: 10,
      inject: (): ComposerSettingsInjected => ({
        sources: { connection: host.connection, sendKey },
        onSelectSendKey: (mode) => settings.set(SEND_KEY_SETTING, mode),
      }),
    },
    ComposerSettingsSection,
  );
}
