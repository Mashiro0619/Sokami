// Chat settings section (`settings.chat.section`) for auto-title, auto-compaction threshold, and auxiliary models.
// Built on official shadcn `Switch`, `Select`, `Slider`, and `SettingGroup`/`SettingRow`.

import type { ModelId } from "@sokami/contracts";
import type { ConnectionState } from "@sokami/desktop-connection";
import type { SlotComponentProps } from "@sokami/desktop-slots";
import type { ModelProvider, ReasoningLevel } from "@sokami/host-models/protocol";
import type { Source } from "@sokami/store";
import { Button } from "@sokami/ui-desktop/components/button";
import {
  Combobox,
  ComboboxContent,
  ComboboxEmpty,
  ComboboxInput,
  ComboboxItem,
  ComboboxList,
  ComboboxTrigger,
} from "@sokami/ui-desktop/components/combobox";
import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from "@sokami/ui-desktop/components/select";
import { Slider } from "@sokami/ui-desktop/components/slider";
import { Switch } from "@sokami/ui-desktop/components/switch";
import { RowError } from "@sokami/ui-desktop/composed/row-error";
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

interface AuxModelOption {
  readonly value: string;
  readonly label: string;
  readonly providerName?: string;
}

function AuxModelPicker({
  value,
  options,
  ariaLabel,
  searchPlaceholder,
  emptyLabel,
  disabled,
  onSelect,
}: {
  value: string;
  options: readonly AuxModelOption[];
  ariaLabel: string;
  searchPlaceholder: string;
  emptyLabel: string;
  disabled: boolean;
  onSelect(nextValue: string): void;
}) {
  const [open, setOpen] = useState(false);
  const selectedOption = options.find((opt) => opt.value === value) ?? options[0];
  return (
    <Combobox
      items={options}
      value={selectedOption ?? null}
      open={open}
      onOpenChange={setOpen}
      disabled={disabled}
      itemToStringLabel={(item) =>
        item.providerName !== undefined ? `${item.providerName} / ${item.label}` : item.label
      }
      isItemEqualToValue={(a, b) => a.value === b.value}
      onValueChange={(next) => {
        if (next === null) return;
        setOpen(false);
        if (next.value !== value) onSelect(next.value);
      }}
    >
      <ComboboxTrigger
        render={
          <Button
            type="button"
            variant="outline"
            disabled={disabled}
            aria-label={ariaLabel}
            className="min-w-52 max-w-68 justify-between font-normal"
          />
        }
      >
        <span className="min-w-0 truncate text-left">
          {selectedOption === undefined
            ? ""
            : selectedOption.providerName !== undefined
              ? `${selectedOption.providerName} / ${selectedOption.label}`
              : selectedOption.label}
        </span>
      </ComboboxTrigger>
      <ComboboxContent side="bottom" align="end" className="w-72">
        <ComboboxInput showSearch showTrigger={false} placeholder={searchPlaceholder} />
        <ComboboxEmpty>{emptyLabel}</ComboboxEmpty>
        <ComboboxList>
          {(item: AuxModelOption) => (
            <ComboboxItem key={item.value} value={item}>
              <div className="flex min-w-0 flex-1 flex-col">
                <span className="truncate">{item.label}</span>
                {item.providerName !== undefined ? (
                  <span className="truncate text-xs text-muted-foreground">{item.providerName}</span>
                ) : null}
              </div>
            </ComboboxItem>
          )}
        </ComboboxList>
      </ComboboxContent>
    </Combobox>
  );
}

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
  const providers = useProviders();
  const models = providers.flatMap((p) => p.models);
  const [saveErrorKey, setSaveErrorKey] = useState<"title" | "compaction" | "cache" | null>(null);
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

  const multiProvider = providers.length > 1;
  const modelItems: readonly AuxModelOption[] = [
    { value: INHERIT_MODEL_SENTINEL, label: t("context.settings.inheritSessionModel") },
    ...providers.flatMap((provider) =>
      provider.models.map((m) => ({
        value: m.id,
        label: m.name,
        ...(multiProvider ? { providerName: provider.name } : {}),
      })),
    ),
  ];
  const selectedTitleModel = titleModel != null ? models.find((m) => m.id === titleModel) : undefined;
  const titleSupportsReasoning = selectedTitleModel === undefined || selectedTitleModel.reasoningLevels.length > 0;
  const titleReasoningLevels: readonly ReasoningLevel[] =
    selectedTitleModel === undefined
      ? REASONING_LEVELS
      : selectedTitleModel.reasoningLevels.length > 0
        ? ["off", ...selectedTitleModel.reasoningLevels]
        : ["off"];
  const titleReasoningItems = titleReasoningLevels.map((lvl) => ({
    value: lvl,
    label: t(`context.settings.reasoning.${lvl}`),
  }));
  const selectedCompactionModel = compactionModel != null ? models.find((m) => m.id === compactionModel) : undefined;
  const compactionSupportsReasoning =
    selectedCompactionModel === undefined || selectedCompactionModel.reasoningLevels.length > 0;
  const compactionReasoningLevels: readonly ReasoningLevel[] =
    selectedCompactionModel === undefined
      ? REASONING_LEVELS
      : selectedCompactionModel.reasoningLevels.length > 0
        ? ["off", ...selectedCompactionModel.reasoningLevels]
        : ["off"];
  const compactionReasoningItems = [
    { value: AUTO_REASONING_SENTINEL, label: t("context.settings.reasoning.auto") },
    ...compactionReasoningLevels.map((lvl) => ({
      value: lvl,
      label: t(`context.settings.reasoning.${lvl}`),
    })),
  ];

  const runSave = (section: "title" | "compaction" | "cache", promise: Promise<void>): void => {
    void promise.then(
      () => setSaveErrorKey((cur) => (cur === section ? null : cur)),
      () => setSaveErrorKey(section),
    );
  };

  const titleEnabled = autoTitle !== false;
  const compactionOn = compactionEnabled !== false;

  return (
    <>
      <SettingGroup title={t("context.settings.titleGroup")}>
        <SettingRow
          title={t("context.settings.autoTitle")}
          description={t("context.settings.autoTitleHint")}
          below={saveErrorKey === "title" ? <RowError>{t("context.settings.saveFailed")}</RowError> : undefined}
        >
          <Switch
            aria-label={t("context.settings.autoTitle")}
            disabled={!connected}
            checked={titleEnabled}
            onCheckedChange={(v) => runSave("title", onSetAutoTitle(v))}
          />
        </SettingRow>

        {titleEnabled ? (
          <>
            <SettingRow title={t("context.settings.titleModel")} description={t("context.settings.titleModelHint")}>
              <AuxModelPicker
                value={titleModel ?? INHERIT_MODEL_SENTINEL}
                options={modelItems}
                ariaLabel={t("context.settings.titleModel")}
                searchPlaceholder={t("context.settings.modelSearchPlaceholder")}
                emptyLabel={t("context.settings.modelSearchEmpty")}
                disabled={!connected}
                onSelect={(value) =>
                  runSave("title", onSetTitleModel(value === INHERIT_MODEL_SENTINEL ? null : (value as ModelId)))
                }
              />
            </SettingRow>
            <SettingRow
              title={t("context.settings.titleReasoning")}
              description={t("context.settings.titleReasoningHint")}
            >
              <Select
                items={titleReasoningItems}
                disabled={!connected || !titleSupportsReasoning}
                value={titleReasoningLevels.includes(titleReasoning) ? titleReasoning : "off"}
                onValueChange={(value) => {
                  const found = REASONING_LEVELS.find((lvl) => lvl === value);
                  if (found !== undefined) runSave("title", onSetTitleReasoning(found));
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
          below={saveErrorKey === "compaction" ? <RowError>{t("context.settings.saveFailed")}</RowError> : undefined}
        >
          <Switch
            aria-label={t("context.settings.compactionEnabled")}
            disabled={!connected}
            checked={compactionOn}
            onCheckedChange={(v) => runSave("compaction", onSetCompactionEnabled(v))}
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
                        void onSetCompactionThreshold(val / 100).then(
                          () => setSaveErrorKey((cur) => (cur === "compaction" ? null : cur)),
                          () => {
                            setDraftPct(savedPct);
                            setSaveErrorKey("compaction");
                          },
                        );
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
              <AuxModelPicker
                value={compactionModel ?? INHERIT_MODEL_SENTINEL}
                options={modelItems}
                ariaLabel={t("context.settings.compactionModel")}
                searchPlaceholder={t("context.settings.modelSearchPlaceholder")}
                emptyLabel={t("context.settings.modelSearchEmpty")}
                disabled={!connected}
                onSelect={(value) =>
                  runSave(
                    "compaction",
                    onSetCompactionModel(value === INHERIT_MODEL_SENTINEL ? null : (value as ModelId)),
                  )
                }
              />
            </SettingRow>

            <SettingRow
              title={t("context.settings.compactionReasoning")}
              description={t("context.settings.compactionReasoningHint")}
            >
              <Select
                items={compactionReasoningItems}
                disabled={!connected || !compactionSupportsReasoning}
                value={
                  compactionReasoning !== null && compactionReasoningLevels.includes(compactionReasoning)
                    ? compactionReasoning
                    : AUTO_REASONING_SENTINEL
                }
                onValueChange={(value) => {
                  if (value === null) return;
                  if (value === AUTO_REASONING_SENTINEL) {
                    runSave("compaction", onSetCompactionReasoning(null));
                    return;
                  }
                  const found = REASONING_LEVELS.find((lvl) => lvl === value);
                  if (found !== undefined) runSave("compaction", onSetCompactionReasoning(found));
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
          below={saveErrorKey === "cache" ? <RowError>{t("context.settings.saveFailed")}</RowError> : undefined}
        >
          <Switch
            aria-label={t("context.settings.cacheWarmingEnabled")}
            disabled={!connected}
            checked={cacheWarmingOn}
            onCheckedChange={(v) => runSave("cache", onSetCacheWarmingEnabled(v))}
          />
        </SettingRow>
      </SettingGroup>
    </>
  );
}
