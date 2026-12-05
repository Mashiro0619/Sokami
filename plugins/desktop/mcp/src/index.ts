// Desktop plugin `mcp`: Settings page for MCP servers & `web_fetch`, plus Composer `/` slash provider for MCP Prompts.

import type { Context } from "@deepseek-ai/cordis";
import type { ProjectId } from "@sokami/contracts";
// Type only: brings in desktop services, slots, and Host protocol declarations.
import type { SlashCommandItem } from "@sokami/desktop-composer";
import type {} from "@sokami/desktop-connection";
import type {} from "@sokami/desktop-i18n";
import type {} from "@sokami/desktop-native";
import type { Target } from "@sokami/desktop-sessions";
import type {} from "@sokami/desktop-settings";
import type {} from "@sokami/desktop-shell";
import type {} from "@sokami/desktop-slots";
import type { McpPromptInfo, McpServerConfig, McpToolLoadingMode } from "@sokami/host-mcp/protocol";
import type {} from "@sokami/host-tool-web/protocol";
import { createStore } from "@sokami/store";
import { toast } from "@sokami/ui-desktop/components/sonner";
import { z } from "zod";
import { McpSettingsPage, type McpViewState } from "./components/mcp-settings-page.tsx";
import { type PendingPromptArgs, PromptArgsDialog } from "./components/prompt-args-dialog.tsx";
import { enUS } from "./locales/en-US.ts";
import { zhCN } from "./locales/zh-CN.ts";

export const name = "mcp";
export const inject = ["host", "sessions", "composer", "native", "settings", "slots", "i18n"];
export const Config = z.strictObject({});

function matchesPrompt(prompt: McpPromptInfo, query: string): boolean {
  const q = query.trim().toLowerCase();
  if (q === "") return true;
  const full = `mcp:${prompt.serverName}:${prompt.name}`.toLowerCase();
  return full.includes(q) || (prompt.description?.toLowerCase().includes(q) ?? false);
}

export function apply(ctx: Context, _config: z.output<typeof Config>): void {
  const host = ctx.host;
  const sessions = ctx.sessions;
  const composer = ctx.composer;
  const native = ctx.native;
  const settings = ctx.settings;
  const i18n = ctx.i18n;
  i18n.register("zh-CN", zhCN);
  i18n.register("en-US", enUS);

  const deferThresholdSrc = settings.source("mcp.deferThreshold");
  const webFetchEnabledSrc = settings.source("tool-web.enabled");
  const webFetchLocalhostSrc = settings.source("tool-web.allowLocalhost");
  const webFetchTunFakeIpSrc = settings.source("tool-web.allowTunFakeIp");

  const stateStore = createStore<McpViewState>({
    loading: false,
    servers: [],
    deferThreshold: deferThresholdSrc.getSnapshot() ?? 20,
    totalEnabledTools: 0,
    webFetchEnabled: webFetchEnabledSrc.getSnapshot() ?? true,
    webFetchAllowLocalhost: webFetchLocalhostSrc.getSnapshot() ?? false,
    webFetchAllowTunFakeIp: webFetchTunFakeIpSrc.getSnapshot() ?? false,
  });

  const syncSettingsIntoStore = (): void => {
    const prev = stateStore.getSnapshot();
    stateStore.set({
      ...prev,
      deferThreshold: deferThresholdSrc.getSnapshot() ?? prev.deferThreshold,
      webFetchEnabled: webFetchEnabledSrc.getSnapshot() ?? true,
      webFetchAllowLocalhost: webFetchLocalhostSrc.getSnapshot() ?? false,
      webFetchAllowTunFakeIp: webFetchTunFakeIpSrc.getSnapshot() ?? false,
    });
  };
  ctx.effect(() => deferThresholdSrc.subscribe(syncSettingsIntoStore));
  ctx.effect(() => webFetchEnabledSrc.subscribe(syncSettingsIntoStore));
  ctx.effect(() => webFetchLocalhostSrc.subscribe(syncSettingsIntoStore));
  ctx.effect(() => webFetchTunFakeIpSrc.subscribe(syncSettingsIntoStore));

  const connectedStore = createStore<boolean>(host.connection.getSnapshot().state === "connected");
  ctx.effect(() =>
    host.connection.subscribe(() => {
      connectedStore.set(host.connection.getSnapshot().state === "connected");
    }),
  );

  const resolveProjectId = (target?: Target | null): ProjectId | null => {
    const t = target ?? sessions.currentSource.getSnapshot().current;
    if (t === null) return null;
    if (t.kind === "new") return t.projectId;
    return sessions.list().find((s) => s.id === t.sessionId)?.projectId ?? null;
  };

  const promptArgsStore = createStore<PendingPromptArgs | null>(null);

  let cachedServersProjectId: ProjectId | null | undefined;
  let cachedPromptsProjectId: ProjectId | null | undefined;
  let cachedPrompts: McpPromptInfo[] = [];
  let reloadGen = 0;

  const reload = async (projectIdOverride?: ProjectId | null): Promise<void> => {
    if (host.connection.getSnapshot().state !== "connected") return;
    const gen = ++reloadGen;
    const projectId = projectIdOverride !== undefined ? projectIdOverride : resolveProjectId();
    cachedServersProjectId = projectId;
    stateStore.set({ ...stateStore.getSnapshot(), loading: true });
    try {
      const [serversRes, promptsRes] = await Promise.all([
        host.request("mcp/listServers", { projectId }),
        host.request("mcp/listPrompts", { projectId }).catch(() => ({ prompts: [] })),
      ]);
      if (gen !== reloadGen) return;
      cachedPromptsProjectId = projectId;
      cachedPrompts = promptsRes.prompts;
      const prev = stateStore.getSnapshot();
      stateStore.set({
        ...prev,
        loading: false,
        servers: serversRes.servers,
        deferThreshold: serversRes.deferThreshold,
        totalEnabledTools: serversRes.totalEnabledTools,
      });
    } catch {
      if (gen !== reloadGen) return;
      stateStore.set({ ...stateStore.getSnapshot(), loading: false });
    }
  };

  host.onConnected(() => {
    void reload();
  });
  host.onNotification("mcp/updated", () => {
    void reload();
  });
  ctx.effect(() =>
    sessions.currentSource.subscribe(() => {
      const nextProj = resolveProjectId();
      if (nextProj !== cachedServersProjectId) void reload(nextProj);
    }),
  );

  const insertMcpPrompt = async (
    prompt: McpPromptInfo,
    commandName: string,
    activeTarget: Target,
    args: Record<string, string>,
  ): Promise<void> => {
    try {
      const res = await host.request("mcp/getPrompt", {
        serverName: prompt.serverName,
        promptName: prompt.name,
        ...(Object.keys(args).length > 0 ? { args } : {}),
        projectId: resolveProjectId(activeTarget),
      });
      const body = res.messages
        .map((m) => m.text)
        .filter(Boolean)
        .join("\n\n");
      if (body !== "") {
        composer.insertText(body, activeTarget);
        toast(i18n.t("mcp.slash.promptInserted", { name: commandName }));
      }
    } catch (error) {
      toast.error(i18n.t("mcp.slash.promptFailed"));
      throw error;
    }
  };

  // Register connected MCP server Prompts into the unified Composer `/` menu.
  composer.registerSlashProvider(async ({ target, query }) => {
    if (host.connection.getSnapshot().state !== "connected") return [];
    const projectId = resolveProjectId(target);
    let prompts = cachedPrompts;
    if (projectId !== cachedPromptsProjectId) {
      try {
        const res = await host.request("mcp/listPrompts", { projectId });
        prompts = res.prompts;
        cachedPrompts = prompts;
        cachedPromptsProjectId = projectId;
      } catch {
        return [];
      }
    }
    const items: SlashCommandItem[] = [];
    for (const prompt of prompts) {
      if (!matchesPrompt(prompt, query)) continue;
      const commandName = `mcp:${prompt.serverName}:${prompt.name}`;
      items.push({
        id: `mcp-prompt:${prompt.serverName}:${prompt.name}`,
        name: commandName,
        group: "mcp",
        description: prompt.description ?? prompt.name,
        badge: i18n.t("mcp.slash.promptBadge", { server: prompt.serverName }),
        run: async ({ target: activeTarget }) => {
          const declaredArgs = prompt.arguments ?? [];
          if (declaredArgs.length > 0) {
            promptArgsStore.set({ prompt, commandName, target: activeTarget });
            return;
          }
          await insertMcpPrompt(prompt, commandName, activeTarget, {}).catch((error) => {
            toast.error(
              i18n.t("mcp.settings.actionFailed", {
                message: error instanceof Error ? error.message : String(error),
              }),
            );
          });
        },
      });
    }
    return items;
  });

  ctx.slots.register(
    {
      name: "shell.overlay",
      id: "mcp-prompt-args",
      order: 25,
      inject: () => ({
        sources: {
          pending: promptArgsStore,
        },
        onSubmit: async (pending: PendingPromptArgs, args: Record<string, string>) => {
          await insertMcpPrompt(pending.prompt, pending.commandName, pending.target, args);
        },
        onClose: () => promptArgsStore.set(null),
      }),
    },
    PromptArgsDialog,
  );

  let mcpDirty = false;
  ctx.effect(() =>
    settings.registerPageGuard("mcp", {
      isDirty: () => mcpDirty,
      discard: () => {
        mcpDirty = false;
      },
    }),
  );

  ctx.slots.register(
    {
      name: "settings.page",
      key: "mcp",
      order: 26,
      meta: {
        title: "mcp.settings.title",
        icon: "Plug",
        keywords: "mcp.settings.keywords",
      },
      inject: () => ({
        sources: {
          state: stateStore,
          connected: connectedStore,
        },
        onDirtyChange: (dirty: boolean) => {
          mcpDirty = dirty;
        },
        onReload: () => reload(),
        onUpsertServer: async (config: McpServerConfig) => {
          await host.request("mcp/upsertServer", { config });
          await reload();
        },
        onRemoveServer: async (serverName: string) => {
          await host.request("mcp/removeServer", { name: serverName });
          await reload();
        },
        onSetServerEnabled: async (key: string, enabled: boolean) => {
          await host.request("mcp/setServerEnabled", { key, enabled });
          await reload();
        },
        onSetToolEnabled: async (key: string, toolName: string, enabled: boolean) => {
          await host.request("mcp/setToolEnabled", { key, toolName, enabled });
          await reload();
        },
        onSetToolLoading: async (key: string, mode: McpToolLoadingMode) => {
          await host.request("mcp/setToolLoading", { key, mode });
          await reload();
        },
        onTrustProject: async (projectId: ProjectId, serverName: string, digest: string) => {
          await host.request("mcp/trustProjectServer", { projectId, serverName, digest });
          await reload(projectId);
        },
        onRevokeTrust: async (projectId: ProjectId, serverName: string) => {
          await host.request("mcp/revokeProjectTrust", { projectId, serverName });
          await reload(projectId);
        },
        onReconnect: async (key: string) => {
          await host.request("mcp/reconnect", { key });
          await reload();
        },
        onStartOAuth: async (key: string) => {
          const { authUrl } = await host.request("mcp/startOAuth", { key });
          if (authUrl === "") {
            toast(i18n.t("mcp.settings.oauthReady"));
          } else {
            await native.shell.openExternal(authUrl);
            toast(i18n.t("mcp.settings.oauthOpened"));
          }
          await reload();
        },
        onRevokeOAuth: async (key: string) => {
          await host.request("mcp/revokeOAuth", { key });
          await reload();
        },
        onSetDeferThreshold: async (value: number) => {
          await settings.set("mcp.deferThreshold", value);
          await reload();
        },
        onSetWebFetchEnabled: async (enabled: boolean) => {
          await settings.set("tool-web.enabled", enabled);
        },
        onSetWebFetchAllowLocalhost: async (allow: boolean) => {
          await settings.set("tool-web.allowLocalhost", allow);
        },
        onSetWebFetchAllowTunFakeIp: async (allow: boolean) => {
          await settings.set("tool-web.allowTunFakeIp", allow);
        },
        onStoreSecret: async (serverKey: string, secret: string) =>
          host.request("mcp/storeSecret", { serverKey, secret }),
        onListResources: async (serverName: string) => {
          const projectId = resolveProjectId();
          const res = await host.request("mcp/listResources", { projectId, serverName });
          return res.resources;
        },
        onReadResource: async (serverName: string, uri: string) => {
          const projectId = resolveProjectId();
          const res = await host.request("mcp/readResource", { projectId, serverName, uri });
          return res.contents;
        },
      }),
    },
    McpSettingsPage,
  );
}
