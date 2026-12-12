// Desktop plugin `composer`: the input area — writing, attachments, `@` mentions, sending, stopping and keeping drafts.

import type { Context } from "@deepseek-ai/cordis";
import { isId, type ResourceId } from "@sokami/contracts";
// Type only: brings in `ctx.native`, `reference/*`, and `resource/*` contracts.
import type {} from "@sokami/desktop-native";
import type { Target } from "@sokami/desktop-sessions";
import type {} from "@sokami/host-references/protocol";
import type { ResourceMeta } from "@sokami/host-resources/protocol";
import type { UserAttachment } from "@sokami/host-sessions/protocol";
import { watchRemoved } from "@sokami/store";
import { toast } from "@sokami/ui-desktop/components/sonner";
import { z } from "zod";
import type {} from "./commands.ts";
import { Composer } from "./components/composer.tsx";
import { ComposerSettingsSection } from "./components/composer-settings.tsx";
import type { MentionCandidate, MentionResults } from "./components/mention-popover.tsx";
import { createDrafts } from "./draft.ts";
import {
  type ComposerInjected,
  type ComposerSettingsInjected,
  INPUT_MAX_LENGTH,
  MAX_ATTACHMENTS_PER_PLACE,
} from "./entries.ts";
import { enUS } from "./locales/en-US.ts";
import { zhCN } from "./locales/zh-CN.ts";
import { createComposerFlow } from "./send.ts";
import { ComposerService } from "./service.ts";
import {
  DEFAULT_LARGE_PASTE_CHARS,
  DEFAULT_LARGE_PASTE_LINES,
  LARGE_PASTE_CHARS_SETTING,
  LARGE_PASTE_LINES_SETTING,
  largePasteCharsSchema,
  largePasteLinesSchema,
  MID_TURN_SEND_MODE_SETTING,
  midTurnSendModeSchema,
  SEND_KEY_SETTING,
  sendKeySchema,
} from "./settings.ts";
import { scoreSlashMatch } from "./slash.ts";
import { COMPOSER_CHILDREN } from "./slots.ts";
import {
  type ComposerQuote,
  type ComposerService as ComposerServiceContract,
  composeMessageWithQuotes,
  type SlashCommandItem,
} from "./types.ts";
import { createComposerViewStore, placeKey, samePlace } from "./view-store.ts";

export type { ComposerControlProps, ComposerHeaderProps, ComposerNoticeProps } from "./slots.ts";
export type {
  ComposerQuote,
  ComposerQuoteKind,
  ComposerService,
  SlashCommandGroup,
  SlashCommandItem,
  SlashCommandProvider,
} from "./types.ts";

declare module "@deepseek-ai/cordis" {
  interface Context {
    composer: ComposerServiceContract;
  }
}

export const name = "composer";
export const inject = ["host", "sessions", "models", "shell", "native", "settings", "slots", "commands", "i18n"];

export const Config = z.strictObject({});

/** Maximum pasted-text payload kept inline inside `UserAttachment` (32 KiB; larger spills to disk-only resource). */
const INLINE_PASTE_MAX_BYTES = 32 * 1024;
/** Maximum single attachment byte size (25 MiB — checked BEFORE reading into renderer memory). */
const MAX_ATTACHMENT_BYTES = 25 * 1024 * 1024;
/** Only formats decoded by Host image pipeline and supported by LLM vision APIs (.bmp/.svg stay `"file"`). */
const SUPPORTED_IMAGE_MIME = new Set(["image/png", "image/jpeg", "image/gif", "image/webp"]);
const IMAGE_EXT_RE = /\.(png|jpe?g|webp|gif)$/i;

function bytesToBase64(bytes: Uint8Array): string {
  const chunks: string[] = [];
  const step = 0x8000;
  for (let i = 0; i < bytes.length; i += step) {
    chunks.push(String.fromCharCode(...bytes.subarray(i, i + step)));
  }
  return btoa(chunks.join(""));
}

function isImagePathOrMime(name: string, mimeType?: string): boolean {
  if (mimeType !== undefined && mimeType !== "") {
    return SUPPORTED_IMAGE_MIME.has(mimeType.toLowerCase());
  }
  return IMAGE_EXT_RE.test(name);
}

function toAttachment(
  resource: ResourceMeta,
  kind: "image" | "paste" | "file",
  extra?: { inlineText?: string; lineCount?: number; charCount?: number },
): UserAttachment {
  return {
    resourceId: resource.id,
    kind,
    filename: resource.filename,
    mimeType: resource.mimeType,
    sizeBytes: resource.sizeBytes,
    ...(resource.width !== null ? { width: resource.width } : {}),
    ...(resource.height !== null ? { height: resource.height } : {}),
    ...(extra?.inlineText !== undefined ? { inlineText: extra.inlineText } : {}),
    ...(extra?.lineCount !== undefined ? { lineCount: extra.lineCount } : {}),
    ...(extra?.charCount !== undefined ? { charCount: extra.charCount } : {}),
  };
}

/** Creates the view store and the flows, follows the current place, and registers the commands and the input area. */
export function apply(ctx: Context, _config: z.output<typeof Config>): void {
  const logger = ctx.logger;
  const host = ctx.host;
  const sessions = ctx.sessions;
  const models = ctx.models;
  const shell = ctx.shell;
  const native = ctx.native;
  const settings = ctx.settings;
  const i18n = ctx.i18n;
  i18n.register("zh-CN", zhCN);
  i18n.register("en-US", enUS);

  settings.define(SEND_KEY_SETTING, { schema: sendKeySchema, default: "enter" });
  settings.define(MID_TURN_SEND_MODE_SETTING, { schema: midTurnSendModeSchema, default: "steer" });
  settings.define(LARGE_PASTE_CHARS_SETTING, {
    schema: largePasteCharsSchema,
    default: DEFAULT_LARGE_PASTE_CHARS,
  });
  settings.define(LARGE_PASTE_LINES_SETTING, {
    schema: largePasteLinesSchema,
    default: DEFAULT_LARGE_PASTE_LINES,
  });
  const sendKey = settings.source(SEND_KEY_SETTING);
  const midTurnSendMode = settings.source(MID_TURN_SEND_MODE_SETTING);
  const largePasteChars = settings.source(LARGE_PASTE_CHARS_SETTING);
  const largePasteLines = settings.source(LARGE_PASTE_LINES_SETTING);

  const store = createComposerViewStore();
  const loadingThumbs = new Set<ResourceId>();
  let lastAttachments = store.getSnapshot().attachmentsByPlace;
  ctx.effect(() =>
    store.subscribe(() => {
      const current = store.getSnapshot();
      if (lastAttachments === current.attachmentsByPlace) return;
      lastAttachments = current.attachmentsByPlace;
      if (Object.keys(current.thumbnails).length) store.actions.trimThumbnails();
    }),
  );

  const hydrateThumbnail = (resourceId: ResourceId): void => {
    if (store.getSnapshot().thumbnails[resourceId] !== undefined || loadingThumbs.has(resourceId)) return;
    loadingThumbs.add(resourceId);
    void host
      .request("resource/readImageDataUrl", { resourceId, maxDimension: 160 })
      .then((res) => {
        store.actions.setThumbnail(resourceId, res.dataUrl);
      })
      .catch(() => {
        // Ignored if resource vanished or connection closed.
      })
      .finally(() => {
        loadingThumbs.delete(resourceId);
      });
  };

  const drafts = createDrafts({
    request: (method, params) => host.request(method, params),
    store,
    setTimeout: (callback, ms) => setTimeout(callback, ms),
    clearTimeout: (timer) => clearTimeout(timer),
    logWarn: (message, fields) => logger.warn(message, fields),
    onDraftAttachmentsLoaded: (attachments) => {
      for (const att of attachments) {
        if (att.kind === "image") hydrateThumbnail(att.resourceId);
      }
    },
  });
  const flow = createComposerFlow({
    followOwnTurn: (sessionId, turnId) => sessions.followOwnTurn(sessionId, turnId),
    request: (method, params) => host.request(method, params),
    store,
    drafts,
    current: () => sessions.currentSource.getSnapshot(),
    panes: () => sessions.panesSource.getSnapshot(),
    focusedTarget: () => {
      if (typeof document === "undefined") return null;
      const activeEl = document.activeElement;
      if (!(activeEl instanceof Element)) return null;
      const rawId = activeEl.closest<HTMLElement>("[data-composer-session-id]")?.dataset.composerSessionId;
      if (rawId === undefined || !isId("ses", rawId)) return null;
      return { kind: "session", sessionId: rawId };
    },
    open: (sessionId) => sessions.open(sessionId),
    openFromTarget: (from, sessionId) => {
      const panes = sessions.panesSource.getSnapshot();
      if (panes.secondary !== null && samePlace(panes.secondary.target, from)) {
        sessions.openInSplit(sessionId);
      } else if (samePlace(panes.primary.target, from)) {
        if (panes.activePane !== "primary") sessions.focusPane("primary");
        sessions.open(sessionId);
      }
    },
    connected: () => host.connection.getSnapshot().state === "connected",
    inWorkbench: () => shell.view.getSnapshot() === "workbench",
    modelsStatus: () => models.status,
    selectionFor: (target) => models.selectionFor(target),
    defaultSelection: () => models.defaultSelection(),
    midTurnSendMode: () => settings.get(MID_TURN_SEND_MODE_SETTING) ?? "steer",
    hasExternalExecutor: (target) => target.kind === "session" && sessions.get(target.sessionId)?.executor != null,
    beforeFirstTurn: (input) => composerService.runBeforeFirstTurn(input),
  });
  const composerService = new ComposerService(ctx, {
    store,
    drafts,
    currentSource: sessions.currentSource,
    focus: () => flow.focus(),
  });

  // Built-in slash commands always available in the unified `/` menu.
  composerService.registerSlashProvider(({ target, query }) => {
    const builtins: SlashCommandItem[] = [
      {
        id: "builtin:new",
        name: "new",
        group: "builtin",
        description: i18n.t("composer.slash.builtinNew"),
        run: ({ target: activeTarget }) => {
          const projectId =
            activeTarget.kind === "new"
              ? activeTarget.projectId
              : (sessions.list().find((s) => s.id === activeTarget.sessionId)?.projectId ?? null);
          sessions.openNew(projectId);
        },
      },
      {
        id: "builtin:settings",
        name: "settings",
        group: "builtin",
        description: i18n.t("composer.slash.builtinSettings"),
        run: () => {
          void ctx.commands.run("settings.open");
        },
      },
    ];
    if (target.kind === "session") {
      const sid = target.sessionId;
      builtins.push(
        {
          id: "builtin:compact",
          name: "compact",
          group: "builtin",
          description: i18n.t("composer.slash.builtinCompact"),
          run: async () => {
            try {
              await host.request("session/compact", { sessionId: sid });
              toast(i18n.t("composer.slash.builtinCompactDone"));
            } catch {
              toast.error(i18n.t("composer.slash.builtinCompactFailed"));
            }
          },
        },
        {
          id: "builtin:refresh-prompt",
          name: "refresh-prompt",
          group: "builtin",
          description: i18n.t("composer.slash.builtinRefreshPrompt"),
          run: async () => {
            try {
              const res = await host.request("session/refreshPrompt", { sessionId: sid });
              toast(
                res.updated
                  ? i18n.t("composer.slash.builtinRefreshDone")
                  : i18n.t("composer.slash.builtinRefreshUnchanged"),
              );
            } catch {
              toast.error(i18n.t("composer.slash.builtinRefreshFailed"));
            }
          },
        },
      );
    }
    return builtins.filter((item) => scoreSlashMatch(item.name, item.description, query) >= 0);
  });

  const canModifyAttachments = (target: Target): boolean => {
    if (host.connection.getSnapshot().state !== "connected") return false;
    const snap = store.getSnapshot();
    const key = placeKey(target);
    if (snap.places[key]?.sending === true) return false;
    return true;
  };

  const remainingCapacity = (target: Target): number => {
    const state = store.getSnapshot();
    const key = placeKey(target);
    return Math.max(
      0,
      MAX_ATTACHMENTS_PER_PLACE -
        (state.attachmentsByPlace[key]?.length ?? 0) -
        (state.places[key]?.staging?.length ?? 0),
    );
  };

  type Upload = { name: string; run: () => Promise<UserAttachment>; paste?: string; quotes?: readonly ComposerQuote[] };
  const stageUploads = async (target: Target, uploads: readonly Upload[]) => {
    if (!canModifyAttachments(target)) return;
    const key = placeKey(target);
    const pending = uploads.slice(0, remainingCapacity(target)).map((item) => ({ ...item, id: crypto.randomUUID() }));
    if (pending.length < uploads.length)
      toast.warning(i18n.t("composer.attach.maxReached", { max: MAX_ATTACHMENTS_PER_PLACE }));
    if (!pending.length) return;
    store.actions.ensure(target);
    store.actions.beginStaging(
      key,
      pending.map(({ id, name }) => ({ id, name })),
    );
    const reserved = (id: string) => store.getSnapshot().places[key]?.staging?.some((item) => item.id === id);
    for (const upload of pending) {
      if (!reserved(upload.id)) continue;
      try {
        const attachment = await upload.run();
        if (!reserved(upload.id)) continue;
        if ((store.getSnapshot().attachmentsByPlace[key]?.length ?? 0) >= MAX_ATTACHMENTS_PER_PLACE) {
          toast.warning(i18n.t("composer.attach.maxReached", { max: MAX_ATTACHMENTS_PER_PLACE }));
          continue;
        }
        if (upload.quotes && store.getSnapshot().quotesByPlace[key] !== upload.quotes) {
          toast.warning(i18n.t("composer.input.quotesChanged"));
          continue;
        }
        store.actions.addAttachment(key, attachment);
        if (upload.quotes) store.actions.clearQuotes(key);
        if (attachment.kind === "image") hydrateThumbnail(attachment.resourceId);
        drafts.save(target);
      } catch (error) {
        logger.warn("failed to prepare attachment", { name: upload.name, error });
        if (upload.paste && reserved(upload.id)) {
          const text = store.getSnapshot().places[key]?.text ?? "";
          const restored = text ? `${text}\n${upload.paste}` : upload.paste;
          if (restored.length <= INPUT_MAX_LENGTH) {
            drafts.change(target, restored, false);
            toast.warning(i18n.t("composer.attach.pasteRestored"));
            continue;
          }
        }
        toast.error(i18n.t("composer.attach.uploadFailed", { name: upload.name }));
      } finally {
        store.actions.finishStaging(key, upload.id);
      }
    }
  };

  const onAttachFiles = async (target: Target, files: readonly File[]) => {
    const uploads: Upload[] = [];
    for (const file of files) {
      const name = file.name || "file";
      if (file.size > MAX_ATTACHMENT_BYTES) {
        toast.warning(i18n.t("composer.attach.fileTooLarge", { name }));
        continue;
      }
      const image = isImagePathOrMime(file.name, file.type);
      const kind = image ? "image" : "file";
      uploads.push({
        name,
        run: async () => {
          const filePath = native.files.getPathForFile(file);
          if (filePath) {
            const { resource } = await host.request("resource/stageFile", { filePath, kind });
            return toAttachment(resource, kind);
          }
          const { resource } = await host.request("resource/stageUpload", {
            dataBase64: bytesToBase64(new Uint8Array(await file.arrayBuffer())),
            kind,
            mimeType: file.type || (image ? "image/png" : "application/octet-stream"),
            filename: file.name || (image ? "clipboard.png" : "attachment"),
          });
          return toAttachment(resource, kind);
        },
      });
    }
    await stageUploads(target, uploads);
  };

  const onPickFiles = async (target: Target) => {
    if (!canModifyAttachments(target)) return;
    if (remainingCapacity(target) <= 0) {
      toast.warning(i18n.t("composer.attach.maxReached", { max: MAX_ATTACHMENTS_PER_PLACE }));
      return;
    }
    const picker = { id: crypto.randomUUID(), name: i18n.t("composer.attach.pickTitle") };
    const key = placeKey(target);
    store.actions.ensure(target);
    store.actions.beginStaging(key, [picker]);
    let paths: string[];
    try {
      paths = await native.dialog.pickFiles({ title: picker.name, multiple: true });
      if (!store.getSnapshot().places[key]?.staging?.some((item) => item.id === picker.id)) return;
    } catch (error) {
      logger.warn("file picker failed", { error });
      toast.error(i18n.t("composer.attach.uploadFailed", { name: picker.name }));
      return;
    } finally {
      store.actions.finishStaging(key, picker.id);
    }
    await stageUploads(
      target,
      paths.map((filePath) => {
        const name = filePath.split(/[/\\]/).pop() ?? filePath;
        const kind = isImagePathOrMime(name) ? "image" : "file";
        return {
          name,
          run: async () => {
            const { resource } = await host.request("resource/stageFile", { filePath, kind });
            return toAttachment(resource, kind);
          },
        };
      }),
    );
  };

  const onPasteLargeText = async (target: Target, text: string, quotes?: readonly ComposerQuote[]) => {
    const name = quotes ? "references.md" : "paste.txt";
    const bytes = new TextEncoder().encode(text);
    if (bytes.byteLength > MAX_ATTACHMENT_BYTES) {
      toast.warning(i18n.t("composer.attach.fileTooLarge", { name }));
      return;
    }
    const lineCount = text.split(/\r?\n/).length;
    const charCount = text.length;
    await stageUploads(target, [
      {
        name,
        ...(quotes ? { quotes } : { paste: text }),
        run: async () => {
          const { resource } = await host.request("resource/stageUpload", {
            dataBase64: bytesToBase64(bytes),
            kind: "paste",
            mimeType: "text/plain",
            filename: name,
            meta: { lineCount, charCount },
          });
          return toAttachment(resource, "paste", {
            ...(bytes.byteLength <= INLINE_PASTE_MAX_BYTES ? { inlineText: text } : {}),
            lineCount,
            charCount,
          });
        },
      },
    ]);
  };

  const onRemoveAttachment = (target: Target, resourceId: ResourceId): void => {
    store.actions.removeAttachment(placeKey(target), resourceId);
    drafts.save(target);
  };

  const onRemoveQuote = (target: Target, quoteId: string): void => {
    store.actions.removeQuote(placeKey(target), quoteId);
    drafts.save(target);
  };

  const onClearQuotes = (target: Target): void => {
    store.actions.clearQuotes(placeKey(target));
    drafts.save(target);
  };

  const onReadResourceText: ComposerInjected["onReadResourceText"] = (resourceId, offsetBytes, maxBytes) =>
    host.request("resource/readText", { resourceId, offsetBytes, maxBytes }).catch((error) => {
      logger.warn("paste page read failed", { resourceId, offsetBytes, error });
      return null;
    });

  const onQueryMentions: ComposerInjected["onQueryMentions"] = async ({
    target,
    query,
    dirPrefix,
    refresh,
    signal,
    preview,
  }) => {
    const currentSessionId = target.kind === "session" ? target.sessionId : null;
    const projectId = target.kind === "new" ? target.projectId : (sessions.get(target.sessionId)?.projectId ?? null);
    const files: MentionCandidate[] = [];
    const others: MentionCandidate[] = [];
    let failed = false;
    let partial: MentionResults["partial"];
    let truncated = false;
    const snapshot = (): MentionResults => ({ candidates: [...files, ...others], failed, truncated, partial });
    const readFiles = async (initial: boolean): Promise<void> => {
      if (!currentSessionId && !projectId) return;
      const result = await host.request(
        "reference/listFiles",
        {
          ...(currentSessionId ? { sessionId: currentSessionId } : {}),
          projectId,
          query,
          ...(dirPrefix === undefined ? {} : { dirPrefix }),
          limit: 20,
          preview: initial,
          refresh: initial && refresh,
        },
        { signal },
      );
      if (signal.aborted) return;
      files.length = 0;
      for (const entry of result.entries)
        files.push(entry.kind === "dir" ? { kind: "dir", entry } : { kind: "file", entry });
      partial = result.partial;
      truncated = result.truncated;
      if (files.length) preview(snapshot());
      if (initial && partial === "indexing") await readFiles(false);
    };
    const [fileResult, externalResult, sessionResult] = await Promise.allSettled([
      readFiles(true),
      dirPrefix === undefined
        ? host.request("reference/listExternal", { projectId, query, limit: 8 }, { signal })
        : undefined,
      dirPrefix === undefined
        ? host.request(
            "reference/listSessions",
            { query, ...(currentSessionId ? { excludeSessionId: currentSessionId } : {}), limit: 6 },
            { signal },
          )
        : undefined,
    ]);
    signal.throwIfAborted();
    if (fileResult.status === "rejected") {
      failed = true;
      partial = undefined;
    }
    if (externalResult.status === "rejected") failed = true;
    else if (externalResult.value) {
      if (externalResult.value.failed) failed = true;
      for (const entry of externalResult.value.entries) others.push({ kind: "external", entry });
    }
    if (sessionResult.status === "rejected") failed = true;
    else if (sessionResult.value) {
      for (const entry of sessionResult.value.sessions) others.push({ kind: "session", entry });
    }
    return snapshot();
  };

  // Follow all visible panes (primary, secondary, and right aside panel) independently so switching focus never steals drafts.
  let prevPrimary: Target | null = null;
  let prevSecondary: Target | null = null;
  let prevAside: Target | null = null;
  const syncPane = (from: Target | null, to: Target | null, otherTargets: readonly (Target | null)[]): void => {
    if (samePlace(from, to)) return;
    const fromStillMounted = from !== null && otherTargets.some((other) => samePlace(other, from));
    if (from !== null && !fromStillMounted) {
      store.actions.setError(placeKey(from), null);
      drafts.save(from);
    }
    if (to !== null) {
      // Carry draft across "new" project switches only within the same pane when `from` is not mounted elsewhere.
      drafts.enter(to, from !== null && !fromStillMounted ? from : null);
      for (const item of store.getSnapshot().attachmentsByPlace[placeKey(to)] ?? []) {
        if (item.kind === "image") hydrateThumbnail(item.resourceId);
      }
      if (to.kind === "session") void flow.refreshQueue(to.sessionId);
    }
  };
  const followPanes = (): void => {
    const panes = sessions.panesSource.getSnapshot();
    const nextPrimary = panes.primary.target;
    const nextSecondary = panes.secondary?.target ?? null;
    const nextAside = panes.aside?.target ?? null;
    const oldPrimary = prevPrimary;
    const oldSecondary = prevSecondary;
    const oldAside = prevAside;
    prevPrimary = nextPrimary;
    prevSecondary = nextSecondary;
    prevAside = nextAside;
    syncPane(oldPrimary, nextPrimary, [nextSecondary, nextAside]);
    syncPane(oldSecondary, nextSecondary, [nextPrimary, nextAside]);
    syncPane(oldAside, nextAside, [nextPrimary, nextSecondary]);
  };
  followPanes();
  ctx.effect(() => sessions.panesSource.subscribe(followPanes));
  // Connected, at first and again: unsaved drafts are sent, and every visible pane's draft & queue are synced.
  host.onConnected(() => {
    const panes = sessions.panesSource.getSnapshot();
    const visible = [panes.primary.target, panes.secondary?.target ?? null, panes.aside?.target ?? null].filter(
      (t): t is Target => t !== null,
    );
    if (visible.length === 0) {
      drafts.connected(null);
      return;
    }
    for (const target of visible) {
      drafts.connected(target);
      if (target.kind === "session") void flow.refreshQueue(target.sessionId);
    }
  });
  // Live Steer/Queue updates from Host.
  host.onNotification("draft/updated", ({ sessionId, revision }) => drafts.updated(sessionId, revision));
  host.onNotification("session/queueUpdated", ({ sessionId, messages }) => {
    store.actions.setSessionQueue(sessionId, messages);
  });
  host.onNotification("session/queueBlocked", ({ sessionId, text: blockedText, attachments: blockedAtts, reason }) => {
    const target: Target = { kind: "session", sessionId };
    const key = placeKey(target);
    const hasBlocked = blockedText !== "" || (blockedAtts?.length ?? 0) > 0;
    if (!hasBlocked) {
      toast.warning(i18n.t("composer.queue.blockedByHook", { reason }));
      return;
    }
    const hydrateBlocked = (): void => {
      if (blockedAtts === undefined) return;
      for (const att of blockedAtts) {
        if (att.kind === "image") hydrateThumbnail(att.resourceId);
      }
    };
    const restoreIntoLoaded = (): boolean => {
      const latest = store.getSnapshot();
      const currentText = latest.places[key]?.text ?? "";
      const currentAtts = latest.attachmentsByPlace[key] ?? [];
      if (currentText.trim() !== "" || currentAtts.length > 0) return false;
      store.actions.ensure(target);
      if (blockedText !== "") drafts.change(target, blockedText, false);
      if (blockedAtts !== undefined && blockedAtts.length > 0) {
        store.actions.setAttachments(key, blockedAtts);
        hydrateBlocked();
      }
      drafts.save(target);
      return true;
    };
    if (store.getSnapshot().places[key]?.loaded === true) {
      toast.warning(
        i18n.t(restoreIntoLoaded() ? "composer.queue.blockedRestored" : "composer.queue.blockedByHook", { reason }),
      );
      return;
    }
    void host
      .request("draft/get", { target })
      .then(async (disk) => {
        const latest = store.getSnapshot();
        if (latest.places[key]?.loaded === true) {
          toast.warning(
            i18n.t(restoreIntoLoaded() ? "composer.queue.blockedRestored" : "composer.queue.blockedByHook", { reason }),
          );
          return;
        }
        const localText = latest.places[key]?.text ?? "";
        const localAtts = latest.attachmentsByPlace[key] ?? [];
        const diskEmpty = disk.text.trim() === "" && (disk.attachments?.length ?? 0) === 0;
        const localEmpty = localText.trim() === "" && localAtts.length === 0;
        if (!diskEmpty || !localEmpty) {
          toast.warning(i18n.t("composer.queue.blockedByHook", { reason }));
          return;
        }
        const saved = await host.request("draft/set", {
          target,
          expectedRevision: disk.revision,
          text: blockedText,
          ...(blockedAtts !== undefined && blockedAtts.length > 0 ? { attachments: [...blockedAtts] } : {}),
        });
        const after = store.getSnapshot();
        if (
          after.places[key]?.loaded === true &&
          (after.places[key]?.text ?? "").trim() === "" &&
          (after.attachmentsByPlace[key]?.length ?? 0) === 0
        ) {
          store.actions.saved(key, blockedText, saved.revision);
          if (blockedText !== "") {
            store.actions.setText(key, blockedText);
          }
          if (blockedAtts !== undefined && blockedAtts.length > 0) {
            store.actions.setAttachments(key, blockedAtts);
            store.actions.attachmentsSaved(key, blockedAtts);
            hydrateBlocked();
          }
        }
        toast.warning(i18n.t("composer.queue.blockedRestored", { reason }));
      })
      .catch(() => {
        toast.warning(i18n.t("composer.queue.blockedByHook", { reason }));
      });
  });
  // A deleted session takes its draft and queue mirror with it.
  ctx.effect(() =>
    watchRemoved(
      sessions.listSource,
      () => sessions.list().map((session) => session.id),
      (id) => {
        drafts.sessionRemoved(id);
        store.actions.dropSessionQueue(id);
      },
    ),
  );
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
    sessions.panesSource,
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
          panes: sessions.panesSource,
          sessions: sessions.listSource,
          connection: host.connection,
          models: models.stateSource,
          selection: (target) => models.selectionSource(target),
          stopCommand,
          sendKey,
          midTurnSendMode,
          largePasteChars,
          largePasteLines,
        },
        onChange: (target, text, composing) => drafts.change(target, text, composing),
        onBlur: (target) => drafts.save(target),
        onResolveDraft: (target, choice) => drafts.resolve(target, choice),
        onSend: (target) => void flow.send(target),
        onEnqueue: (target, mode) => void flow.enqueue(mode, target),
        onUpdateQueued: flow.updateQueued,
        onRemoveQueued: (sessionId, messageId) => void flow.removeQueued(sessionId, messageId),
        onPromoteQueued: (sessionId, messageId, mode) => void flow.promoteQueued(sessionId, messageId, mode),
        onStop: (target) => void flow.stop(target),
        onDismissError: flow.dismissError,
        onAttachFiles,
        onPickFiles,
        onPasteLargeText,
        onRemoveAttachment,
        onRemoveQuote,
        onClearQuotes,
        onAttachQuotes: async (target) => {
          const quotes = store.getSnapshot().quotesByPlace[placeKey(target)];
          if (quotes?.length) await onPasteLargeText(target, composeMessageWithQuotes(quotes, ""), quotes);
        },
        onReadResourceText,
        getFreshDraft: (target) => {
          const snap = store.getSnapshot();
          const key = placeKey(target);
          return {
            text: snap.places[key]?.text ?? "",
            sending: snap.places[key]?.sending === true,
            attachments: snap.attachmentsByPlace[key] ?? [],
          };
        },
        onQueryMentions,
        onQuerySlash: (input) => composerService.querySlashCommands(input),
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
        sources: { connection: host.connection, sendKey, midTurnSendMode, largePasteChars, largePasteLines },
        onSelectSendKey: (mode) => settings.set(SEND_KEY_SETTING, mode),
        onSelectMidTurnSendMode: (mode) => settings.set(MID_TURN_SEND_MODE_SETTING, mode),
        onSetLargePasteChars: (chars) => settings.set(LARGE_PASTE_CHARS_SETTING, chars),
        onSetLargePasteLines: (lines) => settings.set(LARGE_PASTE_LINES_SETTING, lines),
      }),
    },
    ComposerSettingsSection,
  );
}
