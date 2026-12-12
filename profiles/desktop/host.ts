// The Host plugin manifest of the desktop profile. Each work item of v0.1.0 adds the plugins it delivers.

import * as browser from "@sokami/host-browser";
import * as changes from "@sokami/host-changes";
import * as computerUse from "@sokami/host-computer-use";
import * as credentials from "@sokami/host-credentials";
import * as diagnostics from "@sokami/host-diagnostics";
import * as git from "@sokami/host-git";
import * as hooks from "@sokami/host-hooks";
import * as logger from "@sokami/host-logger";
import * as mcp from "@sokami/host-mcp";
import * as memory from "@sokami/host-memory";
import * as modelPiAi from "@sokami/host-model-pi-ai";
import * as models from "@sokami/host-models";
import * as permissions from "@sokami/host-permissions";
import * as pluginManager from "@sokami/host-plugin-manager";
import * as projects from "@sokami/host-projects";
import * as prompts from "@sokami/host-prompts";
import * as references from "@sokami/host-references";
import * as remote from "@sokami/host-remote";
import * as resources from "@sokami/host-resources";
import * as sandbox from "@sokami/host-sandbox";
import * as search from "@sokami/host-search";
import * as sessions from "@sokami/host-sessions";
import * as settings from "@sokami/host-settings";
import * as skills from "@sokami/host-skills";
import * as storage from "@sokami/host-storage";
import * as subagents from "@sokami/host-subagents";
import * as swarm from "@sokami/host-swarm";
import * as terminals from "@sokami/host-terminals";
import * as toolFiles from "@sokami/host-tool-files";
import * as toolShell from "@sokami/host-tool-shell";
import * as toolTodo from "@sokami/host-tool-todo";
import * as toolWeb from "@sokami/host-tool-web";
import * as tools from "@sokami/host-tools";
import * as workspace from "@sokami/host-workspace";
import { defineProfile, entry } from "./src/profile.ts";

// `logger` comes first on purpose: the Host unloads in reverse order, so it is the last one to go and the
// records the other plugins make while they shut down still reach the file.
export default defineProfile([
  entry({ id: "logger", plugin: logger }),
  entry({ id: "storage", plugin: storage }),
  entry({ id: "settings", plugin: settings }),
  entry({ id: "credentials", plugin: credentials }),
  entry({ id: "resources", plugin: resources }),
  entry({ id: "projects", plugin: projects }),
  entry({ id: "prompts", plugin: prompts }),
  entry({ id: "models", plugin: models }),
  entry({ id: "model-pi-ai", plugin: modelPiAi }),
  entry({ id: "tools", plugin: tools }),
  entry({ id: "sandbox", plugin: sandbox }),
  entry({ id: "tool-files", plugin: toolFiles }),
  entry({ id: "tool-shell", plugin: toolShell }),
  entry({ id: "tool-todo", plugin: toolTodo }),
  entry({ id: "tool-web", plugin: toolWeb }),
  entry({ id: "browser", plugin: browser }),
  entry({ id: "computer-use", plugin: computerUse }),
  // `permissions` mounts before `sessions` so on shutdown (reverse order) `sessions` aborts active turns
  // BEFORE `permissions` cancels pending interactive approvals/plans!
  entry({ id: "permissions", plugin: permissions }),
  entry({ id: "sessions", plugin: sessions }),
  entry({ id: "changes", plugin: changes }),
  entry({ id: "workspace", plugin: workspace }),
  entry({ id: "terminals", plugin: terminals }),
  entry({ id: "git", plugin: git }),
  entry({ id: "diagnostics", plugin: diagnostics }),
  entry({ id: "references", plugin: references }),
  entry({ id: "skills", plugin: skills }),
  entry({ id: "mcp", plugin: mcp }),
  entry({ id: "hooks", plugin: hooks }),
  entry({ id: "subagents", plugin: subagents }),
  entry({ id: "swarm", plugin: swarm }),
  entry({ id: "memory", plugin: memory }),
  entry({ id: "search", plugin: search }),
  entry({ id: "plugin-manager", plugin: pluginManager }),
  entry({ id: "remote", plugin: remote }),
]);
