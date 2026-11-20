// The slot the desktop plugin `projects` declares, registered in the slot map.

import type { ProjectId } from "@sokami/contracts";
// Type only: brings in `workbench.sidebar.section`, the slot the project group is registered to.
import type {} from "@sokami/desktop-shell";

declare module "@sokami/desktop-slots" {
  interface SlotMap {
    /** Below every expanded project row: the project's sessions. */
    "projects.group.sessions": { kind: "single"; props: { projectId: ProjectId; dismissSidebar: () => void } };
  }
}
