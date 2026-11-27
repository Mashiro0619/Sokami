// Slots declared by the desktop plugin `panel`.

declare module "@sokami/desktop-slots" {
  interface SlotMap {
    // biome-ignore lint/complexity/noBannedTypes: `{}` means the section takes no parent props.
    "settings.workbench.section": { kind: "list"; props: {} };
  }
}

/** The child slot rendered by the workbench settings page. */
export const WORKBENCH_SETTINGS_CHILDREN = {
  "settings.workbench.section": "list",
} as const;
