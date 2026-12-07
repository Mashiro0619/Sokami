// Composer control button on project New-Session view to launch an isolated Git Worktree root session.

import type { ProjectId } from "@sokami/contracts";
import type { ComposerControlProps } from "@sokami/desktop-composer";
import type { Translate } from "@sokami/desktop-i18n";
import type { SourceHook } from "@sokami/desktop-slots";
import { Button } from "@sokami/ui-desktop/components/button";
import { toast } from "@sokami/ui-desktop/components/sonner";
import { Tooltip, TooltipContent, TooltipTrigger } from "@sokami/ui-desktop/components/tooltip";
import { GitBranch } from "lucide-react";
import { useState } from "react";

export interface WorktreeNewButtonProps extends ComposerControlProps {
  readonly t: Translate;
  readonly useConnected: SourceHook<boolean>;
  onCreateWorktreeSession(projectId: ProjectId): Promise<string>;
}

export function WorktreeNewButton({ target, t, useConnected, onCreateWorktreeSession }: WorktreeNewButtonProps) {
  const connected = useConnected();
  const [creating, setCreating] = useState(false);

  if (target.kind !== "new" || target.projectId === null) return null;
  const projectId = target.projectId;

  const handleClick = async (): Promise<void> => {
    setCreating(true);
    try {
      const branch = await onCreateWorktreeSession(projectId);
      toast(t("subagents.newWorktree.created", { branch }));
    } catch (error) {
      toast.error(
        t("subagents.newWorktree.failed", { message: error instanceof Error ? error.message : String(error) }),
      );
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
            size="sm"
            disabled={!connected || creating}
            onClick={() => void handleClick()}
            className="gap-1.5 rounded-full px-2.5 text-xs font-normal text-muted-foreground hover:bg-secondary/85 hover:text-foreground dark:hover:bg-secondary/70"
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
