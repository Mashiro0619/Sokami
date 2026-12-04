// Chat settings section (`settings.chat.section`) for auto-title, auto-compaction threshold, and auxiliary models.
// Built on official shadcn `Switch`, `Select`, `Slider`, and `SettingGroup`/`SettingRow`.

import type { ModelId } from "@sokami/contracts";
import type { ConnectionState } from "@sokami/desktop-connection";
import type { SlotComponentProps } from "@sokami/desktop-slots";
import type { ModelProvider, ReasoningLevel } from "@sokami/host-models/protocol";
import type { Source } from "@sokami/store";
import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from "@sokami/ui-desktop/components/select";
import { Slider } from "@sokami/ui-desktop/components/slider";
import { toast } from "@sokami/ui-desktop/components/sonner";
import { Switch } from "@sokami/ui-desktop/components/switch";
import { SettingGroup, SettingRow } from "@sokami/ui-desktop/composed/setting-row";
import { useEffect, useState } from "react";

export interface ChatAuxSettingsInjected {
  sources: {
    connection: Source<ConnectionState>;
    providers: Source<readonly ModelProvider[]>;
    autoTitle: Source<boolean | undefined>;
    titleModel: Source<ModelId | null | undefined>;
    titleReasoning: Source<ReasoningLevel | undefined>;
    compactionEnabled: Source<boolean | undefined>;
    compactionThreshold: Source<number | undefined>;
    compactionModel: Source<ModelId | null | undefined>;
    compactionReasoning: Source<ReasoningLevel | null | undefined>;
    cacheWarmingEnabled: Source<boolean | undefined>;
  };
  onSetAutoTitle(enabled: boolean): Promise<void>;
  onSetTitleModel(modelId: ModelId | null): Promise<void>;
  onSetTitleReasoning(reasoning: ReasoningLevel): Promise<void>;
  onSetCompactionEnabled(enabled: boolean): Promise<void>;
  onSetCompactionThreshold(threshold: number): Promise<void>;
  onSetCompactionModel(modelId: ModelId | null): Promise<void>;
  onSetCompactionReasoning(reasoning: ReasoningLevel | null): Promise<void>;
  onSetCacheWarmingEnabled(enabled: boolean): Promise<void>;
}

export type ChatAuxSettingsProps = SlotComponentProps<
  "settings.chat.section",
  // biome-ignore lint/complexity/noBannedTypes: no child slots.
  {},
  undefined,
  ChatAuxSettingsInjected
>;

const INHERIT_MODEL_SENTINEL = "__inherit__";
const AUTO_REASONING_SENTINEL = "__auto__";
const REASONING_LEVELS: readonly ReasoningLevel[] = ["off", "minimal", "low", "medium", "high", "xhigh", "max"];

export function ChatAuxSettingsSection({
  t,
  useConnection,
  useProviders,
  useAutoTitle,
  useTitleModel,
  useTitleReasoning,
  useCompactionEnabled,
  useCompactionThreshold,
  useCompactionModel,
  useCompactionReasoning,
  useCacheWarmingEnabled,
  onSetAutoTitle,
  onSetTitleModel,
  onSetTitleReasoning,
  onSetCompactionEnabled,
  onSetCompactionThreshold,
  onSetCompactionModel,
  onSetCompactionReasoning,
  onSetCacheWarmingEnabled,
}: ChatAuxSettingsProps) {
  const connected = useConnection((c) => c.state === "connected");
  const models = useProviders().flatMap((p) => p.models);
  const autoTitle = useAutoTitle();
  const titleModel = useTitleModel();
  const titleReasoning = useTitleReasoning() ?? "off";
  const compactionEnabled = useCompactionEnabled();
  const compactionThreshold = useCompactionThreshold();
  const compactionModel = useCompactionModel();
  const compactionReasoning = useCompactionReasoning() ?? null;
  const cacheWarmingOn = useCacheWarmingEnabled() === true;

  const savedPct = Math.round((compactionThreshold ?? 0.8) * 100);
  const [draftPct, setDraftPct] = useState(savedPct);
  useEffect(() => {
    setDraftPct(savedPct);
  }, [savedPct]);

  const modelItems = [
    { value: INHERIT_MODEL_SENTINEL, label: t("context.settings.inheritSessionModel") },
    ...models.map((m) => ({ value: m.id, label: m.name })),
  ];
  const selectedTitleModel = titleModel != null ? models.find((m) => m.id === titleModel) : undefined;
  const titleReasoningLevels: readonly ReasoningLevel[] =
    selectedTitleModel !== undefined && selectedTitleModel.reasoningLevels.length > 0
      ? ["off", ...selectedTitleModel.reasoningLevels]
      : REASONING_LEVELS;
  const titleReasoningItems = titleReasoningLevels.map((lvl) => ({
    value: lvl,
    label: t(`context.settings.reasoning.${lvl}`),
  }));
  const selectedCompactionModel = compactionModel != null ? models.find((m) => m.id === compactionModel) : undefined;
  const compactionReasoningLevels: readonly ReasoningLevel[] =
    selectedCompactionModel !== undefined && selectedCompactionModel.reasoningLevels.length > 0
      ? ["off", ...selectedCompactionModel.reasoningLevels]
      : REASONING_LEVELS;
  const compactionReasoningItems = [
    { value: AUTO_REASONING_SENTINEL, label: t("context.settings.reasoning.auto") },
    ...compactionReasoningLevels.map((lvl) => ({
      value: lvl,
      label: t(`context.settings.reasoning.${lvl}`),
    })),
  ];

  const reportSaveError = (): void => {
    toast(t("context.settings.saveFailed"));
  };

  const titleEnabled = autoTitle !== false;
  const compactionOn = compactionEnabled !== false;

  return (
    <>
      <SettingGroup title={t("context.settings.titleGroup")}>
        <SettingRow title={t("context.settings.autoTitle")} description={t("context.settings.autoTitleHint")}>
          <Switch
            aria-label={t("context.settings.autoTitle")}
            disabled={!connected}
            checked={titleEnabled}
            onCheckedChange={(v) => void onSetAutoTitle(v).catch(reportSaveError)}
          />
        </SettingRow>

        {titleEnabled ? (
          <>
            <SettingRow title={t("context.settings.titleModel")} description={t("context.settings.titleModelHint")}>
              <Select
                items={modelItems}
                disabled={!connected}
                value={titleModel ?? INHERIT_MODEL_SENTINEL}
                onValueChange={(value) => {
                  if (value === null) return;
                  void onSetTitleModel(value === INHERIT_MODEL_SENTINEL ? null : (value as ModelId)).catch(
                    reportSaveError,
                  );
                }}
              >
                <SelectTrigger aria-label={t("context.settings.titleModel")} className="min-w-52 max-w-68">
                  <SelectValue />
                </SelectTrigger>
                <SelectContent aria-label={t("context.settings.titleModel")}>
                  {modelItems.map((entry) => (
                    <SelectItem key={entry.value} value={entry.value}>
                      {entry.label}
                    </SelectItem>
                  ))}
                </SelectContent>
              </Select>
            </SettingRow>
            <SettingRow
              title={t("context.settings.titleReasoning")}
              description={t("context.settings.titleReasoningHint")}
            >
              <Select
                items={titleReasoningItems}
                disabled={!connected}
                value={titleReasoningLevels.includes(titleReasoning) ? titleReasoning : "off"}
                onValueChange={(value) => {
                  const found = REASONING_LEVELS.find((lvl) => lvl === value);
                  if (found !== undefined) void onSetTitleReasoning(found).catch(reportSaveError);
                }}
              >
                <SelectTrigger aria-label={t("context.settings.titleReasoning")} className="min-w-28">
                  <SelectValue />
                </SelectTrigger>
                <SelectContent aria-label={t("context.settings.titleReasoning")}>
                  {titleReasoningItems.map((entry) => (
                    <SelectItem key={entry.value} value={entry.value}>
                      {entry.label}
                    </SelectItem>
                  ))}
                </SelectContent>
              </Select>
            </SettingRow>
          </>
        ) : null}
      </SettingGroup>

      <SettingGroup title={t("context.settings.compactionGroup")}>
        <SettingRow
          title={t("context.settings.compactionEnabled")}
          description={t("context.settings.compactionEnabledHint")}
        >
          <Switch
            aria-label={t("context.settings.compactionEnabled")}
            disabled={!connected}
            checked={compactionOn}
            onCheckedChange={(v) => void onSetCompactionEnabled(v).catch(reportSaveError)}
          />
        </SettingRow>

        {compactionOn ? (
          <>
            <SettingRow
              title={t("context.settings.compactionThreshold")}
              description={t("context.settings.compactionThresholdHint")}
            >
              <div className="flex items-center gap-3">
                <div className="w-36 py-2">
                  <Slider
                    aria-label={t("context.settings.compactionThreshold")}
                    min={50}
                    max={95}
                    step={5}
                    disabled={!connected}
                    value={[draftPct]}
                    onValueChange={(next) => {
                      const val = Array.isArray(next) ? next[0] : next;
                      if (typeof val === "number") setDraftPct(val);
                    }}
                    onValueCommitted={(next) => {
                      const val = Array.isArray(next) ? next[0] : next;
                      if (typeof val === "number" && val !== savedPct) {
                        void onSetCompactionThreshold(val / 100).catch(() => {
                          setDraftPct(savedPct);
                          reportSaveError();
                        });
                      }
                    }}
                  />
                </div>
                <span className="w-10 text-right font-mono text-xs text-muted-foreground tabular-nums">
                  {draftPct}%
                </span>
              </div>
            </SettingRow>

            <SettingRow
              title={t("context.settings.compactionModel")}
              description={t("context.settings.compactionModelHint")}
            >
              <Select
                items={modelItems}
                disabled={!connected}
                value={compactionModel ?? INHERIT_MODEL_SENTINEL}
                onValueChange={(value) => {
                  if (value === null) return;
                  void onSetCompactionModel(value === INHERIT_MODEL_SENTINEL ? null : (value as ModelId)).catch(
                    reportSaveError,
                  );
                }}
              >
                <SelectTrigger aria-label={t("context.settings.compactionModel")} className="min-w-52 max-w-68">
                  <SelectValue />
                </SelectTrigger>
                <SelectContent aria-label={t("context.settings.compactionModel")}>
                  {modelItems.map((entry) => (
                    <SelectItem key={entry.value} value={entry.value}>
                      {entry.label}
                    </SelectItem>
                  ))}
                </SelectContent>
              </Select>
            </SettingRow>

            <SettingRow
              title={t("context.settings.compactionReasoning")}
              description={t("context.settings.compactionReasoningHint")}
            >
              <Select
                items={compactionReasoningItems}
                disabled={!connected}
                value={
                  compactionReasoning !== null && compactionReasoningLevels.includes(compactionReasoning)
                    ? compactionReasoning
                    : AUTO_REASONING_SENTINEL
                }
                onValueChange={(value) => {
                  if (value === null) return;
                  if (value === AUTO_REASONING_SENTINEL) {
                    void onSetCompactionReasoning(null).catch(reportSaveError);
                    return;
                  }
                  const found = REASONING_LEVELS.find((lvl) => lvl === value);
                  if (found !== undefined) void onSetCompactionReasoning(found).catch(reportSaveError);
                }}
              >
                <SelectTrigger aria-label={t("context.settings.compactionReasoning")} className="min-w-36">
                  <SelectValue />
                </SelectTrigger>
                <SelectContent aria-label={t("context.settings.compactionReasoning")}>
                  {compactionReasoningItems.map((entry) => (
                    <SelectItem key={entry.value} value={entry.value}>
                      {entry.label}
                    </SelectItem>
                  ))}
                </SelectContent>
              </Select>
            </SettingRow>
          </>
        ) : null}
      </SettingGroup>

      <SettingGroup title={t("context.settings.cacheGroup")}>
        <SettingRow
          title={t("context.settings.cacheWarmingEnabled")}
          description={t("context.settings.cacheWarmingEnabledHint")}
        >
          <Switch
            aria-label={t("context.settings.cacheWarmingEnabled")}
            disabled={!connected}
            checked={cacheWarmingOn}
            onCheckedChange={(v) => void onSetCacheWarmingEnabled(v).catch(reportSaveError)}
          />
        </SettingRow>
      </SettingGroup>
    </>
  );
}
