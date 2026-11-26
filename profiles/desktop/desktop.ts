// The desktop GUI plugin manifest of the desktop profile. Each work item of v0.1.0 adds the plugins it delivers.

import * as commands from "@sokami/desktop-commands";
import * as composer from "@sokami/desktop-composer";
import * as context from "@sokami/desktop-context";
import * as conversation from "@sokami/desktop-conversation";
import * as i18n from "@sokami/desktop-i18n";
import * as logger from "@sokami/desktop-logger";
import * as models from "@sokami/desktop-models";
import * as permissions from "@sokami/desktop-permissions";
import * as projects from "@sokami/desktop-projects";
import * as sessions from "@sokami/desktop-sessions";
import * as settings from "@sokami/desktop-settings";
import * as shell from "@sokami/desktop-shell";
import * as slots from "@sokami/desktop-slots";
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
  entry({ id: "models", plugin: models }),
  entry({ id: "conversation", plugin: conversation }),
  entry({ id: "tools", plugin: tools }),
  entry({ id: "permissions", plugin: permissions }),
  entry({ id: "context", plugin: context }),
  entry({ id: "composer", plugin: composer }),
]);
