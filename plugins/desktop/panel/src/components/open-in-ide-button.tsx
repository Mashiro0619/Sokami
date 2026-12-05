// Main-area header split button for launching the active project folder in an installed external IDE or Explorer.

import { Button } from "@sokami/ui-desktop/components/button";
import { ButtonGroup } from "@sokami/ui-desktop/components/button-group";
import {
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuGroup,
  DropdownMenuItem,
  DropdownMenuLabel,
  DropdownMenuRadioGroup,
  DropdownMenuRadioItem,
  DropdownMenuSeparator,
  DropdownMenuTrigger,
} from "@sokami/ui-desktop/components/dropdown-menu";
import { Spinner } from "@sokami/ui-desktop/components/spinner";
import { Tooltip, TooltipContent, TooltipTrigger } from "@sokami/ui-desktop/components/tooltip";
import { useLasting } from "@sokami/ui-desktop/hooks/use-lasting";
import { ChevronDown, Code2, FolderOpen, FolderPlus, RefreshCw, Settings2, Terminal } from "lucide-react";
import type { OpenInIdeButtonProps } from "../entries.ts";

/** Visible in the workbench header whenever the active session belongs to a local project. */
export function OpenInIdeButton({
  group,
  t,
  useScope,
  useIdes,
  useDetecting,
  usePreferredIde,
  useCustomCommand,
  onOpenProject,
  onRevealFolder,
  onSaveAsProject,
  onRefreshIdes,
  onOpenWorkbenchSettings,
}: OpenInIdeButtonProps) {
  const scope = useScope();
  const ides = useIdes();
  const detecting = useDetecting();
  const detectingSlow = useLasting(detecting);
  const preferredIde = usePreferredIde() ?? "";
  const customCommand = (useCustomCommand() ?? "").trim();

  const targetPath = scope.workspacePath ?? scope.projectPath;
  if (group === "window" || targetPath === null) return null;

  const projectPath = targetPath;
  const isStandaloneWorkspace = scope.projectId === null && scope.sessionId !== null;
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

  const activeValue = preferredIde === "custom" && customCommand !== "" ? "custom" : (resolvedIde?.id ?? "");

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
    <ButtonGroup>
      <Tooltip>
        <TooltipTrigger
          render={
            <Button
              variant="outline"
              size="sm"
              className="gap-1.5 px-2 text-xs font-normal"
              onClick={handlePrimaryClick}
            />
          }
        >
          {resolvedIde?.kind === "windows-terminal" ? (
            <Terminal className="size-3.5 text-muted-foreground" />
          ) : (
            <Code2 className="size-3.5 text-muted-foreground" />
          )}
          <span>{t("panel.ide.open")}</span>
        </TooltipTrigger>
        <TooltipContent side="bottom" sideOffset={6}>
          {primaryLabel}
        </TooltipContent>
      </Tooltip>

      <DropdownMenu>
        <Tooltip>
          <TooltipTrigger
            render={
              <DropdownMenuTrigger
                render={
                  <Button
                    variant="outline"
                    size="icon-sm"
                    aria-label={t("panel.ide.chooseMenu")}
                    className="w-6 text-muted-foreground"
                  />
                }
              />
            }
          >
            <ChevronDown className="size-3" />
          </TooltipTrigger>
          <TooltipContent side="bottom" sideOffset={6}>
            {t("panel.ide.chooseMenu")}
          </TooltipContent>
        </Tooltip>
        <DropdownMenuContent align="end" className="w-56">
          <DropdownMenuGroup>
            <DropdownMenuLabel>{t("panel.ide.detectedGroup")}</DropdownMenuLabel>
            {detecting && ides.length === 0 ? (
              detectingSlow ? (
                <div className="flex items-center gap-2 px-2 py-1.5 text-xs text-muted-foreground">
                  <Spinner className="size-3" />
                  <span>{t("panel.ide.refreshing")}</span>
                </div>
              ) : null
            ) : ides.length === 0 && customCommand === "" ? (
              <div className="px-2 py-1.5 text-xs text-muted-foreground">{t("panel.ide.noneDetected")}</div>
            ) : (
              <DropdownMenuRadioGroup
                value={activeValue}
                onValueChange={(value) => onOpenProject(projectPath, String(value))}
              >
                {ides.map((ide) => (
                  <DropdownMenuRadioItem key={ide.id} value={ide.id} closeOnClick>
                    {ide.kind === "windows-terminal" ? (
                      <Terminal className="size-3.5 text-muted-foreground" />
                    ) : (
                      <Code2 className="size-3.5 text-muted-foreground" />
                    )}
                    <span className="min-w-0 flex-1 truncate">{ide.name}</span>
                  </DropdownMenuRadioItem>
                ))}
                {customCommand !== "" ? (
                  <DropdownMenuRadioItem value="custom" closeOnClick>
                    <Terminal className="size-3.5 text-muted-foreground" />
                    <span className="min-w-0 flex-1 truncate">{t("panel.settings.ideCustom")}</span>
                  </DropdownMenuRadioItem>
                ) : null}
              </DropdownMenuRadioGroup>
            )}
          </DropdownMenuGroup>
          <DropdownMenuSeparator />
          <DropdownMenuItem onClick={() => onRevealFolder(projectPath)}>
            <FolderOpen className="size-3.5 text-muted-foreground" />
            <span>{t("panel.ide.openInExplorer")}</span>
          </DropdownMenuItem>
          {isStandaloneWorkspace ? (
            <DropdownMenuItem onClick={() => onSaveAsProject(projectPath)}>
              <FolderPlus className="size-3.5 text-muted-foreground" />
              <span>{t("panel.ide.saveAsProject")}</span>
            </DropdownMenuItem>
          ) : null}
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
    </ButtonGroup>
  );
}
