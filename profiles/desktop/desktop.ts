// The desktop GUI plugin manifest of the desktop profile. Each work item of v0.1.0 adds the plugins it delivers.

import * as changes from "@sokami/desktop-changes";
import * as commands from "@sokami/desktop-commands";
import * as composer from "@sokami/desktop-composer";
import * as context from "@sokami/desktop-context";
import * as conversation from "@sokami/desktop-conversation";
import * as diagnostics from "@sokami/desktop-diagnostics";
import * as files from "@sokami/desktop-files";
import * as git from "@sokami/desktop-git";
import * as i18n from "@sokami/desktop-i18n";
import * as logger from "@sokami/desktop-logger";
import * as models from "@sokami/desktop-models";
import * as panel from "@sokami/desktop-panel";
import * as permissions from "@sokami/desktop-permissions";
import * as projects from "@sokami/desktop-projects";
import * as sessions from "@sokami/desktop-sessions";
import * as settings from "@sokami/desktop-settings";
import * as shell from "@sokami/desktop-shell";
import * as slots from "@sokami/desktop-slots";
import * as terminal from "@sokami/desktop-terminal";
import * as theme from "@sokami/desktop-theme";
import * as tools from "@sokami/desktop-tools";
import { defineProfile, entry } from "./src/profile.ts";

export default defineProfile([
  entry({ id: "logger", plugin: logger }),
  entry({ id: "i18n", plugin: i18n }),
  entry({ id: "slots", plugin: slots }),
  entry({ id: "commands", plugin: commands }),
  entry({ id: "shell", plugin: shell }),
  entry({ id: "settings", plugin: settings }),
  entry({ id: "theme", plugin: theme }),
  entry({ id: "projects", plugin: projects }),
  entry({ id: "sessions", plugin: sessions }),
  entry({ id: "panel", plugin: panel }),
  entry({ id: "models", plugin: models }),
  entry({ id: "conversation", plugin: conversation }),
  entry({ id: "tools", plugin: tools }),
  entry({ id: "permissions", plugin: permissions }),
  entry({ id: "context", plugin: context }),
  entry({ id: "composer", plugin: composer }),
  entry({ id: "changes", plugin: changes }),
  entry({ id: "files", plugin: files }),
  entry({ id: "terminal", plugin: terminal }),
  entry({ id: "git", plugin: git }),
  entry({ id: "diagnostics", plugin: diagnostics }),
]);
