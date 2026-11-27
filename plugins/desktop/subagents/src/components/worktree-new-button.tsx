// Composer control button on project New-Session view to launch an isolated Git Worktree root session.

import type { ProjectId } from "@sokami/contracts";
import type { ComposerControlProps } from "@sokami/desktop-composer";
import type { Translate } from "@sokami/desktop-i18n";
import type { Source } from "@sokami/store";
import { Button } from "@sokami/ui-desktop/components/button";
import { toast } from "@sokami/ui-desktop/components/sonner";
import { Tooltip, TooltipContent, TooltipTrigger } from "@sokami/ui-desktop/components/tooltip";
import { GitBranch } from "lucide-react";
import { useState, useSyncExternalStore } from "react";

export interface WorktreeNewButtonProps extends ComposerControlProps {
  readonly t: Translate;
  readonly connectedSource: Source<boolean>;
  onCreateWorktreeSession(projectId: ProjectId): Promise<string>;
}

export function WorktreeNewButton({ target, t, connectedSource, onCreateWorktreeSession }: WorktreeNewButtonProps) {
  const connected = useSyncExternalStore(connectedSource.subscribe, connectedSource.getSnapshot);
  const [creating, setCreating] = useState(false);

  if (target.kind !== "new" || target.projectId === null) return null;
  const projectId = target.projectId;

  const handleClick = async (): Promise<void> => {
    setCreating(true);
    try {
      const branch = await onCreateWorktreeSession(projectId);
      toast(t("subagents.newWorktree.created", { branch }));
    } catch (error) {
      toast(t("subagents.newWorktree.failed", { message: error instanceof Error ? error.message : String(error) }));
    } finally {
      setCreating(false);
    }
  };

  return (
    <Tooltip>
      <TooltipTrigger
        render={
          <Button
            type="button"
            variant="ghost"
            size="xs"
            disabled={!connected || creating}
            onClick={() => void handleClick()}
            className="gap-1 text-xs text-muted-foreground hover:text-foreground"
          />
        }
      >
        <GitBranch className="size-3.5" />
        <span>{t("subagents.newWorktree.button")}</span>
      </TooltipTrigger>
      <TooltipContent>{t("subagents.newWorktree.tooltip")}</TooltipContent>
    </Tooltip>
  );
}
