// Chat settings section (`settings.chat.section`) for auto-title, auto-compaction threshold, and auxiliary models.
// Built on official shadcn `Switch`, `Select`, `Slider`, and `SettingGroup`/`SettingRow`.

import type { ModelId } from "@sokami/contracts";
import type { ConnectionState } from "@sokami/desktop-connection";
import type { SlotComponentProps } from "@sokami/desktop-slots";
import type { ModelProvider } from "@sokami/host-models/protocol";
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
    compactionEnabled: Source<boolean | undefined>;
    compactionThreshold: Source<number | undefined>;
    compactionModel: Source<ModelId | null | undefined>;
  };
  onSetAutoTitle(enabled: boolean): Promise<void>;
  onSetTitleModel(modelId: ModelId | null): Promise<void>;
  onSetCompactionEnabled(enabled: boolean): Promise<void>;
  onSetCompactionThreshold(threshold: number): Promise<void>;
  onSetCompactionModel(modelId: ModelId | null): Promise<void>;
}

export type ChatAuxSettingsProps = SlotComponentProps<
  "settings.chat.section",
  // biome-ignore lint/complexity/noBannedTypes: no child slots.
  {},
  undefined,
  ChatAuxSettingsInjected
>;

const INHERIT_MODEL_SENTINEL = "__inherit__";

export function ChatAuxSettingsSection({
  t,
  useConnection,
  useProviders,
  useAutoTitle,
  useTitleModel,
  useCompactionEnabled,
  useCompactionThreshold,
  useCompactionModel,
  onSetAutoTitle,
  onSetTitleModel,
  onSetCompactionEnabled,
  onSetCompactionThreshold,
  onSetCompactionModel,
}: ChatAuxSettingsProps) {
  const connected = useConnection((c) => c.state === "connected");
  const models = useProviders().flatMap((p) => p.models);
  const autoTitle = useAutoTitle();
  const titleModel = useTitleModel();
  const compactionEnabled = useCompactionEnabled();
  const compactionThreshold = useCompactionThreshold();
  const compactionModel = useCompactionModel();

  const savedPct = Math.round((compactionThreshold ?? 0.8) * 100);
  const [draftPct, setDraftPct] = useState(savedPct);
  useEffect(() => {
    setDraftPct(savedPct);
  }, [savedPct]);

  const modelItems = [
    { value: INHERIT_MODEL_SENTINEL, label: t("context.settings.inheritSessionModel") },
    ...models.map((m) => ({ value: m.id, label: m.name })),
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
          </>
        ) : null}
      </SettingGroup>
    </>
  );
}
