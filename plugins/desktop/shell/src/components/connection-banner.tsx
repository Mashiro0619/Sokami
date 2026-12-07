// The connection banner: one row below the title bar while there is no usable connection to the Host.

import type { Translate } from "@sokami/desktop-i18n";
import { Alert, AlertDescription, AlertTitle } from "@sokami/ui-desktop/components/alert";
import { Button } from "@sokami/ui-desktop/components/button";
import { Spinner } from "@sokami/ui-desktop/components/spinner";
import { Details } from "@sokami/ui-desktop/composed/details";
import { useLasting } from "@sokami/ui-desktop/hooks/use-lasting";
import { CircleAlert } from "lucide-react";
import { useCallback, useLayoutEffect, useRef } from "react";
import type { Banner } from "../banner.ts";
import { SIDEBAR_TOGGLE_ID } from "../entries.ts";

export interface ConnectionBannerProps {
  banner: Banner;
  t: Translate;
  onRestart(): void;
  onReload(): void;
}

/**
 * Does not take the focus when it appears; its button is the first stop after the title bar. A button that goes
 * while it has the focus leaves the focus on the banner, and when the banner goes with the focus in it, the focus
 * returns to where it came from.
 */
export function ConnectionBanner({ banner, t, onRestart, onReload }: ConnectionBannerProps) {
  const restarting = useLasting(banner.busy);
  const root = useRef<HTMLDivElement>(null);
  /** What had the focus before it came into the banner. */
  const cameFrom = useRef<Element | null>(null);
  // One function for the life of the banner: a new one each render would run the cleanup on every render.
  const keepFocus = useCallback(
    (node: HTMLButtonElement | null) => () => {
      // Runs before the button leaves the document: the row that replaces it has no button of its own.
      if (node !== null && document.activeElement === node) root.current?.focus();
    },
    [],
  );
  useLayoutEffect(() => {
    const element = root.current;
    // Runs while the banner is still in the document: afterwards the focus would already be on the body.
    return () => {
      if (element === null || !element.contains(document.activeElement)) return;
      const target = cameFrom.current;
      if (target instanceof HTMLElement && target.isConnected) target.focus();
      else document.getElementById(SIDEBAR_TOGGLE_ID)?.focus();
    };
  }, []);
  const progress = banner.tone === "progress";
  const lines = [
    ...(banner.detail === null ? [] : [banner.detail]),
    ...(banner.exitCode === null ? [] : [t("shell.connection.exitCode", { code: banner.exitCode })]),
  ];
  return (
    <Alert
      ref={root}
      tabIndex={-1}
      onFocus={(event) => {
        const from = event.relatedTarget;
        if (from !== null && !event.currentTarget.contains(from)) cameFrom.current = from;
      }}
      role={progress ? "status" : "alert"}
      variant={progress ? "default" : "destructive"}
      className="flex min-h-10 shrink-0 items-center justify-between gap-3 rounded-none border-x-0 border-b-0 bg-sidebar px-3.5 py-2 outline-none"
    >
      <div className="flex min-w-0 flex-1 items-start gap-2.5">
        <span className="mt-0.5 shrink-0">
          {progress ? <Spinner className="size-4" /> : <CircleAlert aria-hidden="true" className="size-4" />}
        </span>
        <div className="flex min-w-0 flex-1 flex-col gap-0.5">
          <AlertTitle className="font-normal">{t(banner.title)}</AlertTitle>
          {banner.body !== null || lines.length > 0 ? (
            <AlertDescription>
              {banner.body === null ? null : <p>{t(banner.body)}</p>}
              {lines.length === 0 ? null : <Details className="mt-1" text={lines.join("\n")} />}
            </AlertDescription>
          ) : null}
        </div>
      </div>
      {banner.action === "restart" ? (
        <Button
          ref={keepFocus}
          variant="secondary"
          size="sm"
          className="shrink-0 rounded-full"
          disabled={banner.busy}
          // It keeps the focus while the Host starts: the banner hands it back when it goes.
          focusableWhenDisabled
          onClick={onRestart}
        >
          {restarting ? <Spinner /> : null}
          {t(restarting ? "shell.connection.restarting" : "shell.connection.restart")}
        </Button>
      ) : null}
      {banner.action === "reload" ? (
        <Button variant="secondary" size="sm" className="shrink-0 rounded-full" onClick={onReload}>
          {t("shell.connection.reload")}
        </Button>
      ) : null}
    </Alert>
  );
}
