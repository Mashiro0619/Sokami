// Settings page for `@sokami/desktop-notifications` (`settings.page` key="notifications").

import type { Translate } from "@sokami/desktop-i18n";
import type { Source } from "@sokami/store";
import { Button } from "@sokami/ui-desktop/components/button";
import { toast } from "@sokami/ui-desktop/components/sonner";
import { Switch } from "@sokami/ui-desktop/components/switch";
import { SettingGroup, SettingRow } from "@sokami/ui-desktop/composed/setting-row";
import { Bell, Volume2 } from "lucide-react";
import { useSyncExternalStore } from "react";

export interface NotificationsSettingsState {
  readonly onApprovalNeeded: boolean;
  readonly onTurnCompleted: boolean;
  readonly onTurnFailed: boolean;
  readonly soundEnabled: boolean;
}

export interface NotificationsSettingsProps {
  readonly t: Translate;
  readonly stateSource: Source<NotificationsSettingsState>;
  onSetApproval(enabled: boolean): Promise<void>;
  onSetCompleted(enabled: boolean): Promise<void>;
  onSetFailed(enabled: boolean): Promise<void>;
  onSetSound(enabled: boolean): Promise<void>;
  onTestNotify(): Promise<boolean>;
  onTestSound(): Promise<boolean>;
}

export function NotificationsSettingsPage({
  t,
  stateSource,
  onSetApproval,
  onSetCompleted,
  onSetFailed,
  onSetSound,
  onTestNotify,
  onTestSound,
}: NotificationsSettingsProps) {
  const state = useSyncExternalStore(stateSource.subscribe, stateSource.getSnapshot);
  const runAction = (promise: Promise<unknown>): void => {
    void promise.catch((error) => {
      toast(
        t("notifications.settings.actionFailed", {
          message: error instanceof Error ? error.message : String(error),
        }),
      );
    });
  };

  return (
    <div className="flex flex-col gap-5">
      <p className="text-sm text-muted-foreground">{t("notifications.settings.subtitle")}</p>

      <SettingGroup>
        <SettingRow
          title={t("notifications.settings.approvalTitle")}
          description={t("notifications.settings.approvalDesc")}
        >
          <Switch
            aria-label={t("notifications.settings.approvalTitle")}
            checked={state.onApprovalNeeded}
            onCheckedChange={(v) => runAction(onSetApproval(v))}
          />
        </SettingRow>
        <SettingRow
          title={t("notifications.settings.completedTitle")}
          description={t("notifications.settings.completedDesc")}
        >
          <Switch
            aria-label={t("notifications.settings.completedTitle")}
            checked={state.onTurnCompleted}
            onCheckedChange={(v) => runAction(onSetCompleted(v))}
          />
        </SettingRow>
        <SettingRow
          title={t("notifications.settings.failedTitle")}
          description={t("notifications.settings.failedDesc")}
        >
          <Switch
            aria-label={t("notifications.settings.failedTitle")}
            checked={state.onTurnFailed}
            onCheckedChange={(v) => runAction(onSetFailed(v))}
          />
        </SettingRow>
        <SettingRow title={t("notifications.settings.soundTitle")} description={t("notifications.settings.soundDesc")}>
          <Switch
            aria-label={t("notifications.settings.soundTitle")}
            checked={state.soundEnabled}
            onCheckedChange={(v) => runAction(onSetSound(v))}
          />
        </SettingRow>
      </SettingGroup>

      <div className="flex flex-wrap items-center gap-2">
        <Button
          type="button"
          size="sm"
          variant="outline"
          onClick={() =>
            runAction(
              onTestNotify().then((ok) =>
                toast(ok ? t("notifications.settings.testSent") : t("notifications.settings.testUnsupported")),
              ),
            )
          }
        >
          <Bell className="size-3.5" />
          {t("notifications.settings.testNotify")}
        </Button>
        <Button
          type="button"
          size="sm"
          variant="outline"
          onClick={() =>
            runAction(
              onTestSound().then((ok) => {
                if (!ok) toast.error(t("notifications.settings.testSoundFailed"));
              }),
            )
          }
        >
          <Volume2 className="size-3.5" />
          {t("notifications.settings.testSound")}
        </Button>
      </div>
    </div>
  );
}
