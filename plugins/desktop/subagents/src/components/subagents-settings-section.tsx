// Chat settings section (`settings.chat.section`) for subagent default model, concurrency limit, and delegation depth.

import type { ModelId } from "@sokami/contracts";
import type { SlotComponentProps } from "@sokami/desktop-slots";
import type { ModelProvider } from "@sokami/host-models/protocol";
import type { Source } from "@sokami/store";
import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from "@sokami/ui-desktop/components/select";
import { toast } from "@sokami/ui-desktop/components/sonner";
import { SettingGroup, SettingRow } from "@sokami/ui-desktop/composed/setting-row";

export interface SubagentsSettingsInjected {
  sources: {
    connected: Source<boolean>;
    providers: Source<readonly ModelProvider[]>;
    defaultModel: Source<ModelId | null | undefined>;
    maxConcurrent: Source<number | undefined>;
    maxDepth: Source<number | undefined>;
  };
  onSetDefaultModel(modelId: ModelId | null): Promise<void>;
  onSetMaxConcurrent(value: number): Promise<void>;
  onSetMaxDepth(value: number): Promise<void>;
}

export type SubagentsSettingsProps = SlotComponentProps<
  "settings.chat.section",
  // biome-ignore lint/complexity/noBannedTypes: no child slots.
  {},
  undefined,
  SubagentsSettingsInjected
>;

const INHERIT_PARENT_SENTINEL = "__inherit_parent__";
const CONCURRENT_OPTIONS = [1, 2, 3, 4, 5, 6, 8, 10, 12, 16, 20] as const;
const DEPTH_OPTIONS = [1, 2, 3, 4, 5] as const;

export function SubagentsSettingsSection({
  t,
  useConnected,
  useProviders,
  useDefaultModel,
  useMaxConcurrent,
  useMaxDepth,
  onSetDefaultModel,
  onSetMaxConcurrent,
  onSetMaxDepth,
}: SubagentsSettingsProps) {
  const connected = useConnected();
  const models = useProviders().flatMap((p) => p.models);
  const defaultModel = useDefaultModel() ?? null;
  const maxConcurrent = useMaxConcurrent() ?? 5;
  const maxDepth = useMaxDepth() ?? 2;

  const defaultModelMissing = defaultModel !== null && models.length > 0 && !models.some((m) => m.id === defaultModel);
  const modelItems = [
    { value: INHERIT_PARENT_SENTINEL, label: t("subagents.settings.inheritParent") },
    ...models.map((m) => ({ value: m.id, label: m.name })),
  ];
  const concurrentValues = CONCURRENT_OPTIONS.includes(maxConcurrent as (typeof CONCURRENT_OPTIONS)[number])
    ? [...CONCURRENT_OPTIONS]
    : [...CONCURRENT_OPTIONS, maxConcurrent].sort((a, b) => a - b);
  const concurrentItems = concurrentValues.map((count) => ({
    value: String(count),
    label: t("subagents.settings.concurrentUnit", { count }),
  }));
  const depthItems = DEPTH_OPTIONS.map((count) => ({
    value: String(count),
    label: t("subagents.settings.depthUnit", { count }),
  }));

  const save = (fn: () => Promise<void>): void => {
    void fn().catch((error) => {
      toast.error(
        t("subagents.settings.saveFailed", {
          message: error instanceof Error ? error.message : String(error),
        }),
      );
    });
  };

  return (
    <SettingGroup title={t("subagents.settings.title")}>
      <SettingRow
        title={t("subagents.settings.defaultModel")}
        description={
          defaultModelMissing ? t("subagents.settings.defaultModelMissing") : t("subagents.settings.defaultModelHint")
        }
      >
        <Select
          items={modelItems}
          disabled={!connected}
          value={
            defaultModel !== null && models.some((m) => m.id === defaultModel) ? defaultModel : INHERIT_PARENT_SENTINEL
          }
          onValueChange={(value) => {
            if (value === null) return;
            save(() => onSetDefaultModel(value === INHERIT_PARENT_SENTINEL ? null : (value as ModelId)));
          }}
        >
          <SelectTrigger aria-label={t("subagents.settings.defaultModel")} className="min-w-44 max-w-60">
            <SelectValue />
          </SelectTrigger>
          <SelectContent align="end" aria-label={t("subagents.settings.defaultModel")}>
            {modelItems.map((entry) => (
              <SelectItem key={entry.value} value={entry.value}>
                {entry.label}
              </SelectItem>
            ))}
          </SelectContent>
        </Select>
      </SettingRow>

      <SettingRow title={t("subagents.settings.maxConcurrent")} description={t("subagents.settings.maxConcurrentHint")}>
        <Select
          items={concurrentItems}
          disabled={!connected}
          value={String(maxConcurrent)}
          onValueChange={(value) => {
            if (value === null) return;
            const parsed = Number.parseInt(value, 10);
            if (Number.isInteger(parsed) && parsed >= 1 && parsed <= 20) {
              save(() => onSetMaxConcurrent(parsed));
            }
          }}
        >
          <SelectTrigger aria-label={t("subagents.settings.maxConcurrent")} className="w-28">
            <SelectValue />
          </SelectTrigger>
          <SelectContent align="end" aria-label={t("subagents.settings.maxConcurrent")}>
            {concurrentItems.map((entry) => (
              <SelectItem key={entry.value} value={entry.value}>
                {entry.label}
              </SelectItem>
            ))}
          </SelectContent>
        </Select>
      </SettingRow>

      <SettingRow title={t("subagents.settings.maxDepth")} description={t("subagents.settings.maxDepthHint")}>
        <Select
          items={depthItems}
          disabled={!connected}
          value={String(maxDepth)}
          onValueChange={(value) => {
            if (value === null) return;
            const parsed = Number.parseInt(value, 10);
            if (Number.isInteger(parsed) && parsed >= 1 && parsed <= 5) {
              save(() => onSetMaxDepth(parsed));
            }
          }}
        >
          <SelectTrigger aria-label={t("subagents.settings.maxDepth")} className="w-28">
            <SelectValue />
          </SelectTrigger>
          <SelectContent align="end" aria-label={t("subagents.settings.maxDepth")}>
            {depthItems.map((entry) => (
              <SelectItem key={entry.value} value={entry.value}>
                {entry.label}
              </SelectItem>
            ))}
          </SelectContent>
        </Select>
      </SettingRow>
    </SettingGroup>
  );
}
