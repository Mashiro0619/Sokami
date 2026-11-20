// The startup view and the startup failure view: shown by the renderer entry before any plugin has a root.

import { Button } from "@sokami/ui-desktop/components/button";
import { Details } from "@sokami/ui-desktop/composed/details";
import { useEffect, useState } from "react";
import { STARTUP_TEXT_DELAY_MS, type StartupFailure } from "./startup.ts";
import { t } from "./strings.ts";

/** The 40 pixel strip the window can be dragged by while no plugin draws a title bar. */
function DragRegion() {
  return <div className="fixed inset-x-0 top-0 h-10 [-webkit-app-region:drag]" />;
}

/** The application name and one status line; both appear only after a short delay, so a fast start shows neither. */
export function StartupView() {
  const [visible, setVisible] = useState(false);

  // The delay is the browser's timer, not React state.
  useEffect(() => {
    const timer = setTimeout(() => setVisible(true), STARTUP_TEXT_DELAY_MS);
    return () => clearTimeout(timer);
  }, []);

  return (
    <>
      <DragRegion />
      <div className="flex h-full flex-col items-center justify-center gap-2">
        {visible ? (
          <>
            <p className="text-xl font-bold text-foreground">{t("boot.name")}</p>
            <p className="text-sm text-muted-foreground" role="status">
              {t("boot.starting")}
            </p>
          </>
        ) : null}
      </div>
    </>
  );
}

export interface StartupFailureViewProps {
  failure: StartupFailure;
  /** Restarts the Host when it has exited, then reloads the page. */
  onRetry(): Promise<void>;
  onOpenLogs(): Promise<void>;
}

/** The title, one sentence of reason, the details, and one or two buttons. */
export function StartupFailureView({ failure, onRetry, onOpenLogs }: StartupFailureViewProps) {
  const [busy, setBusy] = useState<"retry" | "openLogs" | undefined>(undefined);
  const [actionFailed, setActionFailed] = useState(false);

  const run = (which: "retry" | "openLogs", action: () => Promise<void>): void => {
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
                {t("failure.retry")}
              </Button>
            ) : null}
            {failure.actions.includes("openLogs") ? (
              <Button variant="outline" disabled={busy !== undefined} onClick={() => run("openLogs", onOpenLogs)}>
                {t("failure.openLogs")}
              </Button>
            ) : null}
          </div>
          {busy === "retry" && failure.restartHost ? (
            <p className="text-sm text-muted-foreground" role="status">
              {t("failure.restartingHost")}
            </p>
          ) : null}
          {actionFailed ? (
            <p className="text-sm text-destructive" role="status">
              {t("failure.actionFailed")}
            </p>
          ) : null}
        </div>
      </main>
    </>
  );
}
