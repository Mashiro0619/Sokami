// Settings page for the built-in isolated browser: agent tool toggle, auto-reveal, quick actions & isolation summary.

import type { ConnectionState } from "@sokami/desktop-connection";
import type { SlotComponentProps } from "@sokami/desktop-slots";
import type { Source } from "@sokami/store";
import { Button } from "@sokami/ui-desktop/components/button";
import { Card, CardContent, CardDescription, CardHeader, CardTitle } from "@sokami/ui-desktop/components/card";
import { Label } from "@sokami/ui-desktop/components/label";
import { Separator } from "@sokami/ui-desktop/components/separator";
import { Switch } from "@sokami/ui-desktop/components/switch";
import { ExternalLink, ShieldCheck, Trash2 } from "lucide-react";
import { useId } from "react";

export interface BrowserSettingsInjected {
  sources: {
    connection: Source<ConnectionState>;
    toolsEnabled: Source<boolean | undefined>;
    autoReveal: Source<boolean | undefined>;
  };
  onToggleToolsEnabled(): void;
  onToggleAutoReveal(): void;
  onOpenBrowser(): void;
  onClearData(): Promise<void>;
}

export type BrowserSettingsProps = SlotComponentProps<
  "settings.page",
  // biome-ignore lint/complexity/noBannedTypes: no child slots.
  {},
  undefined,
  BrowserSettingsInjected
>;

export function BrowserSettingsPage({
  useConnection,
  useToolsEnabled,
  useAutoReveal,
  onToggleToolsEnabled,
  onToggleAutoReveal,
  onOpenBrowser,
  onClearData,
  t,
}: BrowserSettingsProps) {
  const conn = useConnection();
  const toolsEnabled = useToolsEnabled() !== false;
  const autoReveal = useAutoReveal() !== false;
  const connected = conn.state === "connected";
  const toolsId = useId();
  const revealId = useId();

  return (
    <div className="flex flex-col gap-4">
      <Card>
        <CardHeader>
          <CardTitle className="text-sm">{t("browser.settings.controlsTitle")}</CardTitle>
          <CardDescription className="text-xs">{t("browser.settings.controlsDesc")}</CardDescription>
        </CardHeader>
        <CardContent className="flex flex-col gap-4">
          <div className="flex items-start justify-between gap-4">
            <div className="space-y-0.5">
              <Label htmlFor={toolsId} className="text-sm font-medium">
                {t("browser.settings.toolsEnabledLabel")}
              </Label>
              <p className="text-xs text-muted-foreground">{t("browser.settings.toolsEnabledDesc")}</p>
            </div>
            <Switch
              id={toolsId}
              checked={toolsEnabled}
              disabled={!connected}
              onCheckedChange={() => onToggleToolsEnabled()}
            />
          </div>

          <Separator />

          <div className="flex items-start justify-between gap-4">
            <div className="space-y-0.5">
              <Label htmlFor={revealId} className="text-sm font-medium">
                {t("browser.settings.autoRevealLabel")}
              </Label>
              <p className="text-xs text-muted-foreground">{t("browser.settings.autoRevealDesc")}</p>
            </div>
            <Switch
              id={revealId}
              checked={autoReveal}
              disabled={!connected}
              onCheckedChange={() => onToggleAutoReveal()}
            />
          </div>

          <Separator />

          <div className="flex flex-wrap items-center gap-2">
            <Button type="button" variant="secondary" size="sm" onClick={onOpenBrowser}>
              <ExternalLink className="size-3.5" aria-hidden="true" />
              <span>{t("browser.settings.openPanel")}</span>
            </Button>
            <Button type="button" variant="outline" size="sm" disabled={!connected} onClick={() => void onClearData()}>
              <Trash2 className="size-3.5" aria-hidden="true" />
              <span>{t("browser.action.clearData")}</span>
            </Button>
          </div>
        </CardContent>
      </Card>

      <Card>
        <CardHeader>
          <CardTitle className="flex items-center gap-2 text-sm">
            <ShieldCheck className="size-4 text-success" aria-hidden="true" />
            <span>{t("browser.settings.securityTitle")}</span>
          </CardTitle>
        </CardHeader>
        <CardContent>
          <ul className="list-disc space-y-1.5 pl-4 text-xs text-muted-foreground">
            <li>{t("browser.settings.securityPartition")}</li>
            <li>{t("browser.settings.securitySsrf")}</li>
            <li>{t("browser.settings.securityApproval")}</li>
          </ul>
        </CardContent>
      </Card>
    </div>
  );
}
