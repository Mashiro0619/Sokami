// Persisted settings keys and schemas for `@sokami/desktop-changes`.

import { z } from "zod";

export const DIFF_MODE_SETTING = "view.changes.diffMode";
export const AUTO_OPEN_REVIEW_SETTING = "view.changes.autoOpenReview";

export const diffModeSchema = z.enum(["unified", "split"]);
export const autoOpenReviewSchema = z.boolean();

export type DiffModeSetting = z.output<typeof diffModeSchema>;

declare module "@sokami/contracts" {
  interface SettingValues {
    [DIFF_MODE_SETTING]: DiffModeSetting;
    [AUTO_OPEN_REVIEW_SETTING]: boolean;
  }
}
