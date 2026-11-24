// The setting `view.sessions.lastOpened`: the session that was open when the application was last used.

import { isId, type SessionId } from "@sokami/contracts";
import { z } from "zod";

declare module "@sokami/contracts" {
  interface SettingValues {
    "view.sessions.lastOpened": SessionId | null;
  }
}

/** The key of the saved place: a session id, or `null` for the "new session" place. */
export const LAST_OPENED_KEY = "view.sessions.lastOpened";

export const lastOpenedSchema = z.custom<SessionId>((value) => isId("ses", value)).nullable();
