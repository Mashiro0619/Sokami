// Header and composer measurements include attached notices, approvals and attachments.
// Reading space is deliberately independent of the height given to the transcript.
const READING_HEIGHT = 120;
const SWITCH_HEIGHT = 36;
const HANDLE = 1;

export function paneMinimumHeight(headerHeight: number, composerHeight: number): number {
  return Math.ceil(headerHeight + composerHeight + READING_HEIGHT);
}

export function paneLayout(
  size: { width: number; height: number },
  split: boolean,
  minPaneWidth: number,
  primaryMin: number,
  secondaryMin: number,
  availableHeight = size.height,
) {
  if (!split) return { mode: "single" as const, minHeight: primaryMin };
  const tallest = Math.max(primaryMin, secondaryMin);
  // The terminal will shrink first. A transient reduction in the visible transcript
  // must not remount an active composer while the user is still editing.
  if (size.width >= minPaneWidth * 2 + HANDLE && availableHeight >= tallest) {
    return { mode: "horizontal" as const, minHeight: tallest };
  }
  // Report the same reserve for vertical and tabbed mode. Otherwise revealing
  // the terminal can repeatedly switch modes as each changes its own budget.
  return {
    mode: size.height >= primaryMin + secondaryMin + HANDLE ? ("vertical" as const) : ("tabs" as const),
    minHeight: tallest + SWITCH_HEIGHT,
  };
}
