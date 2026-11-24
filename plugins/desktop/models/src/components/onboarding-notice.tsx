// The notice above the input area while no model can be used: what is missing, and the button that leads there.

import { Alert, AlertDescription, AlertTitle } from "@sokami/ui-desktop/components/alert";
import { Info } from "lucide-react";
import type { OnboardingProps } from "../entries.ts";
import { onboarding } from "../picker.ts";
import { NoticeAlert } from "./notice.tsx";
import { RequestButton } from "./request-button.tsx";

/** Shown at every place. It never covers the text area and never stops typing. */
export function OnboardingNotice({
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
  if (shown === null) return null;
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
          <RequestButton variant="outline" size="sm" reason={reason} onClick={onRetryLoad}>
            {t("models.common.retry")}
          </RequestButton>
        }
      />
    );
  }
  return (
    <Alert role="status">
      <Info aria-hidden="true" />
      <AlertTitle className="font-normal text-pretty">
        {t(shown.kind === "noProvider" ? "models.onboarding.noProvider" : "models.onboarding.noModel")}
      </AlertTitle>
      <AlertDescription className="pt-1">
        {shown.kind === "noProvider" ? (
          <RequestButton variant="outline" size="sm" reason={reason} onClick={leaving(onAddProvider)}>
            {t("models.onboarding.addProvider")}
          </RequestButton>
        ) : (
          <RequestButton
            variant="outline"
            size="sm"
            reason={reason}
            onClick={leaving(() => onAddModel(shown.providerId))}
          >
            {t("models.onboarding.addModel")}
          </RequestButton>
        )}
      </AlertDescription>
    </Alert>
  );
}
