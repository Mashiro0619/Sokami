// Chat settings section (`settings.chat.section`) for auto-title, auto-compaction threshold, and auxiliary models.

import type { ModelId } from "@sokami/contracts";
import type { ConnectionState } from "@sokami/desktop-connection";
import type { SlotComponentProps } from "@sokami/desktop-slots";
import type { ModelProvider } from "@sokami/host-models/protocol";
import type { Source } from "@sokami/store";
import { toast } from "@sokami/ui-desktop/components/sonner";
import { Switch } from "@sokami/ui-desktop/components/switch";
import { SettingGroup, SettingRow } from "@sokami/ui-desktop/composed/setting-row";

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

  const thresholdPct = Math.round((compactionThreshold ?? 0.8) * 100);
  const reportSaveError = (): void => {
    toast(t("context.settings.saveFailed"));
  };

  return (
    <SettingGroup title={t("context.settings.automationGroup")}>
      <SettingRow title={t("context.settings.autoTitle")} description={t("context.settings.autoTitleHint")}>
        <Switch
          aria-label={t("context.settings.autoTitle")}
          disabled={!connected}
          checked={autoTitle !== false}
          onCheckedChange={(v) => void onSetAutoTitle(v).catch(reportSaveError)}
        />
      </SettingRow>

      <SettingRow title={t("context.settings.titleModel")}>
        <select
          aria-label={t("context.settings.titleModel")}
          disabled={!connected}
          value={titleModel ?? ""}
          onChange={(e) =>
            void onSetTitleModel(e.target.value === "" ? null : (e.target.value as ModelId)).catch(reportSaveError)
          }
          className="h-8 min-w-52 max-w-68 rounded-md border border-input bg-background px-2.5 text-xs text-foreground"
        >
          <option value="">{t("context.settings.inheritSessionModel")}</option>
          {models.map((m) => (
            <option key={m.id} value={m.id}>
              {m.name}
            </option>
          ))}
        </select>
      </SettingRow>

      <SettingRow
        title={t("context.settings.compactionEnabled")}
        description={t("context.settings.compactionEnabledHint")}
      >
        <Switch
          aria-label={t("context.settings.compactionEnabled")}
          disabled={!connected}
          checked={compactionEnabled !== false}
          onCheckedChange={(v) => void onSetCompactionEnabled(v).catch(reportSaveError)}
        />
      </SettingRow>

      <SettingRow title={t("context.settings.compactionThreshold", { percent: thresholdPct })}>
        <input
          type="range"
          aria-label={t("context.settings.compactionThreshold", { percent: thresholdPct })}
          min={50}
          max={95}
          step={5}
          disabled={!connected}
          value={thresholdPct}
          onChange={(e) => void onSetCompactionThreshold(Number(e.target.value) / 100).catch(reportSaveError)}
          className="w-36 accent-primary"
        />
      </SettingRow>

      <SettingRow title={t("context.settings.compactionModel")}>
        <select
          aria-label={t("context.settings.compactionModel")}
          disabled={!connected}
          value={compactionModel ?? ""}
          onChange={(e) =>
            void onSetCompactionModel(e.target.value === "" ? null : (e.target.value as ModelId)).catch(reportSaveError)
          }
          className="h-8 min-w-52 max-w-68 rounded-md border border-input bg-background px-2.5 text-xs text-foreground"
        >
          <option value="">{t("context.settings.inheritSessionModel")}</option>
          {models.map((m) => (
            <option key={m.id} value={m.id}>
              {m.name}
            </option>
          ))}
        </select>
      </SettingRow>
    </SettingGroup>
  );
}
