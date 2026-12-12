// The notice above the input area while no model can be used: what is missing, and the action that leads there.

import { Info } from "lucide-react";
import type { OnboardingProps } from "../entries.ts";
import { onboarding } from "../picker.ts";
import { NoticeAlert } from "./notice.tsx";
import { RequestButton } from "./request-button.tsx";

/** New chats put setup in the main welcome area. Load failures always stay by the composer. */
export function OnboardingNotice({
  target,
  focusInput,
  t,
  useModel,
  useProviders,
  useConnection,
  onAddProvider,
  onAddModel,
  onRetryLoad,
}: OnboardingProps) {
  const state = useModel();
  const providers = useProviders();
  const connected = useConnection((connection) => connection.state === "connected");
  const shown = onboarding(state, providers);
  if (shown === null || (target.kind === "new" && shown.kind !== "loadFailed")) return null;
  // Not connected, the buttons keep their words and say why they cannot be used.
  const reason = connected ? null : t("models.picker.disconnected");
  // The notice is gone once a model is there: on the way back the focus belongs in the text area.
  const leaving = (run: () => void) => (): void => {
    focusInput();
    run();
  };

  if (shown.kind === "loadFailed") {
    return (
      <NoticeAlert
        variant="destructive"
        title={t("models.onboarding.loadFailed")}
        details={shown.details}
        actions={
          <RequestButton variant="outline" size="xs" reason={reason} onClick={onRetryLoad}>
            {t("models.common.retry")}
          </RequestButton>
        }
      />
    );
  }
  return (
    <div
      role="status"
      className="flex items-center justify-between gap-3 rounded-2xl bg-secondary/70 px-3.5 py-2 text-xs text-foreground ring-1 ring-foreground/6 dark:bg-card/90 dark:ring-foreground/8"
    >
      <div className="flex min-w-0 flex-1 items-center gap-2">
        <Info aria-hidden="true" className="size-3.5 shrink-0 text-muted-foreground" />
        <span className="min-w-0 leading-snug text-foreground/90">
          {t(shown.kind === "noProvider" ? "models.onboarding.noProvider" : "models.onboarding.noModel")}
        </span>
      </div>
      {shown.kind === "noProvider" ? (
        <RequestButton
          variant="secondary"
          size="xs"
          className="shrink-0 rounded-full bg-background/90 px-3 font-normal shadow-xs hover:bg-background dark:bg-secondary dark:hover:bg-secondary/80"
          reason={reason}
          onClick={leaving(onAddProvider)}
        >
          {t("models.onboarding.addProvider")}
        </RequestButton>
      ) : (
        <RequestButton
          variant="secondary"
          size="xs"
          className="shrink-0 rounded-full bg-background/90 px-3 font-normal shadow-xs hover:bg-background dark:bg-secondary dark:hover:bg-secondary/80"
          reason={reason}
          onClick={leaving(() => onAddModel(shown.providerId))}
        >
          {t("models.onboarding.addModel")}
        </RequestButton>
      )}
    </div>
  );
}
