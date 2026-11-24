// The Host plugin manifest of the desktop profile. Each work item of v0.1.0 adds the plugins it delivers.

import * as credentials from "@sokami/host-credentials";
import * as logger from "@sokami/host-logger";
import * as modelPiAi from "@sokami/host-model-pi-ai";
import * as models from "@sokami/host-models";
import * as projects from "@sokami/host-projects";
import * as sessions from "@sokami/host-sessions";
import * as settings from "@sokami/host-settings";
import * as storage from "@sokami/host-storage";
import { defineProfile, entry } from "./src/profile.ts";

// `logger` comes first on purpose: the Host unloads in reverse order, so it is the last one to go and the
// records the other plugins make while they shut down still reach the file.
export default defineProfile([
  entry({ id: "logger", plugin: logger }),
  entry({ id: "storage", plugin: storage }),
  entry({ id: "settings", plugin: settings }),
  entry({ id: "credentials", plugin: credentials }),
  entry({ id: "projects", plugin: projects }),
  entry({ id: "models", plugin: models }),
  entry({ id: "model-pi-ai", plugin: modelPiAi }),
  entry({ id: "sessions", plugin: sessions }),
]);
