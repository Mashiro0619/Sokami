// The startup view and the startup failure view: shown by the renderer entry before any plugin has a root.

import { Button } from "@sokami/ui-desktop/components/button";
import { Spinner } from "@sokami/ui-desktop/components/spinner";
import { Details } from "@sokami/ui-desktop/composed/details";
import { RowError } from "@sokami/ui-desktop/composed/row-error";
import { SokamiLogo } from "@sokami/ui-desktop/composed/sokami-logo";
import { useLasting } from "@sokami/ui-desktop/hooks/use-lasting";
import { useState } from "react";
import { STARTUP_TEXT_DELAY_MS, type StartupFailure } from "./startup.ts";
import { t } from "./strings.ts";

/** The 32 pixel strip the window can be dragged by while no plugin draws a title bar. */
function DragRegion() {
  return <div className="fixed inset-x-0 top-0 h-8 [-webkit-app-region:drag]" />;
}

/** The application name and one status line; both appear only after a short delay, so a fast start shows neither. */
export function StartupView() {
  const visible = useLasting(true, STARTUP_TEXT_DELAY_MS);

  return (
    <>
      <DragRegion />
      <main className="flex h-full flex-col items-center justify-center gap-2">
        <div role="status" className="flex flex-col items-center gap-2">
          {visible ? (
            <div className="flex animate-in flex-col items-center gap-2.5 duration-150 fade-in-0">
              <SokamiLogo className="h-6 w-auto text-foreground/95" />
              <h1 className="text-lg font-medium text-foreground">{t("boot.name")}</h1>
              <p className="flex items-center gap-2 text-sm text-muted-foreground">
                <Spinner className="size-3.5" />
                <span>{t("boot.starting")}</span>
              </p>
            </div>
          ) : null}
        </div>
      </main>
    </>
  );
}

export interface StartupFailureViewProps {
  failure: StartupFailure;
  /** Restarts the Host when it has exited, then reloads the page. */
  onRetry(): Promise<void>;
  /** Restarts the Host in one-shot safe mode (external plugins disabled), then reloads the page. */
  onRetrySafeMode?(): Promise<void>;
  onOpenLogs(): Promise<void>;
}

/** The title, one sentence of reason, the details, and action buttons. */
export function StartupFailureView({ failure, onRetry, onRetrySafeMode, onOpenLogs }: StartupFailureViewProps) {
  const [busy, setBusy] = useState<"retry" | "safeMode" | "openLogs" | undefined>(undefined);
  const [actionFailed, setActionFailed] = useState(false);
  const retryingSlowly = useLasting(busy === "retry");
  const safeModeSlowly = useLasting(busy === "safeMode");
  const openingLogsSlowly = useLasting(busy === "openLogs");

  const run = (which: "retry" | "safeMode" | "openLogs", action: () => Promise<void>): void => {
    setBusy(which);
    setActionFailed(false);
    action().then(
      () => setBusy(undefined),
      () => {
        setBusy(undefined);
        setActionFailed(true);
      },
    );
  };

  return (
    <>
      <DragRegion />
      <main className="flex h-full flex-col items-center overflow-y-auto px-6 pt-24 pb-10">
        <div className="flex w-full max-w-xl flex-col gap-4">
          <h1 className="text-xl font-bold text-foreground">{t("failure.title")}</h1>
          <p className="text-sm text-foreground select-text" role="alert">
            {t(failure.reason.key, failure.reason.params)}
          </p>
          <Details text={failure.details} onCopyFailed={() => setActionFailed(true)} />
          <div className="flex flex-wrap gap-2">
            {failure.actions.includes("retry") ? (
              <Button disabled={busy !== undefined} onClick={() => run("retry", onRetry)}>
                {retryingSlowly ? <Spinner /> : null}
                {t("failure.retry")}
              </Button>
            ) : null}
            {failure.actions.includes("retry") && onRetrySafeMode !== undefined ? (
              <Button variant="outline" disabled={busy !== undefined} onClick={() => run("safeMode", onRetrySafeMode)}>
                {safeModeSlowly ? <Spinner /> : null}
                {t("failure.retrySafeMode")}
              </Button>
            ) : null}
            {failure.actions.includes("openLogs") ? (
              <Button variant="outline" disabled={busy !== undefined} onClick={() => run("openLogs", onOpenLogs)}>
                {openingLogsSlowly ? <Spinner /> : null}
                {t("failure.openLogs")}
              </Button>
            ) : null}
          </div>
          {(busy === "retry" && failure.restartHost) || busy === "safeMode" ? (
            <p className="text-sm text-muted-foreground" role="status">
              {t("failure.restartingHost")}
            </p>
          ) : null}
          {actionFailed ? <RowError className="mt-0 text-sm">{t("failure.actionFailed")}</RowError> : null}
        </div>
      </main>
    </>
  );
}
