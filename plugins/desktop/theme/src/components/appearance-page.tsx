// The appearance page of the settings view: one row, the theme mode.

import { Spinner } from "@sokami/ui-desktop/components/spinner";
import { ToggleGroup, ToggleGroupItem } from "@sokami/ui-desktop/components/toggle-group";
import { Details } from "@sokami/ui-desktop/composed/details";
import { RowError } from "@sokami/ui-desktop/composed/row-error";
import { SettingGroup, SettingRow } from "@sokami/ui-desktop/composed/setting-row";
import { useLasting } from "@sokami/ui-desktop/hooks/use-lasting";
import { useState } from "react";
import type { AppearancePageProps } from "../entries.ts";
import type { ThemeMode } from "../types.ts";

const MODES = [
  { mode: "system", label: "theme.appearance.modeSystem" },
  { mode: "light", label: "theme.appearance.modeLight" },
  { mode: "dark", label: "theme.appearance.modeDark" },
] as const satisfies readonly { mode: ThemeMode; label: string }[];

/** The control shows the mirrored value: it moves when the Host's notification arrives, not on the click. */
export function AppearancePage({ t, useMode, useSystemTheme, useConnection, onSelectMode }: AppearancePageProps) {
  const mode = useMode();
  const systemTheme = useSystemTheme();
  const connected = useConnection((connection) => connection.state === "connected");
  // The write in progress and its failure are this page's own: gone with the page.
  const [saving, setSaving] = useState(false);
  const [failure, setFailure] = useState<string | null>(null);
  const slow = useLasting(saving);
  if (mode === undefined) return null;

  const select = (next: ThemeMode): void => {
    if (saving || next === mode) return;
    setSaving(true);
    onSelectMode(next)
      .then(
        () => setFailure(null),
        (error: unknown) => setFailure(error instanceof Error ? error.message : String(error)),
      )
      .finally(() => setSaving(false));
  };
  const description = !connected
    ? t("theme.appearance.disconnected")
    : mode === "system"
      ? t(systemTheme === "dark" ? "theme.appearance.systemDark" : "theme.appearance.systemLight")
      : undefined;
  return (
    <SettingGroup>
      <SettingRow
        title={t("theme.appearance.mode")}
        description={description}
        below={
          failure === null ? undefined : (
            <>
              <RowError>{t("theme.appearance.saveFailed")}</RowError>
              {failure === "" ? null : <Details className="mt-1 ml-4.5" text={failure} />}
            </>
          )
        }
      >
        {/* Always there, so that the control does not move when the spinner appears. */}
        <span className="flex size-4 items-center justify-center text-muted-foreground">
          {slow ? <Spinner /> : null}
        </span>
        <ToggleGroup
          variant="outline"
          spacing={0}
          aria-label={t("theme.appearance.mode")}
          disabled={!connected}
          value={[mode]}
          onValueChange={(value) => {
            // Pressing the selected segment again gives an empty value: one segment always stays selected.
            const next = MODES.find((item) => item.mode === value[0]);
            if (next !== undefined) select(next.mode);
          }}
        >
          {MODES.map((item) => (
            <ToggleGroupItem key={item.mode} value={item.mode}>
              {t(item.label)}
            </ToggleGroupItem>
          ))}
        </ToggleGroup>
      </SettingRow>
    </SettingGroup>
  );
}
