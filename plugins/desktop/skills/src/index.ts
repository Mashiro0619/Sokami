// Desktop plugin `skills`: Settings management page (installed + read-only external discovery & import) + Composer `/` slash provider.

import type { Context } from "@deepseek-ai/cordis";
import type { ProjectId } from "@sokami/contracts";
// Type only: brings in desktop services, slots, and Host protocol declarations.
import type { SlashCommandItem } from "@sokami/desktop-composer";
import type {} from "@sokami/desktop-connection";
import type {} from "@sokami/desktop-i18n";
import type {} from "@sokami/desktop-native";
import type { Target } from "@sokami/desktop-sessions";
import type {} from "@sokami/desktop-settings";
import type {} from "@sokami/desktop-slots";
import type { SkillDetail, SkillSummary } from "@sokami/host-skills/protocol";
import { createStore } from "@sokami/store";
import { toast } from "@sokami/ui-desktop/components/sonner";
import { z } from "zod";
import { SkillsSettingsPage, type SkillsViewState } from "./components/skills-settings-page.tsx";
import { enUS } from "./locales/en-US.ts";
import { zhCN } from "./locales/zh-CN.ts";

export const name = "skills";
export const inject = ["host", "sessions", "composer", "native", "settings", "slots", "i18n"];
export const Config = z.strictObject({});

function scoreSkill(skill: SkillSummary, query: string): number {
  const q = query.trim().toLowerCase();
  if (q === "") return 100;
  const n = skill.name.toLowerCase();
  if (n === q) return 300;
  if (n.startsWith(q)) return 200;
  if (n.includes(q)) return 120;
  if (skill.description.toLowerCase().includes(q)) return 60;
  return -1;
}

export function apply(ctx: Context, _config: z.output<typeof Config>): void {
  const host = ctx.host;
  const sessions = ctx.sessions;
  const native = ctx.native;
  const i18n = ctx.i18n;
  i18n.register("zh-CN", zhCN);
  i18n.register("en-US", enUS);

  const stateStore = createStore<SkillsViewState>({
    loading: false,
    skills: [],
    diagnostics: [],
    roots: [],
    extraDirs: [],
    projectTrust: null,
    externalCandidates: [],
    externalRoots: [],
  });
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

  let cachedProjectId: ProjectId | null | undefined;
  let skillsLoaded = false;
  let reloadGen = 0;
  const reload = async (projectIdOverride?: ProjectId | null): Promise<void> => {
    if (host.connection.getSnapshot().state !== "connected") return;
    const gen = ++reloadGen;
    const projectId = projectIdOverride !== undefined ? projectIdOverride : resolveProjectId();
    cachedProjectId = projectId;
    stateStore.set({ ...stateStore.getSnapshot(), loading: true });
    try {
      const res = await host.request("skills/list", { projectId });
      if (gen !== reloadGen) return;
      skillsLoaded = true;
      const extraDirs = res.roots.filter((r) => r.source === "extra").map((r) => r.dir);
      stateStore.set({
        loading: false,
        skills: res.skills,
        diagnostics: res.diagnostics,
        roots: res.roots,
        extraDirs,
        projectTrust: res.projectTrust ?? null,
        externalCandidates: res.externalCandidates,
        externalRoots: res.externalRoots,
      });
    } catch {
      if (gen !== reloadGen) return;
      stateStore.set({ ...stateStore.getSnapshot(), loading: false });
    }
  };

  host.onConnected(() => {
    skillsLoaded = false;
    void reload();
  });
  host.onNotification("skills/updated", () => {
    skillsLoaded = false;
    void reload();
  });
  ctx.effect(() =>
    sessions.currentSource.subscribe(() => {
      const nextProj = resolveProjectId();
      if (nextProj !== cachedProjectId) void reload(nextProj);
    }),
  );

  // Register enabled, trusted, non-shadowed, user-invocable skills into the unified Composer `/` menu.
  ctx.composer.registerSlashProvider(async ({ target, query }) => {
    if (host.connection.getSnapshot().state !== "connected") return [];
    const projectId = resolveProjectId(target);
    let skills = stateStore.getSnapshot().skills;
    if (projectId !== cachedProjectId || !skillsLoaded) {
      try {
        const res = await host.request("skills/list", { projectId });
        skills = res.skills;
        if (projectId === cachedProjectId) {
          skillsLoaded = true;
          const extraDirs = res.roots.filter((r) => r.source === "extra").map((r) => r.dir);
          stateStore.set({
            loading: false,
            skills: res.skills,
            diagnostics: res.diagnostics,
            roots: res.roots,
            extraDirs,
            projectTrust: res.projectTrust ?? null,
            externalCandidates: res.externalCandidates,
            externalRoots: res.externalRoots,
          });
        }
      } catch {
        return [];
      }
    }
    const items: SlashCommandItem[] = [];
    for (const skill of skills) {
      if (!skill.enabled || !skill.userInvocable || skill.shadowedBy !== undefined || skill.trusted === false) continue;
      if (scoreSkill(skill, query) < 0) continue;
      items.push({
        id: `skill:${skill.key}`,
        name: skill.name,
        group: "skill",
        description: skill.shortDescription ?? skill.description,
        badge: skill.sourceLabel,
        insertText: `/${skill.name} `,
      });
    }
    return items;
  });

  ctx.slots.register(
    {
      name: "settings.page",
      key: "skills",
      order: 24,
      meta: {
        title: "skills.settings.title",
        icon: "Sparkles",
        keywords: "skills.settings.keywords",
      },
      inject: () => ({
        sources: {
          state: stateStore,
          connected: connectedStore,
        },
        onReload: () => reload(),
        onRefresh: async () => {
          const projectId = resolveProjectId();
          const res = await host.request("skills/refresh", { projectId });
          await reload(projectId);
          toast(
            i18n.t("skills.settings.refreshDone", {
              count: res.count,
              externalCount: res.externalCount,
            }),
          );
        },
        onToggleSkill: async (skillKey: string, enabled: boolean) => {
          await host.request("skills/setEnabled", { skillKey, enabled });
          await reload();
        },
        onImportSkills: async (sourceDirs: string[], overwrite?: boolean) => {
          const res = await host.request("skills/import", {
            sourceDirs,
            ...(overwrite === undefined ? {} : { overwrite }),
          });
          await reload();
          return res;
        },
        onPickLocalSkillFolder: () =>
          native.dialog.pickFolder({ title: i18n.t("skills.settings.pickLocalFolderTitle") }),
        onPickLocalSkillFiles: () =>
          native.dialog.pickFiles({
            title: i18n.t("skills.settings.pickLocalFilesTitle"),
            multiple: true,
            filters: [
              { name: i18n.t("skills.settings.pickLocalFilesFilter"), extensions: ["md", "zip", "skill"] },
              { name: i18n.t("skills.settings.pickAllFilesFilter"), extensions: ["*"] },
            ],
          }),
        onResolveDroppedPath: (file: File) => native.files.getPathForFile(file),
        onImportLocalSkills: async (paths: string[], overwrite?: boolean) => {
          const res = await host.request("skills/importLocal", {
            paths,
            ...(overwrite === undefined ? {} : { overwrite }),
          });
          await reload();
          return res;
        },
        onRemoveSkill: async (skillName: string) => {
          await host.request("skills/remove", { name: skillName });
          await reload();
        },
        onAddExtraDir: async () => {
          const picked = await native.dialog.pickFolder({ title: i18n.t("skills.settings.pickDirTitle") });
          if (picked === null) return;
          const next = [...new Set([...stateStore.getSnapshot().extraDirs, picked])];
          await host.request("skills/setExtraDirs", { dirs: next });
          await reload();
        },
        onRemoveExtraDir: async (dir: string) => {
          const next = stateStore.getSnapshot().extraDirs.filter((d) => d !== dir);
          await host.request("skills/setExtraDirs", { dirs: next });
          await reload();
        },
        onTrustProject: async (projectId: ProjectId, digest: string) => {
          await host.request("skills/trustProject", { projectId, digest });
          await reload(projectId);
        },
        onRevokeProjectTrust: async (projectId: ProjectId) => {
          await host.request("skills/revokeProjectTrust", { projectId });
          await reload(projectId);
        },
        onGetSkill: async (skillName: string, skillKey?: string): Promise<SkillDetail> => {
          const projectId = cachedProjectId !== undefined ? cachedProjectId : resolveProjectId();
          const { skill } = await host.request("skills/get", {
            name: skillName,
            ...(skillKey === undefined ? {} : { key: skillKey }),
            projectId,
          });
          return skill;
        },
        onOpenFolder: (path: string) => {
          void native.shell.showItemInFolder(path);
        },
        onSearchRegistry: async (query: string) => {
          const { skills } = await host.request("skills/searchRegistry", { query, limit: 20 });
          return skills;
        },
        onResolveRemote: async (source: string) => {
          return await host.request("skills/resolveRemote", { source });
        },
        onInstallRemote: async (source: string, overwrite?: boolean) => {
          const res = await host.request("skills/installRemote", {
            source,
            ...(overwrite === undefined ? {} : { overwrite }),
          });
          await reload();
          return res;
        },
        onOpenExternal: (url: string) => {
          void native.shell.openExternal(url);
        },
      }),
    },
    SkillsSettingsPage,
  );
}
