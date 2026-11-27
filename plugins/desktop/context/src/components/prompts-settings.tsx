// 3-layer Prompts & Rules editor registered into `settings.page` (`key: "prompts"`).
// Built on official shadcn `Select`, `ToggleGroup`, `Input`, `Textarea`, `Button`, `Collapsible`, `CodeBlock`, `RowError`, and `SettingGroup`/`SettingRow`.

import type { ProjectId } from "@sokami/contracts";
import type { ConnectionState } from "@sokami/desktop-connection";
import type { SlotComponentProps } from "@sokami/desktop-slots";
import type {
  PromptLayerScope,
  PromptOverlayMode,
  PromptSlot,
  PromptTemplateEntry,
} from "@sokami/host-prompts/protocol";
import type { Source } from "@sokami/store";
import { Button } from "@sokami/ui-desktop/components/button";
import {
  CodeBlock,
  CodeBlockActions,
  CodeBlockContent,
  CodeBlockCopyButton,
} from "@sokami/ui-desktop/components/code-block";
import { Collapsible, CollapsibleContent, CollapsibleTrigger } from "@sokami/ui-desktop/components/collapsible";
import { Input } from "@sokami/ui-desktop/components/input";
import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from "@sokami/ui-desktop/components/select";
import { Separator } from "@sokami/ui-desktop/components/separator";
import { toast } from "@sokami/ui-desktop/components/sonner";
import { Textarea } from "@sokami/ui-desktop/components/textarea";
import { ToggleGroup, ToggleGroupItem } from "@sokami/ui-desktop/components/toggle-group";
import { RowError } from "@sokami/ui-desktop/composed/row-error";
import { SettingGroup, SettingRow } from "@sokami/ui-desktop/composed/setting-row";
import { cn } from "@sokami/ui-desktop/lib/utils";
import { ChevronRight } from "lucide-react";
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
const NO_PRESET_SENTINEL = "__none__";

function applyOverlay(base: string, entry: PromptTemplateEntry | undefined): string {
  if (entry === undefined) return base;
  const trimmed = entry.content.trim();
  if (trimmed === "") return base;
  if (entry.mode === "replace") return trimmed;
  return base === "" ? trimmed : `${base}\n\n${trimmed}`;
}

function resolveBaseBeforeScope(
  slot: "system" | "compaction" | "title",
  scope: PromptLayerScope,
  activeProjectId: ProjectId | null,
  defaults: Readonly<Record<"system" | "compaction" | "title", string>>,
  templates: readonly PromptTemplateEntry[],
): string {
  let base = defaults[slot];
  if (scope === "global") return base;
  const globalEntry = templates.find((entry) => entry.slot === slot && entry.scope === "global");
  base = applyOverlay(base, globalEntry);
  if (scope === "project") return base;
  const projectEntry =
    activeProjectId !== null
      ? templates.find(
          (entry) => entry.slot === slot && entry.scope === "project" && entry.projectId === activeProjectId,
        )
      : undefined;
  return applyOverlay(base, projectEntry);
}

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
  const [previewOpen, setPreviewOpen] = useState(false);

  const selectionKey = `${slot}:${scope}:${scope === "project" ? (activeProjectId ?? "") : scope === "preset" ? presetName.trim() : ""}`;
  const lastSelectionKeyRef = useRef<string | null>(null);
  const autoPrefilledRef = useRef<string | null>(null);

  const currentMatch = templates.find(
    (entry) =>
      entry.slot === slot &&
      entry.scope === scope &&
      (scope !== "project" || entry.projectId === activeProjectId) &&
      (scope !== "preset" || entry.presetName === presetName.trim()),
  );
  const baseBeforeScope = resolveBaseBeforeScope(slot, scope, activeProjectId, defaults, templates);

  useEffect(() => {
    if (connected) void onReload(activeProjectId);
  }, [connected, activeProjectId, onReload]);

  // Only overwrite editor fields when switching selection OR receiving fresh server data while clean (never wipe unsaved drafts or "saved" feedback!).
  useEffect(() => {
    const selectionChanged = lastSelectionKeyRef.current !== selectionKey;
    lastSelectionKeyRef.current = selectionKey;

    if (!selectionChanged && dirty) return;

    setContent(currentMatch?.content ?? "");
    setMode(currentMatch?.mode ?? "append");
    if (selectionChanged) {
      autoPrefilledRef.current = null;
      setDirty(false);
      setSavedHint(false);
      setErrorText(null);
    }
  }, [selectionKey, currentMatch, dirty]);

  const canUseScope =
    scope === "global" ||
    (scope === "project" && activeProjectId !== null) ||
    (scope === "preset" && presetName.trim() !== "");

  const presetItems = [
    { value: NO_PRESET_SENTINEL, label: t("context.prompts.noPreset") },
    ...presets.map((p) => ({ value: p, label: p })),
  ];
  const scopeItems: { value: PromptLayerScope; label: string }[] = [
    { value: "global", label: t("context.prompts.scope.global") },
    ...(activeProjectId !== null ? [{ value: "project" as const, label: t("context.prompts.scope.project") }] : []),
    { value: "preset", label: t("context.prompts.scope.preset") },
  ];
  const modeItems: { value: PromptOverlayMode; label: string }[] = [
    { value: "append", label: t("context.prompts.modeShort.append") },
    { value: "replace", label: t("context.prompts.modeShort.replace") },
  ];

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
        autoPrefilledRef.current = null;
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
        autoPrefilledRef.current = null;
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
      <SettingGroup title={t("context.prompts.activePresetGroup")}>
        <SettingRow title={t("context.prompts.activePreset")} description={t("context.prompts.activePresetHint")}>
          <Select
            items={presetItems}
            disabled={!connected}
            value={activePreset ?? NO_PRESET_SENTINEL}
            onValueChange={(value) => {
              if (value === null) return;
              void onSetActivePreset(value === NO_PRESET_SENTINEL ? null : value, activeProjectId).catch(() =>
                toast(t("context.prompts.saveFailed")),
              );
            }}
          >
            <SelectTrigger aria-label={t("context.prompts.activePreset")} className="min-w-52 max-w-64">
              <SelectValue />
            </SelectTrigger>
            <SelectContent aria-label={t("context.prompts.activePreset")}>
              {presetItems.map((entry) => (
                <SelectItem key={entry.value} value={entry.value}>
                  {entry.label}
                </SelectItem>
              ))}
            </SelectContent>
          </Select>
        </SettingRow>
      </SettingGroup>

      <SettingGroup title={t("context.prompts.editorGroup")}>
        <SettingRow title={t("context.prompts.slot")}>
          <ToggleGroup
            variant="outline"
            spacing={0}
            aria-label={t("context.prompts.slot")}
            value={[slot]}
            onValueChange={(value) => {
              const found = SLOTS.find((s) => s === value[0]);
              if (found !== undefined) setSlot(found);
            }}
          >
            {SLOTS.map((entry) => (
              <ToggleGroupItem key={entry} value={entry}>
                {t(`context.prompts.slotShort.${entry}`)}
              </ToggleGroupItem>
            ))}
          </ToggleGroup>
        </SettingRow>

        <SettingRow title={t("context.prompts.scope")}>
          <ToggleGroup
            variant="outline"
            spacing={0}
            aria-label={t("context.prompts.scope")}
            value={[scope]}
            onValueChange={(value) => {
              const next = value[0];
              if (next === "global" || next === "project" || next === "preset") setScope(next);
            }}
          >
            {scopeItems.map((entry) => (
              <ToggleGroupItem key={entry.value} value={entry.value}>
                {entry.label}
              </ToggleGroupItem>
            ))}
          </ToggleGroup>
        </SettingRow>

        {scope === "preset" ? (
          <SettingRow
            title={t("context.prompts.presetName")}
            below={
              presets.length > 0 ? (
                <div className="mt-2 flex flex-wrap items-center gap-1.5">
                  <span className="text-xs text-muted-foreground">{t("context.prompts.existingPresets")}</span>
                  {presets.map((name) => (
                    <Button
                      key={name}
                      type="button"
                      size="xs"
                      variant={presetName.trim() === name ? "secondary" : "outline"}
                      onClick={() => setPresetName(name)}
                    >
                      {name}
                    </Button>
                  ))}
                </div>
              ) : undefined
            }
          >
            <Input
              type="text"
              aria-label={t("context.prompts.presetName")}
              value={presetName}
              onChange={(e) => setPresetName(e.target.value)}
              placeholder={t("context.prompts.presetPlaceholder")}
              className="w-56"
            />
          </SettingRow>
        ) : null}

        <SettingRow
          title={t("context.prompts.mode")}
          description={t(mode === "append" ? "context.prompts.modeHint.append" : "context.prompts.modeHint.replace")}
        >
          <ToggleGroup
            variant="outline"
            spacing={0}
            aria-label={t("context.prompts.mode")}
            value={[mode]}
            onValueChange={(value) => {
              const next = value[0];
              if (next === "replace" && mode !== "replace") {
                if (content.trim() === "" && baseBeforeScope.trim() !== "") {
                  setContent(baseBeforeScope);
                  autoPrefilledRef.current = baseBeforeScope;
                } else {
                  autoPrefilledRef.current = null;
                }
                setMode("replace");
                setDirty(true);
                setSavedHint(false);
              } else if (next === "append" && mode !== "append") {
                if (autoPrefilledRef.current !== null && content === autoPrefilledRef.current) {
                  setContent("");
                  autoPrefilledRef.current = null;
                  setDirty(currentMatch !== undefined && currentMatch.mode !== "append");
                } else {
                  autoPrefilledRef.current = null;
                  setDirty(true);
                }
                setMode("append");
                setSavedHint(false);
              }
            }}
          >
            {modeItems.map((entry) => (
              <ToggleGroupItem key={entry.value} value={entry.value}>
                {entry.label}
              </ToggleGroupItem>
            ))}
          </ToggleGroup>
        </SettingRow>

        <Separator />

        <div className="flex flex-col gap-3 px-4 py-3.5">
          <Textarea
            rows={mode === "replace" ? 11 : 7}
            aria-label={t("context.prompts.title")}
            disabled={!connected || !canUseScope || busy}
            value={content}
            onChange={(e) => {
              autoPrefilledRef.current = null;
              setContent(e.target.value);
              setDirty(true);
              setSavedHint(false);
            }}
            placeholder={t("context.prompts.contentPlaceholder")}
            className={cn("font-mono text-code", mode === "replace" ? "min-h-56" : "min-h-40")}
          />
          {errorText !== null && <RowError className="mt-0">{errorText}</RowError>}
          <div className="flex flex-wrap items-center justify-between gap-2">
            <div className="min-h-4 text-xs">
              {dirty ? (
                <span className="text-muted-foreground">{t("context.prompts.unsaved")}</span>
              ) : savedHint ? (
                <span className="text-success">{t("context.prompts.saved")}</span>
              ) : null}
            </div>
            <div className="flex items-center gap-2">
              {mode === "replace" && content !== baseBeforeScope && baseBeforeScope.trim() !== "" ? (
                <Button
                  type="button"
                  size="sm"
                  variant="ghost"
                  disabled={!connected || !canUseScope || busy}
                  onClick={() => {
                    autoPrefilledRef.current = null;
                    setContent(baseBeforeScope);
                    setDirty(true);
                    setSavedHint(false);
                  }}
                >
                  {t("context.prompts.loadBase")}
                </Button>
              ) : null}
              <Button
                type="button"
                size="sm"
                variant="outline"
                disabled={!connected || !canUseScope || busy}
                onClick={handleReset}
              >
                {t("context.prompts.reset")}
              </Button>
              <Button type="button" size="sm" disabled={!connected || !canUseScope || busy} onClick={handleSave}>
                {t("context.prompts.save")}
              </Button>
            </div>
          </div>
        </div>
      </SettingGroup>

      <SettingGroup>
        <Collapsible open={previewOpen} onOpenChange={setPreviewOpen}>
          <CollapsibleTrigger
            render={
              <button
                type="button"
                className="flex w-full items-center justify-between gap-3 px-4 py-3 text-left transition-colors outline-none hover:bg-muted/40 focus-visible:ring-2 focus-visible:ring-ring/50"
              />
            }
          >
            <div className="min-w-0 flex-1">
              <div className="text-sm font-medium text-foreground">{t("context.prompts.defaultPreview")}</div>
              <div className="mt-0.5 text-xs text-muted-foreground">
                {t("context.prompts.defaultPreviewHint", { slot: t(`context.prompts.slot.${slot}`) })}
              </div>
            </div>
            <ChevronRight
              aria-hidden="true"
              className={cn(
                "size-4 shrink-0 text-muted-foreground transition-transform duration-150",
                previewOpen && "rotate-90",
              )}
            />
          </CollapsibleTrigger>
          <CollapsibleContent className="border-t border-border p-4">
            <CodeBlock size="sm">
              <CodeBlockActions>
                <CodeBlockCopyButton
                  value={defaults[slot]}
                  copyLabel={t("context.prompts.copyDefault")}
                  copiedLabel={t("context.prompts.copied")}
                />
              </CodeBlockActions>
              <CodeBlockContent wrap className="max-h-56 text-muted-foreground">
                {defaults[slot]}
              </CodeBlockContent>
            </CodeBlock>
          </CollapsibleContent>
        </Collapsible>
      </SettingGroup>
    </div>
  );
}
