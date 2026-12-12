// Desktop plugin `artifacts`: right workbench full-screen viewer for strictly sandboxed HTML / SVG Artifacts.

import { type Context, Service } from "@deepseek-ai/cordis";
import type {} from "@sokami/desktop-commands";
import type {} from "@sokami/desktop-composer";
import type {} from "@sokami/desktop-i18n";
import type {} from "@sokami/desktop-native";
import type {} from "@sokami/desktop-panel";
import { createStore } from "@sokami/store";
import { toast } from "@sokami/ui-desktop/components/sonner";
import type { ArtifactDescriptor, ArtifactKind, ArtifactRuntimeError } from "@sokami/ui-desktop/lib/artifact-sandbox";
import { z } from "zod";
import { ArtifactPanelTab, type ArtifactPanelTabDeps } from "./components/artifact-panel-tab.tsx";
import { enUS } from "./locales/en-US.ts";
import { zhCN } from "./locales/zh-CN.ts";

/** Inline small artifacts in `tab.params` so tabs survive restart; keep large ones in bounded memory cache. */
const MAX_PERSISTED_CODE_CHARS = 32_768;
const MAX_CACHED_ARTIFACTS = 32;

export const ARTIFACT_TAB_KIND = "artifact";
export const OPEN_ARTIFACT_COMMAND = "artifacts.open";

export interface ArtifactsServiceContract {
  open(artifact: ArtifactDescriptor): string;
}

declare module "@deepseek-ai/cordis" {
  interface Context {
    artifacts: ArtifactsServiceContract;
  }
}

declare module "@sokami/desktop-commands" {
  interface CommandMap {
    "artifacts.open": ArtifactDescriptor;
  }
}

function stableHashKey(kind: ArtifactKind, title: string, code: string): string {
  // Fast deterministic FNV-1a 32-bit hash so re-opening the same artifact focuses its existing tab.
  let h = 0x811c9dc5;
  const input = `${kind}\0${title}\0${code}`;
  for (let i = 0; i < input.length; i += 1) {
    h ^= input.charCodeAt(i);
    h = Math.imul(h, 0x01000193);
  }
  return `${kind}-${(h >>> 0).toString(16)}`;
}

class ArtifactsService extends Service implements ArtifactsServiceContract {
  private readonly openImpl: (artifact: ArtifactDescriptor) => string;

  constructor(ctx: Context, openImpl: (artifact: ArtifactDescriptor) => string) {
    super(ctx, "artifacts");
    this.openImpl = openImpl;
  }

  open(artifact: ArtifactDescriptor): string {
    return this.openImpl(artifact);
  }
}

export const name = "artifacts";
export const inject = ["panel", "commands", "composer", "native", "i18n"] as const;
export const Config = z.strictObject({});

/** Registers the `artifact` workbench tab kind, `artifacts.open` command, and `ctx.artifacts` service. */
export function apply(ctx: Context, _config: z.output<typeof Config>): void {
  const { panel, commands, composer, native, i18n } = ctx;
  i18n.register("zh-CN", zhCN);
  i18n.register("en-US", enUS);

  const artifactsStore = createStore<Readonly<Record<string, ArtifactDescriptor>>>({});
  const cacheOrder: string[] = [];

  const rememberArtifact = (key: string, artifact: ArtifactDescriptor): void => {
    const existingIdx = cacheOrder.indexOf(key);
    if (existingIdx !== -1) cacheOrder.splice(existingIdx, 1);
    cacheOrder.push(key);
    artifactsStore.update((prev) => {
      const next: Record<string, ArtifactDescriptor> = { ...prev, [key]: artifact };
      while (cacheOrder.length > MAX_CACHED_ARTIFACTS) {
        const evicted = cacheOrder.shift();
        if (evicted !== undefined && evicted !== key) delete next[evicted];
      }
      return next;
    });
  };

  const openArtifact = (artifact: ArtifactDescriptor): string => {
    // Keep raw trimmed title (empty when untitled) for `stableHashKey` and omit `tab.title`/`params.title`
    // so untitled tabs localize dynamically on locale switch without spawning duplicate tabs.
    const rawTitle = artifact.title.trim().slice(0, 60);
    const normalized: ArtifactDescriptor = { kind: artifact.kind, title: rawTitle, code: artifact.code };
    const key = stableHashKey(normalized.kind, normalized.title, normalized.code);
    rememberArtifact(key, normalized);
    panel.open({
      kind: ARTIFACT_TAB_KIND,
      key,
      ...(rawTitle !== "" ? { title: rawTitle } : {}),
      params: {
        kind: normalized.kind,
        ...(rawTitle !== "" ? { title: rawTitle } : {}),
        ...(normalized.code.length <= MAX_PERSISTED_CODE_CHARS ? { code: normalized.code } : {}),
      },
      reveal: true,
    });
    return key;
  };

  const deps: ArtifactPanelTabDeps = {
    artifactsSource: artifactsStore,
    t: i18n.t,
    onCopy: async (text) => {
      try {
        await navigator.clipboard.writeText(text);
        toast.success(i18n.t("artifacts.action.copied"));
        return true;
      } catch {
        toast.error(i18n.t("artifacts.action.copyFailed"));
        return false;
      }
    },
    onSave: async (filename, kind, content) => {
      try {
        const filter =
          kind === "svg"
            ? { name: i18n.t("artifacts.filter.svg"), extensions: ["svg"] }
            : { name: i18n.t("artifacts.filter.html"), extensions: ["html", "htm"] };
        const saved = await native.dialog.saveTextFile({
          title: i18n.t("artifacts.action.download"),
          defaultPath: filename,
          content,
          filters: [filter],
        });
        if (saved !== null) {
          toast.success(i18n.t("artifacts.action.saved", { path: saved }));
        }
      } catch {
        toast.error(i18n.t("artifacts.action.saveFailed"));
      }
    },
    onQuoteErrors: (title: string, errors: readonly ArtifactRuntimeError[]) => {
      if (errors.length === 0) return;
      const lines = errors.map((err) => {
        const where =
          err.line === undefined
            ? ""
            : i18n.t("artifacts.error.location", {
                location: err.column === undefined ? String(err.line) : `${err.line}:${err.column}`,
              });
        return `- ${err.message}${where}`.replaceAll(/\r?\n/g, "\n>   ");
      });
      const markdown = `> **${i18n.t("artifacts.error.quoteHeading")}** (${title.replace(/[\r\n]+/g, " ")})\n>\n${lines.map((l) => `> ${l}`).join("\n")}`;
      composer.addQuote({
        id: `artifact-err-${title}`,
        kind: "diagnostic",
        label: i18n.t("artifacts.error.quoteLabel", { count: errors.length }),
        detail: title,
        markdown,
      });
      composer.focus();
      toast.success(i18n.t("artifacts.error.quoteSent"));
    },
  };

  panel.registerKind<ArtifactPanelTabDeps>({
    kind: ARTIFACT_TAB_KIND,
    icon: "AppWindow",
    title: (params) => {
      const raw = typeof params.title === "string" && params.title.trim() !== "" ? params.title : undefined;
      if (raw !== undefined) return raw;
      return i18n.t(params.kind === "svg" ? "artifacts.defaultTitle.svg" : "artifacts.defaultTitle.html");
    },
    component: ArtifactPanelTab,
    deps,
  });

  commands.register({
    id: OPEN_ARTIFACT_COMMAND,
    title: "artifacts.command.open",
    requiresArgs: true,
    allowCustomKeybinding: false,
    run: (artifact) => {
      openArtifact(artifact);
    },
  });

  new ArtifactsService(ctx, openArtifact);
}
