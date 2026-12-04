// Shortcuts Settings page (`settings.page` key="shortcuts"): lists all commands, records keybindings, detects conflicts.

import type { CommandDescriptor } from "@sokami/desktop-commands";
import type { Translate } from "@sokami/desktop-i18n";
import type { Source } from "@sokami/store";
import { Alert, AlertDescription } from "@sokami/ui-desktop/components/alert";
import { Badge } from "@sokami/ui-desktop/components/badge";
import { Button } from "@sokami/ui-desktop/components/button";
import { Empty, EmptyDescription, EmptyHeader } from "@sokami/ui-desktop/components/empty";
import {
  InputGroup,
  InputGroupAddon,
  InputGroupButton,
  InputGroupInput,
} from "@sokami/ui-desktop/components/input-group";
import { Kbd, KbdGroup } from "@sokami/ui-desktop/components/kbd";
import { toast } from "@sokami/ui-desktop/components/sonner";
import { Tooltip, TooltipContent, TooltipTrigger } from "@sokami/ui-desktop/components/tooltip";
import { SettingGroup } from "@sokami/ui-desktop/composed/setting-row";
import { AlertTriangle, RotateCcw, Search, X } from "lucide-react";
import { useEffect, useState, useSyncExternalStore } from "react";

export interface ShortcutsSettingsProps {
  readonly t: Translate;
  readonly registrySource: Source<number>;
  listCommands(): readonly CommandDescriptor[];
  conflictsFor(key: string, excludeId?: string): readonly CommandDescriptor[];
  keyFromEvent(event: KeyboardEvent): string | null;
  isReservedKey(key: string): boolean;
  onSetKeybinding(id: string, keys: readonly string[]): Promise<void>;
  onSetKeybindings(updates: Readonly<Record<string, readonly string[]>>): Promise<void>;
  onResetKeybinding(id: string): Promise<void>;
  onResetAllKeybindings(): Promise<void>;
}

interface PendingConflict {
  readonly commandId: string;
  readonly key: string;
  readonly conflicts: readonly CommandDescriptor[];
}

const CATEGORY_LABEL_KEYS = {
  shell: "palette.shortcuts.category.shell",
  settings: "palette.shortcuts.category.settings",
  sessions: "palette.shortcuts.category.sessions",
  projects: "palette.shortcuts.category.projects",
  composer: "palette.shortcuts.category.composer",
  conversation: "palette.shortcuts.category.conversation",
  models: "palette.shortcuts.category.models",
  panel: "palette.shortcuts.category.panel",
  changes: "palette.shortcuts.category.changes",
  files: "palette.shortcuts.category.files",
  search: "palette.shortcuts.category.search",
  palette: "palette.shortcuts.category.palette",
} as const;

export function ShortcutsSettingsPage({
  t,
  registrySource,
  listCommands,
  conflictsFor,
  keyFromEvent,
  isReservedKey,
  onSetKeybinding,
  onSetKeybindings,
  onResetKeybinding,
  onResetAllKeybindings,
}: ShortcutsSettingsProps) {
  useSyncExternalStore(registrySource.subscribe, registrySource.getSnapshot);
  const [filter, setFilter] = useState("");
  const [recordingId, setRecordingId] = useState<string | null>(null);
  const [pendingConflict, setPendingConflict] = useState<PendingConflict | null>(null);

  useEffect(() => {
    if (recordingId === null) return;
    const onKeyDown = (event: KeyboardEvent): void => {
      if (event.isComposing || event.keyCode === 229) return;
      event.preventDefault();
      event.stopPropagation();
      if (event.key === "Escape") {
        setRecordingId(null);
        return;
      }
      const canonical = keyFromEvent(event);
      if (canonical === null) return;
      if (isReservedKey(canonical)) {
        toast(t("palette.shortcuts.reservedKey", { key: canonical }));
        return;
      }
      const conflicts = conflictsFor(canonical, recordingId);
      const targetId = recordingId;
      setRecordingId(null);
      if (conflicts.length > 0) {
        setPendingConflict({ commandId: targetId, key: canonical, conflicts });
        return;
      }
      void onSetKeybinding(targetId, [canonical]).then(
        () => toast(t("palette.shortcuts.saved", { key: canonical })),
        (error) =>
          toast(
            t("palette.shortcuts.actionFailed", { message: error instanceof Error ? error.message : String(error) }),
          ),
      );
    };
    const onPointerDown = (event: PointerEvent): void => {
      const target = event.target;
      if (
        target instanceof Element &&
        target.closest(`[data-shortcut-record-btn="${CSS.escape(recordingId)}"]`) !== null
      ) {
        return;
      }
      setRecordingId(null);
    };
    const onBlur = (): void => setRecordingId(null);
    window.addEventListener("keydown", onKeyDown, true);
    window.addEventListener("pointerdown", onPointerDown, true);
    window.addEventListener("blur", onBlur);
    return () => {
      window.removeEventListener("keydown", onKeyDown, true);
      window.removeEventListener("pointerdown", onPointerDown, true);
      window.removeEventListener("blur", onBlur);
    };
  }, [recordingId, conflictsFor, keyFromEvent, isReservedKey, onSetKeybinding, t]);

  const categoryLabel = (category: string): string => {
    if (Object.hasOwn(CATEGORY_LABEL_KEYS, category)) {
      return t(CATEGORY_LABEL_KEYS[category as keyof typeof CATEGORY_LABEL_KEYS]);
    }
    return category;
  };

  const all = listCommands().filter((cmd) => !cmd.requiresArgs);
  const needle = filter.trim().toLowerCase();
  const visible =
    needle === ""
      ? all
      : all.filter(
          (cmd) =>
            cmd.title.toLowerCase().includes(needle) ||
            cmd.id.toLowerCase().includes(needle) ||
            cmd.category.toLowerCase().includes(needle) ||
            categoryLabel(cmd.category).toLowerCase().includes(needle) ||
            cmd.keys.some((k) => k.toLowerCase().includes(needle)),
        );

  const grouped = new Map<string, CommandDescriptor[]>();
  for (const cmd of visible) {
    let arr = grouped.get(cmd.category);
    if (arr === undefined) {
      arr = [];
      grouped.set(cmd.category, arr);
    }
    arr.push(cmd);
  }

  const handleApplySwap = async (): Promise<void> => {
    if (pendingConflict === null) return;
    const { commandId, key, conflicts } = pendingConflict;
    setPendingConflict(null);
    const updates: Record<string, readonly string[]> = {};
    for (const other of conflicts) {
      updates[other.id] = other.keys.filter((k) => k !== key);
    }
    updates[commandId] = [key];
    try {
      await onSetKeybindings(updates);
      toast(t("palette.shortcuts.saved", { key }));
    } catch (error) {
      toast(t("palette.shortcuts.actionFailed", { message: error instanceof Error ? error.message : String(error) }));
    }
  };

  const handleKeepBoth = async (): Promise<void> => {
    if (pendingConflict === null) return;
    const { commandId, key } = pendingConflict;
    setPendingConflict(null);
    try {
      await onSetKeybinding(commandId, [key]);
      toast(t("palette.shortcuts.saved", { key }));
    } catch (error) {
      toast(t("palette.shortcuts.actionFailed", { message: error instanceof Error ? error.message : String(error) }));
    }
  };

  const hasCustom = all.some((cmd) => cmd.customized);

  return (
    <div className="flex flex-col gap-5">
      <p className="text-sm text-muted-foreground">{t("palette.shortcuts.subtitle")}</p>

      <div className="flex flex-wrap items-center justify-between gap-2">
        <InputGroup className="h-8 max-w-sm flex-1">
          <InputGroupAddon align="inline-start" className="pr-0 text-muted-foreground">
            <Search className="size-3.5" />
          </InputGroupAddon>
          <InputGroupInput
            value={filter}
            onChange={(e) => setFilter(e.target.value)}
            placeholder={t("palette.shortcuts.searchPlaceholder")}
            aria-label={t("palette.shortcuts.searchPlaceholder")}
            className="h-8 text-sm"
          />
          {filter !== "" ? (
            <InputGroupAddon align="inline-end" className="pr-1">
              <InputGroupButton
                size="icon-xs"
                aria-label={t("palette.shortcuts.clearSearch")}
                onClick={() => setFilter("")}
              >
                <X />
              </InputGroupButton>
            </InputGroupAddon>
          ) : null}
        </InputGroup>
        <Button
          type="button"
          variant="outline"
          size="sm"
          disabled={!hasCustom}
          onClick={() =>
            void onResetAllKeybindings().then(
              () => toast(t("palette.shortcuts.resetAllDone")),
              (error) =>
                toast(
                  t("palette.shortcuts.actionFailed", {
                    message: error instanceof Error ? error.message : String(error),
                  }),
                ),
            )
          }
        >
          <RotateCcw className="size-3.5" />
          {t("palette.shortcuts.resetAll")}
        </Button>
      </div>

      {pendingConflict !== null ? (
        <Alert variant="warning">
          <AlertTriangle aria-hidden="true" />
          <AlertDescription className="flex flex-wrap items-center justify-between gap-2 text-xs">
            <span className="text-foreground">
              {t("palette.shortcuts.conflictTitle", {
                key: pendingConflict.key,
                commands: pendingConflict.conflicts.map((c) => c.title).join("、"),
              })}
            </span>
            <div className="flex items-center gap-1.5">
              <Button type="button" size="xs" variant="outline" onClick={() => setPendingConflict(null)}>
                {t("palette.shortcuts.conflictCancel")}
              </Button>
              <Button type="button" size="xs" variant="secondary" onClick={() => void handleKeepBoth()}>
                {t("palette.shortcuts.conflictKeepBoth")}
              </Button>
              <Button type="button" size="xs" onClick={() => void handleApplySwap()}>
                {t("palette.shortcuts.conflictSwap")}
              </Button>
            </div>
          </AlertDescription>
        </Alert>
      ) : null}

      {grouped.size === 0 ? (
        <Empty className="border border-dashed">
          <EmptyHeader>
            <EmptyDescription>{t("palette.shortcuts.empty")}</EmptyDescription>
          </EmptyHeader>
        </Empty>
      ) : (
        <div className="flex flex-col gap-5">
          {[...grouped.entries()].map(([category, items]) => (
            <SettingGroup key={category} title={categoryLabel(category)}>
              <div className="divide-y divide-border">
                {items.map((cmd) => {
                  const isRecording = recordingId === cmd.id;
                  const conflictingNames = [
                    ...new Set(cmd.keys.flatMap((k) => conflictsFor(k, cmd.id).map((other) => other.title))),
                  ];
                  return (
                    <div key={cmd.id} className="flex flex-wrap items-center justify-between gap-3 px-4 py-2.5">
                      <div className="min-w-0 flex-1">
                        <div className="flex flex-wrap items-center gap-2">
                          <span className="text-sm text-foreground">{cmd.title}</span>
                          {cmd.customized ? (
                            <Badge variant="secondary">{t("palette.shortcuts.customized")}</Badge>
                          ) : null}
                          {conflictingNames.length > 0 ? (
                            <Tooltip>
                              <TooltipTrigger
                                render={
                                  <Badge variant="warning" className="cursor-default">
                                    {t("palette.shortcuts.conflictBadge")}
                                  </Badge>
                                }
                              />
                              <TooltipContent className="max-w-xs">
                                {t("palette.shortcuts.conflictTooltip", {
                                  commands: conflictingNames.join("、"),
                                })}
                              </TooltipContent>
                            </Tooltip>
                          ) : null}
                        </div>
                        <div className="font-mono text-xs text-muted-foreground">{cmd.id}</div>
                      </div>

                      <div className="flex shrink-0 items-center gap-1.5">
                        {isRecording ? (
                          <Badge variant="default" className="animate-pulse font-mono">
                            {t("palette.shortcuts.recording")}
                          </Badge>
                        ) : cmd.keys.length > 0 ? (
                          <KbdGroup>
                            {cmd.keys.map((key) => (
                              <Kbd key={key} className="font-mono">
                                {key}
                              </Kbd>
                            ))}
                          </KbdGroup>
                        ) : (
                          <span className="text-xs text-muted-foreground">{t("palette.shortcuts.unbound")}</span>
                        )}

                        {cmd.allowCustomKeybinding ? (
                          <>
                            {cmd.keys.length > 0 ? (
                              <Tooltip>
                                <TooltipTrigger
                                  render={
                                    <Button
                                      type="button"
                                      size="icon-xs"
                                      variant="ghost"
                                      aria-label={t("palette.shortcuts.unbind")}
                                      onClick={() =>
                                        void onSetKeybinding(cmd.id, []).then(
                                          () => toast(t("palette.shortcuts.cleared")),
                                          (error) =>
                                            toast(
                                              t("palette.shortcuts.actionFailed", {
                                                message: error instanceof Error ? error.message : String(error),
                                              }),
                                            ),
                                        )
                                      }
                                    />
                                  }
                                >
                                  <X className="size-3.5 text-muted-foreground" />
                                </TooltipTrigger>
                                <TooltipContent>{t("palette.shortcuts.unbind")}</TooltipContent>
                              </Tooltip>
                            ) : null}
                            {cmd.customized ? (
                              <Tooltip>
                                <TooltipTrigger
                                  render={
                                    <Button
                                      type="button"
                                      size="icon-xs"
                                      variant="ghost"
                                      aria-label={t("palette.shortcuts.reset")}
                                      onClick={() =>
                                        void onResetKeybinding(cmd.id).then(
                                          () => toast(t("palette.shortcuts.resetDone")),
                                          (error) =>
                                            toast(
                                              t("palette.shortcuts.actionFailed", {
                                                message: error instanceof Error ? error.message : String(error),
                                              }),
                                            ),
                                        )
                                      }
                                    />
                                  }
                                >
                                  <RotateCcw className="size-3.5 text-muted-foreground" />
                                </TooltipTrigger>
                                <TooltipContent>{t("palette.shortcuts.reset")}</TooltipContent>
                              </Tooltip>
                            ) : null}
                            <Button
                              type="button"
                              size="xs"
                              data-shortcut-record-btn={cmd.id}
                              variant={isRecording ? "secondary" : "outline"}
                              onClick={() => setRecordingId(isRecording ? null : cmd.id)}
                            >
                              {t("palette.shortcuts.record")}
                            </Button>
                          </>
                        ) : null}
                      </div>
                    </div>
                  );
                })}
              </div>
            </SettingGroup>
          ))}
        </div>
      )}
    </div>
  );
}
