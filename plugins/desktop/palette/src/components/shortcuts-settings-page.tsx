// Shortcuts Settings page (`settings.page` key="shortcuts"): lists all commands, records keybindings, detects conflicts.

import type { CommandDescriptor } from "@sokami/desktop-commands";
import type { Translate } from "@sokami/desktop-i18n";
import type { SourceHook } from "@sokami/desktop-slots";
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
import { ConfirmDialog } from "@sokami/ui-desktop/composed/confirm-dialog";
import { IconActionButton } from "@sokami/ui-desktop/composed/icon-action-button";
import { RowError } from "@sokami/ui-desktop/composed/row-error";
import { SettingGroup, SettingRow } from "@sokami/ui-desktop/composed/setting-row";
import { shortcutLabel } from "@sokami/ui-desktop/lib/keyboard";
import { AlertTriangle, RotateCcw, Search, X } from "lucide-react";
import { useEffect, useState } from "react";

const LIST_FORMAT = new Intl.ListFormat("zh-CN", { type: "conjunction", style: "narrow" });

export interface ShortcutsSettingsProps {
  readonly t: Translate;
  readonly useRegistry: SourceHook<number>;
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
  useRegistry,
  listCommands,
  conflictsFor,
  keyFromEvent,
  isReservedKey,
  onSetKeybinding,
  onSetKeybindings,
  onResetKeybinding,
  onResetAllKeybindings,
}: ShortcutsSettingsProps) {
  useRegistry();
  const [filter, setFilter] = useState("");
  const [recordingId, setRecordingId] = useState<string | null>(null);
  const [pendingConflict, setPendingConflict] = useState<PendingConflict | null>(null);
  const [resetAllConfirmOpen, setResetAllConfirmOpen] = useState(false);
  const [errorText, setErrorText] = useState<string | null>(null);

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
        setErrorText(t("palette.shortcuts.reservedKey", { key: shortcutLabel(canonical) }));
        return;
      }
      setErrorText(null);
      const conflicts = conflictsFor(canonical, recordingId);
      const targetId = recordingId;
      setRecordingId(null);
      if (conflicts.length > 0) {
        setPendingConflict({ commandId: targetId, key: canonical, conflicts });
        return;
      }
      void onSetKeybinding(targetId, [canonical]).then(
        () => {
          setErrorText(null);
          toast(t("palette.shortcuts.saved", { key: shortcutLabel(canonical) }));
        },
        (error) =>
          setErrorText(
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
            cmd.keys.some((k) => shortcutLabel(k).toLowerCase().includes(needle)),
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
      setErrorText(null);
      toast(t("palette.shortcuts.saved", { key: shortcutLabel(key) }));
    } catch (error) {
      setErrorText(
        t("palette.shortcuts.actionFailed", { message: error instanceof Error ? error.message : String(error) }),
      );
    }
  };

  const handleKeepBoth = async (): Promise<void> => {
    if (pendingConflict === null) return;
    const { commandId, key } = pendingConflict;
    setPendingConflict(null);
    try {
      await onSetKeybinding(commandId, [key]);
      setErrorText(null);
      toast(t("palette.shortcuts.saved", { key: shortcutLabel(key) }));
    } catch (error) {
      setErrorText(
        t("palette.shortcuts.actionFailed", { message: error instanceof Error ? error.message : String(error) }),
      );
    }
  };

  const hasCustom = all.some((cmd) => cmd.customized);

  return (
    <section aria-label={t("palette.shortcuts.title")} className="flex flex-col gap-5">
      <p className="text-sm text-muted-foreground">{t("palette.shortcuts.subtitle")}</p>

      <div className="flex flex-wrap items-center justify-between gap-2">
        <InputGroup className="h-8 max-w-sm flex-1">
          <InputGroupAddon align="inline-start" className="pr-0 text-muted-foreground">
            <Search className="size-3.5" />
          </InputGroupAddon>
          <InputGroupInput
            value={filter}
            onChange={(e) => setFilter(e.target.value)}
            onKeyDown={(e) => {
              if (e.nativeEvent.isComposing || e.keyCode === 229) return;
              if (e.key === "Escape" && filter !== "") {
                e.preventDefault();
                e.stopPropagation();
                setFilter("");
              }
            }}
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
          onClick={() => setResetAllConfirmOpen(true)}
        >
          <RotateCcw className="size-3.5" />
          {t("palette.shortcuts.resetAll")}
        </Button>
      </div>

      {errorText !== null ? (
        <RowError
          className="mt-0"
          onDismiss={() => setErrorText(null)}
          dismissLabel={t("palette.shortcuts.conflictCancel")}
        >
          {errorText}
        </RowError>
      ) : null}

      {pendingConflict !== null ? (
        <Alert variant="warning">
          <AlertTriangle aria-hidden="true" />
          <AlertDescription className="flex flex-wrap items-center justify-between gap-2 text-xs">
            <span className="text-foreground">
              {t("palette.shortcuts.conflictTitle", {
                key: shortcutLabel(pendingConflict.key),
                commands: LIST_FORMAT.format(pendingConflict.conflicts.map((c) => c.title)),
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
              {items.map((cmd) => {
                const isRecording = recordingId === cmd.id;
                const conflictingNames = [
                  ...new Set(
                    cmd.keys.flatMap((k) =>
                      conflictsFor(k, cmd.id)
                        .filter((other) => cmd.customized || other.customized)
                        .map((other) => other.title),
                    ),
                  ),
                ];
                return (
                  <SettingRow
                    key={cmd.id}
                    title={
                      <span className="inline-flex flex-wrap items-center gap-2">
                        <span>{cmd.title}</span>
                        {cmd.customized ? <Badge variant="secondary">{t("palette.shortcuts.customized")}</Badge> : null}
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
                                commands: LIST_FORMAT.format(conflictingNames),
                              })}
                            </TooltipContent>
                          </Tooltip>
                        ) : null}
                      </span>
                    }
                    description={<span className="font-mono text-xs">{cmd.id}</span>}
                  >
                    <div className="flex shrink-0 items-center gap-1.5">
                      {isRecording ? (
                        <Badge role="status" aria-live="polite" variant="default" className="animate-pulse font-mono">
                          {t("palette.shortcuts.recording")}
                        </Badge>
                      ) : cmd.keys.length > 0 ? (
                        <KbdGroup>
                          {cmd.keys.map((key) => (
                            <Kbd key={key} className="font-mono">
                              {shortcutLabel(key)}
                            </Kbd>
                          ))}
                        </KbdGroup>
                      ) : (
                        <span className="text-xs text-muted-foreground">{t("palette.shortcuts.unbound")}</span>
                      )}

                      {cmd.allowCustomKeybinding ? (
                        <>
                          {cmd.keys.length > 0 ? (
                            <IconActionButton
                              tooltip={t("palette.shortcuts.unbind")}
                              size="icon-xs"
                              onClick={() =>
                                void onSetKeybinding(cmd.id, []).then(
                                  () => {
                                    setErrorText(null);
                                    toast(t("palette.shortcuts.cleared"));
                                  },
                                  (error) =>
                                    setErrorText(
                                      t("palette.shortcuts.actionFailed", {
                                        message: error instanceof Error ? error.message : String(error),
                                      }),
                                    ),
                                )
                              }
                            >
                              <X className="size-3.5 text-muted-foreground" />
                            </IconActionButton>
                          ) : null}
                          {cmd.customized ? (
                            <IconActionButton
                              tooltip={t("palette.shortcuts.reset")}
                              size="icon-xs"
                              onClick={() =>
                                void onResetKeybinding(cmd.id).then(
                                  () => {
                                    setErrorText(null);
                                    toast(t("palette.shortcuts.resetDone"));
                                  },
                                  (error) =>
                                    setErrorText(
                                      t("palette.shortcuts.actionFailed", {
                                        message: error instanceof Error ? error.message : String(error),
                                      }),
                                    ),
                                )
                              }
                            >
                              <RotateCcw className="size-3.5 text-muted-foreground" />
                            </IconActionButton>
                          ) : null}
                          <Button
                            type="button"
                            size="xs"
                            data-shortcut-record-btn={cmd.id}
                            variant={isRecording ? "secondary" : "outline"}
                            onClick={() => {
                              setErrorText(null);
                              setRecordingId(isRecording ? null : cmd.id);
                            }}
                          >
                            {isRecording ? t("palette.shortcuts.cancelRecord") : t("palette.shortcuts.record")}
                          </Button>
                        </>
                      ) : null}
                    </div>
                  </SettingRow>
                );
              })}
            </SettingGroup>
          ))}
        </div>
      )}
      <ConfirmDialog
        open={resetAllConfirmOpen}
        onOpenChange={setResetAllConfirmOpen}
        title={t("palette.shortcuts.resetAllConfirmTitle")}
        description={t("palette.shortcuts.resetAllConfirmBody")}
        cancelLabel={t("palette.shortcuts.resetAllConfirmCancel")}
        confirmLabel={t("palette.shortcuts.resetAll")}
        confirmVariant="destructive"
        onConfirm={() =>
          onResetAllKeybindings().then(
            () => {
              setErrorText(null);
              toast(t("palette.shortcuts.resetAllDone"));
            },
            (error) => {
              setErrorText(
                t("palette.shortcuts.actionFailed", {
                  message: error instanceof Error ? error.message : String(error),
                }),
              );
            },
          )
        }
      />
    </section>
  );
}
