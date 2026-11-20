// The desktop GUI plugin manifest of the desktop profile. Each work item of v0.1.0 adds the plugins it delivers.

import * as commands from "@sokami/desktop-commands";
import * as i18n from "@sokami/desktop-i18n";
import * as logger from "@sokami/desktop-logger";
import * as projects from "@sokami/desktop-projects";
import * as settings from "@sokami/desktop-settings";
import * as shell from "@sokami/desktop-shell";
import * as slots from "@sokami/desktop-slots";
import * as theme from "@sokami/desktop-theme";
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
]);
