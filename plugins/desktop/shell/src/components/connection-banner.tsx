// The connection banner: one row below the title bar while there is no usable connection to the Host.

import type { Translate } from "@sokami/desktop-i18n";
import { Alert, AlertDescription, AlertTitle } from "@sokami/ui-desktop/components/alert";
import { Button } from "@sokami/ui-desktop/components/button";
import { Spinner } from "@sokami/ui-desktop/components/spinner";
import { Details } from "@sokami/ui-desktop/composed/details";
import { useLasting } from "@sokami/ui-desktop/hooks/use-lasting";
import { CircleAlert } from "lucide-react";
import type { Banner } from "../banner.ts";

export interface ConnectionBannerProps {
  banner: Banner;
  t: Translate;
  onRestart(): void;
  onReload(): void;
}

/** Does not take the focus when it appears; its button is the first stop after the title bar. */
export function ConnectionBanner({ banner, t, onRestart, onReload }: ConnectionBannerProps) {
  const restarting = useLasting(banner.busy);
  const progress = banner.tone === "progress";
  const lines = [
    ...(banner.detail === null ? [] : [banner.detail]),
    ...(banner.exitCode === null ? [] : [t("shell.connection.exitCode", { code: banner.exitCode })]),
  ];
  return (
    <Alert
      role={progress ? "status" : "alert"}
      variant={progress ? "default" : "destructive"}
      className="flex min-h-10 shrink-0 items-start gap-2 rounded-none border-x-0 border-b-0 bg-sidebar px-3 py-2"
    >
      {progress ? (
        <Spinner className="mt-0.5 shrink-0" />
      ) : (
        <CircleAlert aria-hidden="true" className="mt-0.5 shrink-0" />
      )}
      <div className="min-w-0 flex-1">
        <AlertTitle className="font-normal">{t(banner.title)}</AlertTitle>
        {banner.body === null ? null : <AlertDescription>{t(banner.body)}</AlertDescription>}
        {lines.length === 0 ? null : <Details className="mt-1" text={lines.join("\n")} />}
      </div>
      {banner.action === "restart" ? (
        <Button variant="outline" size="sm" className="shrink-0" disabled={banner.busy} onClick={onRestart}>
          {restarting ? <Spinner /> : null}
          {t(restarting ? "shell.connection.restarting" : "shell.connection.restart")}
        </Button>
      ) : null}
      {banner.action === "reload" ? (
        <Button variant="outline" size="sm" className="shrink-0" onClick={onReload}>
          {t("shell.connection.reload")}
        </Button>
      ) : null}
    </Alert>
  );
}
