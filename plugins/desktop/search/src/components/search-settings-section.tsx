// Settings section mounted in `settings.chat.section`: Agent history search toggles and local FTS5 index maintenance.

import type { Translate } from "@sokami/desktop-i18n";
import type { SearchModelToolScope, SearchStatus } from "@sokami/host-search/protocol";
import type { Source } from "@sokami/store";
import { Button } from "@sokami/ui-desktop/components/button";
import { toast } from "@sokami/ui-desktop/components/sonner";
import { Spinner } from "@sokami/ui-desktop/components/spinner";
import { Switch } from "@sokami/ui-desktop/components/switch";
import { ToggleGroup, ToggleGroupItem } from "@sokami/ui-desktop/components/toggle-group";
import { RowError } from "@sokami/ui-desktop/composed/row-error";
import { SettingGroup, SettingRow } from "@sokami/ui-desktop/composed/setting-row";
import { useLasting } from "@sokami/ui-desktop/hooks/use-lasting";
import { RefreshCw } from "lucide-react";
import { useEffect, useState, useSyncExternalStore } from "react";

export interface SearchSettingsSectionProps {
  readonly t: Translate;
  readonly connectedSource: Source<boolean>;
  readonly modelToolEnabledSource: Source<boolean | undefined>;
  readonly modelToolDefaultScopeSource: Source<SearchModelToolScope | undefined>;
  onSetModelToolEnabled(enabled: boolean): Promise<void>;
  onSetModelToolDefaultScope(scope: SearchModelToolScope): Promise<void>;
  onStatus(): Promise<SearchStatus>;
  onRebuild(): Promise<SearchStatus>;
}

/** Exposes Agent session-search preferences and FTS5 rebuild inside Settings -> Chat. */
export function SearchSettingsSection({
  t,
  connectedSource,
  modelToolEnabledSource,
  modelToolDefaultScopeSource,
  onSetModelToolEnabled,
  onSetModelToolDefaultScope,
  onStatus,
  onRebuild,
}: SearchSettingsSectionProps) {
  const connected = useSyncExternalStore(connectedSource.subscribe, connectedSource.getSnapshot);
  const modelToolEnabled =
    useSyncExternalStore(modelToolEnabledSource.subscribe, modelToolEnabledSource.getSnapshot) ?? true;
  const defaultScope =
    useSyncExternalStore(modelToolDefaultScopeSource.subscribe, modelToolDefaultScopeSource.getSnapshot) ?? "project";

  const [status, setStatus] = useState<SearchStatus | null>(null);
  const [rebuilding, setRebuilding] = useState(false);
  const [saveError, setSaveError] = useState<string | null>(null);
  const rebuildingSlow = useLasting(rebuilding);

  useEffect(() => {
    if (!connected) return;
    let alive = true;
    void onStatus()
      .then((next) => {
        if (alive) setStatus(next);
      })
      .catch(() => {});
    return () => {
      alive = false;
    };
  }, [connected, onStatus]);

  const handleToggleEnabled = (checked: boolean): void => {
    setSaveError(null);
    void onSetModelToolEnabled(checked).catch((error) => {
      setSaveError(error instanceof Error ? error.message : String(error));
    });
  };

  const handleSelectScope = (next: SearchModelToolScope): void => {
    if (next === defaultScope) return;
    setSaveError(null);
    void onSetModelToolDefaultScope(next).catch((error) => {
      setSaveError(error instanceof Error ? error.message : String(error));
    });
  };

  const handleRebuild = async (): Promise<void> => {
    if (!connected || rebuilding) return;
    setRebuilding(true);
    setSaveError(null);
    try {
      const next = await onRebuild();
      setStatus(next);
      toast(t("search.dialog.rebuildDone", { sessions: next.indexedSessions, docs: next.documentCount }));
    } catch (error) {
      setSaveError(error instanceof Error ? error.message : String(error));
    } finally {
      setRebuilding(false);
    }
  };

  const indexDescription =
    status === null
      ? t("search.settings.indexHint")
      : status.indexing
        ? t("search.dialog.indexing")
        : t("search.dialog.statusSummary", {
            sessions: status.indexedSessions,
            docs: status.documentCount,
          });

  return (
    <SettingGroup title={t("search.settings.groupTitle")}>
      <SettingRow
        title={t("search.dialog.modelTool")}
        description={t("search.settings.modelToolHint")}
        below={
          saveError !== null ? <RowError>{t("search.dialog.failed", { message: saveError })}</RowError> : undefined
        }
      >
        <Switch
          aria-label={t("search.dialog.modelTool")}
          disabled={!connected}
          checked={modelToolEnabled}
          onCheckedChange={handleToggleEnabled}
        />
      </SettingRow>

      {modelToolEnabled ? (
        <SettingRow title={t("search.settings.defaultScope")} description={t("search.settings.defaultScopeHint")}>
          <ToggleGroup
            variant="outline"
            spacing={0}
            aria-label={t("search.settings.defaultScope")}
            disabled={!connected}
            value={[defaultScope]}
            onValueChange={(value) => {
              const next = value[0];
              if (next === "project" || next === "all") handleSelectScope(next);
            }}
          >
            <ToggleGroupItem value="project">{t("search.dialog.scopeProject")}</ToggleGroupItem>
            <ToggleGroupItem value="all">{t("search.dialog.scopeAll")}</ToggleGroupItem>
          </ToggleGroup>
        </SettingRow>
      ) : null}

      <SettingRow title={t("search.settings.indexTitle")} description={indexDescription}>
        <Button
          type="button"
          variant="outline"
          size="sm"
          disabled={!connected || rebuilding}
          onClick={() => void handleRebuild()}
        >
          {rebuildingSlow ? <Spinner className="size-3.5" /> : <RefreshCw className="size-3.5" />}
          <span>{rebuilding ? t("search.dialog.rebuilding") : t("search.dialog.rebuild")}</span>
        </Button>
      </SettingRow>
    </SettingGroup>
  );
}
