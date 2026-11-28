// Persisted settings keys and schemas for `@sokami/desktop-changes`.

import { z } from "zod";

export const DIFF_MODE_SETTING = "view.changes.diffMode";
export const AUTO_OPEN_REVIEW_SETTING = "view.changes.autoOpenReview";
export const FILE_LIST_WIDTH_SETTING = "view.changes.fileListWidth";
export const FILE_LIST_SIDE_SETTING = "view.changes.fileListSide";

export const diffModeSchema = z.enum(["unified", "split"]);
export const autoOpenReviewSchema = z.boolean();
export const fileListWidthSchema = z.number().int().min(140).max(440);
export const fileListSideSchema = z.enum(["left", "right"]);

export type DiffModeSetting = z.output<typeof diffModeSchema>;
export type FileListSideSetting = z.output<typeof fileListSideSchema>;

declare module "@sokami/contracts" {
  interface SettingValues {
    [DIFF_MODE_SETTING]: DiffModeSetting;
    [AUTO_OPEN_REVIEW_SETTING]: boolean;
    [FILE_LIST_WIDTH_SETTING]: number;
    [FILE_LIST_SIDE_SETTING]: FileListSideSetting;
  }
}
