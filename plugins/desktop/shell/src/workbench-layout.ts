import { ASIDE_WIDTH, BOTTOM_HEIGHT, MAIN_MIN_WIDTH } from "./view-store.ts";

// Reserve one CSS pixel for each separator and the workspace border. Use the outer
// frame so opening a panel cannot change the very input deciding its presentation.
export function workbenchLayout(
  frame: { width: number; height: number },
  narrow: boolean,
  dockedSidebarWidth: number,
  contentMinHeight: number,
) {
  const availableWidth = frame.width - dockedSidebarWidth - (dockedSidebarWidth > 0 ? 1 : 0);
  const asideSpace = availableWidth - MAIN_MIN_WIDTH - 1;
  const bottomSpace = frame.height - 1 - contentMinHeight - 1;
  return {
    availableWidth,
    asideOverlay: narrow || (frame.width > 0 && asideSpace < ASIDE_WIDTH.min),
    bottomOverlay: frame.height > 0 && bottomSpace < BOTTOM_HEIGHT.min,
    maxAsideWidth: Math.min(ASIDE_WIDTH.max, Math.max(ASIDE_WIDTH.min, asideSpace)),
    maxBottomHeight: Math.min(BOTTOM_HEIGHT.max, Math.max(BOTTOM_HEIGHT.min, bottomSpace)),
  };
}
