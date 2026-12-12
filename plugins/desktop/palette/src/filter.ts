// Pure substring & alias filtering for the `Ctrl+K` Command Palette (`cmdk`).

import type { PermissionMode } from "@sokami/host-permissions/protocol";

export const FALLBACK_SEARCH_PREFIX = "__fallback_search__";

/** Extra English/topic search aliases keyed by command ID. */
export const COMMAND_ALIASES: Readonly<Record<string, string>> = {
  "shell.toggleSidebar": "sidebar left navigation nav panel collapse",
  "shell.toggleAside": "workbench right panel aside drawer files git diff changes diagnostics problems",
  "shell.toggleBottom": "terminal bottom panel console shell",
  "sessions.toggleOverview": "overview grid cards dashboard",
  "sessions.new": "new session chat create",
  "sessions.closeSplit": "close split view pane dual exit",
  "files.quickOpen": "quick open file search find goto",
  "changes.undoLastTurn": "undo revert rollback diff turn changes",
  "composer.focus": "focus input editor message prompt composer",
  "conversation.copyLastReply": "copy last reply response answer markdown",
  "projects.add": "add open folder project workspace",
  "search.open": "search find history fulltext",
  "settings.open": "settings preferences config options",
  "models.openSettings": "models provider api key llm",
  "models.addProvider": "add provider api key openai anthropic gemini deepseek ollama",
  "plugins.openSettings": "plugin extension external hmr reload acp install uninstall git 插件 扩展 热重载",
};

/** Extra English/topic search aliases keyed by `settings.page` slot key. */
export const SETTINGS_PAGE_ALIASES: Readonly<Record<string, string>> = {
  appearance: "theme dark light mode font size color ui appearance",
  notifications: "sound alert audio toast notification",
  shortcuts: "keybindings hotkey keyboard shortcuts",
  chat: "conversation auto title compaction cache warming",
  models: "provider api key llm proxy retry openai anthropic gemini",
  prompts: "rules system prompt template agents.md claude.md",
  memory: "remember markdown memory distillation",
  workbench: "terminal shell ide editor diagnostics git diff",
  permissions: "security approval sandbox mode plan auto review",
  skills: "skill slash commands import",
  mcp: "web fetch server tool oauth stdio http",
  hooks: "lifecycle pretooluse posttooluse script",
  plugins: "plugin extension external hmr reload acp install uninstall git 插件 扩展 热重载",
  archived: "archive history restore deleted",
  about: "version license data folder logs",
};

/** Bilingual search aliases keyed by permission mode. */
export const PERMISSION_ALIASES: Readonly<Record<PermissionMode, string>> = {
  plan: "plan readonly planning 只读 规划",
  ask: "ask manual confirm 询问 手动 确认",
  workspace_auto: "workspace auto write 工作区 自动",
  auto_review: "auto review guard 自动 审查 智能",
  full_access: "full access bypass all 完全 权限 放行",
};

const TOKEN_SPLIT_RE = /[\s/:._·\-（）()：]+/;

/**
 * Deterministic multi-term substring filter replacing cmdk's loose subsequence scorer so queries
 * like `git` never match unrelated scattered characters in `toggleSidebar` or `settings`.
 * Always keeps the bottom full-text search fallback item visible with a low non-zero score.
 */
export function filterPaletteItem(value: string, search: string): number {
  return paletteScorer(search)(value);
}

function paletteScorer(search: string): (value: string) => number {
  const trimmed = search.trim().toLowerCase();
  if (!trimmed) return () => 1;
  const terms = trimmed.split(/\s+/);
  return (value) => {
    const normalized = value.toLowerCase();
    if (normalized.startsWith(FALLBACK_SEARCH_PREFIX)) return 0.01;

    for (const term of terms) {
      if (!normalized.includes(term)) return 0;
    }

    if (normalized.startsWith(trimmed)) return 1;

    const tokens = normalized.split(TOKEN_SPLIT_RE).filter(Boolean);
    let total = 0;
    for (const term of terms) {
      if (tokens.includes(term)) {
        total += 0.95;
      } else if (tokens.some((token) => token.startsWith(term))) {
        total += 0.8;
      } else {
        total += 0.55;
      }
    }
    return Math.min(1, Math.max(0.05, total / terms.length));
  };
}

export interface ResultGroup<T> {
  heading: string;
  choices: readonly T[];
}

export type PaletteRow<T> =
  | { kind: "heading"; key: string; label: string }
  | { kind: "choice"; key: string; item: T; position: number };

export function rankPalette<T extends { id: string; search: string }>(groups: ResultGroup<T>[], query: string) {
  const score = paletteScorer(query);
  const sections = groups
    .map(({ heading, choices }) => {
      const hits = [];
      for (const choice of choices) {
        const value = score(choice.search);
        if (value > 0) hits.push({ choice, value });
      }
      if (query) hits.sort((a, b) => b.value - a.value);
      return { heading, hits, best: hits[0]?.value ?? 0 };
    })
    .sort((a, b) => b.best - a.best);
  const rows: PaletteRow<T>[] = [];
  const positions: number[] = [];
  const positionByKey = new Map<string, number>();
  for (const { heading, hits } of sections) {
    if (!hits.length) continue;
    rows.push({ kind: "heading", key: `heading:${heading}`, label: heading });
    for (const { choice } of hits) {
      positionByKey.set(choice.id, positions.length);
      positions.push(rows.length);
      rows.push({ kind: "choice", key: choice.id, item: choice, position: positions.length - 1 });
    }
  }
  return { rows, positions, positionByKey };
}
