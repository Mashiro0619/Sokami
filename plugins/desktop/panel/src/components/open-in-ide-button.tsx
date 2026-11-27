// Main-area header split button for launching the active project folder in an installed external IDE or Explorer.

import { Button } from "@sokami/ui-desktop/components/button";
import {
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuGroup,
  DropdownMenuItem,
  DropdownMenuLabel,
  DropdownMenuSeparator,
  DropdownMenuTrigger,
} from "@sokami/ui-desktop/components/dropdown-menu";
import { Spinner } from "@sokami/ui-desktop/components/spinner";
import { Tooltip, TooltipContent, TooltipTrigger } from "@sokami/ui-desktop/components/tooltip";
import { Check, ChevronDown, Code2, FolderOpen, RefreshCw, Settings2, Terminal } from "lucide-react";
import type { OpenInIdeButtonProps } from "../entries.ts";

/** Visible in the workbench header whenever the active session belongs to a local project. */
export function OpenInIdeButton({
  t,
  useScope,
  useIdes,
  useDetecting,
  usePreferredIde,
  useCustomCommand,
  onOpenProject,
  onRevealFolder,
  onRefreshIdes,
  onOpenWorkbenchSettings,
}: OpenInIdeButtonProps) {
  const scope = useScope();
  const ides = useIdes();
  const detecting = useDetecting();
  const preferredIde = usePreferredIde() ?? "";
  const customCommand = (useCustomCommand() ?? "").trim();

  if (scope.projectPath === null) return null;

  const projectPath = scope.projectPath;
  const resolvedIde =
    preferredIde === "custom" && customCommand !== ""
      ? null
      : (ides.find((ide) => ide.id === preferredIde) ?? ides[0] ?? null);

  const primaryLabel =
    preferredIde === "custom" && customCommand !== ""
      ? t("panel.ide.openInCustom")
      : resolvedIde !== null
        ? t("panel.ide.openIn", { name: resolvedIde.name })
        : t("panel.ide.openInExplorer");

  const handlePrimaryClick = (): void => {
    if (preferredIde === "custom" && customCommand !== "") {
      onOpenProject(projectPath, "custom");
      return;
    }
    if (resolvedIde !== null) {
      onOpenProject(projectPath, resolvedIde.id);
      return;
    }
    onRevealFolder(projectPath);
  };

  return (
    <div className="inline-flex h-7 items-center rounded-md border border-border/70 bg-background/60 transition-colors hover:border-border hover:bg-background/90">
      <Tooltip>
        <TooltipTrigger render={<span className="inline-flex" />}>
          <Button
            variant="ghost"
            size="xs"
            className="h-full gap-1.5 rounded-r-none border-0 px-2 text-xs font-normal text-foreground"
            onClick={handlePrimaryClick}
          >
            {resolvedIde?.kind === "windows-terminal" ? (
              <Terminal className="size-3.5 text-muted-foreground" />
            ) : (
              <Code2 className="size-3.5 text-muted-foreground" />
            )}
            <span>{t("panel.ide.open")}</span>
          </Button>
        </TooltipTrigger>
        <TooltipContent side="bottom" sideOffset={6}>
          {primaryLabel}
        </TooltipContent>
      </Tooltip>

      <div className="h-3.5 w-px bg-border/80" aria-hidden="true" />

      <DropdownMenu>
        <DropdownMenuTrigger
          render={
            <Button
              variant="ghost"
              size="icon-xs"
              aria-label={t("panel.ide.chooseMenu")}
              className="h-full w-6 rounded-l-none border-0 text-muted-foreground"
            />
          }
        >
          <ChevronDown className="size-3" />
        </DropdownMenuTrigger>
        <DropdownMenuContent align="end" className="w-56">
          <DropdownMenuGroup>
            <DropdownMenuLabel>{t("panel.ide.detectedGroup")}</DropdownMenuLabel>
            {detecting && ides.length === 0 ? (
              <div className="flex items-center gap-2 px-2 py-1.5 text-xs text-muted-foreground">
                <Spinner className="size-3" />
                <span>{t("panel.ide.refreshing")}</span>
              </div>
            ) : ides.length === 0 ? (
              <div className="px-2 py-1.5 text-xs text-muted-foreground">{t("panel.ide.noneDetected")}</div>
            ) : (
              ides.map((ide) => {
                const selected = resolvedIde?.id === ide.id && preferredIde !== "custom";
                return (
                  <DropdownMenuItem key={ide.id} onClick={() => onOpenProject(projectPath, ide.id)}>
                    {ide.kind === "windows-terminal" ? (
                      <Terminal className="size-3.5 text-muted-foreground" />
                    ) : (
                      <Code2 className="size-3.5 text-muted-foreground" />
                    )}
                    <span className="min-w-0 flex-1 truncate">{ide.name}</span>
                    {selected ? <Check className="size-3.5 text-muted-foreground" /> : null}
                  </DropdownMenuItem>
                );
              })
            )}
            {customCommand !== "" ? (
              <DropdownMenuItem onClick={() => onOpenProject(projectPath, "custom")}>
                <Terminal className="size-3.5 text-muted-foreground" />
                <span className="min-w-0 flex-1 truncate">{t("panel.settings.ideCustom")}</span>
                {preferredIde === "custom" ? <Check className="size-3.5 text-muted-foreground" /> : null}
              </DropdownMenuItem>
            ) : null}
          </DropdownMenuGroup>
          <DropdownMenuSeparator />
          <DropdownMenuItem onClick={() => onRevealFolder(projectPath)}>
            <FolderOpen className="size-3.5 text-muted-foreground" />
            <span>{t("panel.ide.openInExplorer")}</span>
          </DropdownMenuItem>
          <DropdownMenuItem disabled={detecting} onClick={onRefreshIdes}>
            <RefreshCw className="size-3.5 text-muted-foreground" />
            <span>{detecting ? t("panel.ide.refreshing") : t("panel.ide.refresh")}</span>
          </DropdownMenuItem>
          <DropdownMenuSeparator />
          <DropdownMenuItem onClick={onOpenWorkbenchSettings}>
            <Settings2 className="size-3.5 text-muted-foreground" />
            <span>{t("panel.ide.openSettings")}</span>
          </DropdownMenuItem>
        </DropdownMenuContent>
      </DropdownMenu>
    </div>
  );
}
