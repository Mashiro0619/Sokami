// 3-layer Prompts & Rules editor registered into `settings.page` (`key: "prompts"`).

import type { ProjectId } from "@sokami/contracts";
import type { ConnectionState } from "@sokami/desktop-connection";
import type { SlotComponentProps } from "@sokami/desktop-slots";
import type { PromptLayerScope, PromptOverlayMode, PromptSlot } from "@sokami/host-prompts/protocol";
import type { Source } from "@sokami/store";
import { Button } from "@sokami/ui-desktop/components/button";
import { toast } from "@sokami/ui-desktop/components/sonner";
import { SettingGroup, SettingRow } from "@sokami/ui-desktop/composed/setting-row";
import { useEffect, useRef, useState } from "react";
import type { ContextViewStore } from "../store.ts";

export interface PromptsSettingsInjected {
  sources: {
    connection: Source<ConnectionState>;
    activeProjectId: Source<ProjectId | null>;
  };
  onReload(projectId?: ProjectId | null): Promise<void>;
  onSave(input: {
    slot: PromptSlot;
    scope: PromptLayerScope;
    projectId?: ProjectId | null;
    presetName?: string | null;
    content: string;
    mode: PromptOverlayMode;
  }): Promise<void>;
  onReset(input: {
    slot: PromptSlot;
    scope: PromptLayerScope;
    projectId?: ProjectId | null;
    presetName?: string | null;
  }): Promise<void>;
  onSetActivePreset(presetName: string | null, projectId?: ProjectId | null): Promise<void>;
}

export type PromptsSettingsProps = SlotComponentProps<
  "settings.page",
  // biome-ignore lint/complexity/noBannedTypes: no child slots.
  {},
  ContextViewStore,
  PromptsSettingsInjected
>;

const SLOTS: readonly ("system" | "compaction" | "title")[] = ["system", "compaction", "title"];

export function PromptsSettingsPage({
  t,
  useStore,
  useConnection,
  useActiveProjectId,
  onReload,
  onSave,
  onReset,
  onSetActivePreset,
}: PromptsSettingsProps) {
  const connected = useConnection((c) => c.state === "connected");
  const activeProjectId = useActiveProjectId();
  const defaults = useStore((s) => s.promptDefaults);
  const templates = useStore((s) => s.promptTemplates);
  const activePreset = useStore((s) => s.activePreset);
  const presets = useStore((s) => s.presets);

  const [slot, setSlot] = useState<"system" | "compaction" | "title">("system");
  const [scope, setScope] = useState<PromptLayerScope>("global");
  const [presetName, setPresetName] = useState("");
  const [mode, setMode] = useState<PromptOverlayMode>("append");
  const [content, setContent] = useState("");
  const [dirty, setDirty] = useState(false);
  const [savedHint, setSavedHint] = useState(false);
  const [errorText, setErrorText] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);

  const selectionKey = `${slot}:${scope}:${scope === "project" ? (activeProjectId ?? "") : scope === "preset" ? presetName.trim() : ""}`;
  const lastSelectionKeyRef = useRef<string | null>(null);

  useEffect(() => {
    if (connected) void onReload(activeProjectId);
  }, [connected, activeProjectId, onReload]);

  // Only overwrite editor fields when switching selection OR receiving fresh server data while clean (never wipe unsaved drafts or "saved" feedback!).
  useEffect(() => {
    const selectionChanged = lastSelectionKeyRef.current !== selectionKey;
    lastSelectionKeyRef.current = selectionKey;

    if (!selectionChanged && dirty) return;

    const match = templates.find(
      (entry) =>
        entry.slot === slot &&
        entry.scope === scope &&
        (scope !== "project" || entry.projectId === activeProjectId) &&
        (scope !== "preset" || entry.presetName === presetName.trim()),
    );
    setContent(match?.content ?? "");
    setMode(match?.mode ?? "append");
    if (selectionChanged) {
      setDirty(false);
      setSavedHint(false);
      setErrorText(null);
    }
  }, [selectionKey, slot, scope, presetName, activeProjectId, templates, dirty]);

  const canUseScope =
    scope === "global" ||
    (scope === "project" && activeProjectId !== null) ||
    (scope === "preset" && presetName.trim() !== "");

  const handleSave = (): void => {
    if (!canUseScope || busy) return;
    setBusy(true);
    setErrorText(null);
    void onSave({
      slot,
      scope,
      ...(scope === "project" ? { projectId: activeProjectId } : {}),
      ...(scope === "preset" ? { presetName: presetName.trim() } : {}),
      content,
      mode,
    })
      .then(() => {
        setDirty(false);
        setSavedHint(true);
      })
      .catch(() => {
        setErrorText(t("context.prompts.saveFailed"));
      })
      .finally(() => setBusy(false));
  };

  const handleReset = (): void => {
    if (!canUseScope || busy) return;
    setBusy(true);
    setErrorText(null);
    void onReset({
      slot,
      scope,
      ...(scope === "project" ? { projectId: activeProjectId } : {}),
      ...(scope === "preset" ? { presetName: presetName.trim() } : {}),
    })
      .then(() => {
        setContent("");
        setMode("append");
        setDirty(false);
        setSavedHint(false);
      })
      .catch(() => {
        setErrorText(t("context.prompts.resetFailed"));
      })
      .finally(() => setBusy(false));
  };

  return (
    <div className="flex flex-col gap-6">
      <SettingGroup title={t("context.prompts.title")}>
        <SettingRow title={t("context.prompts.activePreset")}>
          <select
            aria-label={t("context.prompts.activePreset")}
            disabled={!connected}
            value={activePreset ?? ""}
            onChange={(e) =>
              void onSetActivePreset(e.target.value === "" ? null : e.target.value, activeProjectId).catch(() =>
                toast(t("context.prompts.saveFailed")),
              )
            }
            className="h-8 max-w-52 rounded-md border border-input bg-background px-2 text-xs text-foreground"
          >
            <option value="">{t("context.prompts.noPreset")}</option>
            {presets.map((p) => (
              <option key={p} value={p}>
                {p}
              </option>
            ))}
          </select>
        </SettingRow>

        <SettingRow title={t("context.prompts.slot")}>
          <select
            aria-label={t("context.prompts.slot")}
            value={slot}
            onChange={(e) => setSlot(e.target.value as "system" | "compaction" | "title")}
            className="h-8 rounded-md border border-input bg-background px-2 text-xs text-foreground"
          >
            {SLOTS.map((s) => (
              <option key={s} value={s}>
                {t(`context.prompts.slot.${s}`)}
              </option>
            ))}
          </select>
        </SettingRow>

        <SettingRow title={t("context.prompts.scope")}>
          <select
            aria-label={t("context.prompts.scope")}
            value={scope}
            onChange={(e) => setScope(e.target.value as PromptLayerScope)}
            className="h-8 rounded-md border border-input bg-background px-2 text-xs text-foreground"
          >
            <option value="global">{t("context.prompts.scope.global")}</option>
            {activeProjectId !== null && <option value="project">{t("context.prompts.scope.project")}</option>}
            <option value="preset">{t("context.prompts.scope.preset")}</option>
          </select>
        </SettingRow>

        {scope === "preset" && (
          <SettingRow title={t("context.prompts.presetName")}>
            <input
              type="text"
              aria-label={t("context.prompts.presetName")}
              value={presetName}
              onChange={(e) => setPresetName(e.target.value)}
              placeholder={t("context.prompts.presetPlaceholder")}
              className="h-8 w-48 rounded-md border border-input bg-background px-2 text-xs text-foreground"
            />
          </SettingRow>
        )}

        <SettingRow title={t("context.prompts.mode")}>
          <select
            aria-label={t("context.prompts.mode")}
            value={mode}
            onChange={(e) => {
              setMode(e.target.value as PromptOverlayMode);
              setDirty(true);
              setSavedHint(false);
            }}
            className="h-8 rounded-md border border-input bg-background px-2 text-xs text-foreground"
          >
            <option value="append">{t("context.prompts.mode.append")}</option>
            <option value="replace">{t("context.prompts.mode.replace")}</option>
          </select>
        </SettingRow>

        <div className="flex flex-col gap-2.5 border-t border-border/70 px-4 py-3">
          <textarea
            rows={7}
            aria-label={t("context.prompts.title")}
            disabled={!connected || !canUseScope || busy}
            value={content}
            onChange={(e) => {
              setContent(e.target.value);
              setDirty(true);
              setSavedHint(false);
            }}
            placeholder={t("context.prompts.contentPlaceholder")}
            className="w-full rounded-md border border-input bg-background p-2.5 font-mono text-xs text-foreground placeholder:text-muted-foreground"
          />
          {errorText !== null && (
            <p role="alert" className="text-xs text-destructive">
              {errorText}
            </p>
          )}
          <div className="flex items-center gap-2">
            <Button type="button" size="xs" disabled={!connected || !canUseScope || busy} onClick={handleSave}>
              {t("context.prompts.save")}
            </Button>
            <Button
              type="button"
              size="xs"
              variant="outline"
              disabled={!connected || !canUseScope || busy}
              onClick={handleReset}
            >
              {t("context.prompts.reset")}
            </Button>
            {savedHint && (
              <span className="text-[11px] text-emerald-600 dark:text-emerald-400">{t("context.prompts.saved")}</span>
            )}
          </div>
        </div>
      </SettingGroup>

      <SettingGroup title={t("context.prompts.defaultPreview")}>
        <pre className="max-h-52 overflow-auto px-4 py-3 font-mono text-[11px] leading-relaxed whitespace-pre-wrap text-muted-foreground">
          {defaults[slot]}
        </pre>
      </SettingGroup>
    </div>
  );
}
