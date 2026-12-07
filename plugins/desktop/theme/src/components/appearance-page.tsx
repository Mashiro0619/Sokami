// The appearance page of the settings view: theme mode and custom Chinese / other-language / monospace fonts.

import type { SystemFont } from "@sokami/desktop-native";
import { Button } from "@sokami/ui-desktop/components/button";
import {
  Combobox,
  ComboboxCollection,
  ComboboxContent,
  ComboboxEmpty,
  ComboboxGroup,
  ComboboxInput,
  ComboboxItem,
  ComboboxLabel,
  ComboboxList,
  ComboboxTrigger,
} from "@sokami/ui-desktop/components/combobox";
import { Spinner } from "@sokami/ui-desktop/components/spinner";
import { ToggleGroup, ToggleGroupItem } from "@sokami/ui-desktop/components/toggle-group";
import { Details } from "@sokami/ui-desktop/composed/details";
import { RowError } from "@sokami/ui-desktop/composed/row-error";
import { SettingGroup, SettingRow } from "@sokami/ui-desktop/composed/setting-row";
import { useLasting } from "@sokami/ui-desktop/hooks/use-lasting";
import { useEffect, useMemo, useState } from "react";
import type { AppearancePageProps } from "../entries.ts";
import { type FontSlotKind, groupFontsForSlot } from "../fonts.ts";
import { BASE_COLORS, type BaseColor, type ThemeMode } from "../types.ts";

const PALETTES = BASE_COLORS.map((color) => ({
  color,
  label: `theme.appearance.palette.${color}` as const,
}));

const MODES = [
  { mode: "system", label: "theme.appearance.modeSystem" },
  { mode: "light", label: "theme.appearance.modeLight" },
  { mode: "dark", label: "theme.appearance.modeDark" },
] as const satisfies readonly { mode: ThemeMode; label: string }[];

/** Non-empty sentinel inside Combobox for the built-in default font (`""` in settings). */
const DEFAULT_OPTION = "__sokami_default__";

interface PickerGroup {
  readonly value: string;
  readonly label: string;
  readonly items: readonly string[];
}

interface FontPickerProps {
  readonly kind: FontSlotKind;
  readonly value: string;
  readonly defaultLabel: string;
  readonly recommendedGroupLabel: string;
  readonly ariaLabel: string;
  readonly fonts: readonly SystemFont[];
  readonly loading: boolean;
  readonly disabled: boolean;
  readonly onSelect: (family: string) => void;
  readonly t: AppearancePageProps["t"];
}

function FontPicker({
  kind,
  value,
  defaultLabel,
  recommendedGroupLabel,
  ariaLabel,
  fonts,
  loading,
  disabled,
  onSelect,
  t,
}: FontPickerProps) {
  const [open, setOpen] = useState(false);
  const [query, setQuery] = useState("");

  const groups = useMemo<readonly PickerGroup[]>(() => {
    const out: PickerGroup[] = [];
    const needle = query.trim().toLowerCase();
    const showDefault = needle === "" || defaultLabel.toLowerCase().includes(needle) || "default".includes(needle);
    if (showDefault) {
      out.push({ value: "default", label: t("theme.appearance.fontGroupDefault"), items: [DEFAULT_OPTION] });
    }

    const installed = new Set(fonts.map((font) => font.name));
    if (value !== "" && !installed.has(value) && (needle === "" || value.toLowerCase().includes(needle))) {
      out.push({ value: "current", label: t("theme.appearance.fontGroupCurrent"), items: [value] });
    }

    const partitioned = groupFontsForSlot(fonts, kind, query);
    if (partitioned.recommended.length > 0) {
      out.push({
        value: "recommended",
        label: recommendedGroupLabel,
        items: partitioned.recommended.map((font) => font.name),
      });
    }
    if (partitioned.others.length > 0) {
      out.push({
        value: "others",
        label: t("theme.appearance.fontGroupOther"),
        items: partitioned.others.map((font) => font.name),
      });
    }
    return out;
  }, [defaultLabel, fonts, kind, query, recommendedGroupLabel, t, value]);

  const selectedValue = value === "" ? DEFAULT_OPTION : value;
  const displayLabel = value === "" ? defaultLabel : value;

  return (
    <Combobox
      items={groups}
      filter={null}
      value={selectedValue}
      onValueChange={(next: string | null) => {
        if (next === null) return;
        const resolved = next === DEFAULT_OPTION ? "" : next;
        setOpen(false);
        if (resolved !== value) onSelect(resolved);
      }}
      itemToStringLabel={(item: string) => (item === DEFAULT_OPTION ? defaultLabel : item)}
      inputValue={query}
      onInputValueChange={(next, details) => {
        if (details.reason === "input-change" || details.reason === "input-clear") setQuery(next);
      }}
      open={open}
      onOpenChange={(next) => {
        if (next) setQuery("");
        setOpen(next);
      }}
      autoHighlight
    >
      <ComboboxTrigger
        render={
          <Button
            variant="outline"
            size="default"
            className="w-full max-w-full justify-between font-normal sm:w-56"
            aria-label={ariaLabel}
            disabled={disabled}
          />
        }
      >
        <span className={value === "" ? "min-w-0 truncate text-muted-foreground" : "min-w-0 truncate"}>
          {displayLabel}
        </span>
      </ComboboxTrigger>
      <ComboboxContent side="bottom" align="end" className="flex w-72 min-w-0 flex-col">
        <ComboboxInput showSearch showClear showTrigger={false} placeholder={t("theme.appearance.fontSearch")} />
        {loading ? (
          <div className="flex items-center justify-center gap-2 py-4 text-xs text-muted-foreground">
            <Spinner />
            <span>{t("theme.appearance.fontLoading")}</span>
          </div>
        ) : (
          <>
            <ComboboxEmpty>{t("theme.appearance.fontEmpty")}</ComboboxEmpty>
            <ComboboxList>
              {(group: PickerGroup) => (
                <ComboboxGroup key={group.value} items={group.items}>
                  <ComboboxLabel>{group.label}</ComboboxLabel>
                  <ComboboxCollection>
                    {(item: string) => (
                      <ComboboxItem key={item} value={item}>
                        <span
                          className="min-w-0 flex-1 truncate"
                          style={item === DEFAULT_OPTION ? undefined : { fontFamily: JSON.stringify(item) }}
                        >
                          {item === DEFAULT_OPTION ? defaultLabel : item}
                        </span>
                      </ComboboxItem>
                    )}
                  </ComboboxCollection>
                </ComboboxGroup>
              )}
            </ComboboxList>
          </>
        )}
      </ComboboxContent>
    </Combobox>
  );
}

/** The controls show mirrored values: they move when the Host's notification arrives, not on click. */
export function AppearancePage({
  t,
  useMode,
  useBaseColor,
  useFontCjk,
  useFontLatin,
  useFontMono,
  useSystemTheme,
  useConnection,
  onSelectMode,
  onSelectBaseColor,
  onSelectFont,
  onResetFonts,
  listFonts,
}: AppearancePageProps) {
  const mode = useMode();
  const baseColor = useBaseColor();
  const fontCjk = useFontCjk();
  const fontLatin = useFontLatin();
  const fontMono = useFontMono();
  const systemTheme = useSystemTheme();
  const connected = useConnection((connection) => connection.state === "connected");

  const [savingMode, setSavingMode] = useState(false);
  const [modeFailure, setModeFailure] = useState<string | null>(null);
  const slowMode = useLasting(savingMode);

  const [savingBaseColor, setSavingBaseColor] = useState(false);
  const [baseColorFailure, setBaseColorFailure] = useState<string | null>(null);
  const slowBaseColor = useLasting(savingBaseColor);

  const [savingFont, setSavingFont] = useState<FontSlotKind | "reset" | null>(null);
  const [fontFailure, setFontFailure] = useState<{ slot: FontSlotKind | "reset"; text: string } | null>(null);
  const slowFont = useLasting(savingFont !== null);

  const [fonts, setFonts] = useState<readonly SystemFont[]>([]);
  const [loadingFonts, setLoadingFonts] = useState(true);
  const [fontsFailed, setFontsFailed] = useState(false);
  const [fontLoadSeq, setFontLoadSeq] = useState(0);

  useEffect(() => {
    void fontLoadSeq;
    let active = true;
    setLoadingFonts(true);
    setFontsFailed(false);
    listFonts()
      .then((list) => {
        if (!active) return;
        setFonts(list);
      })
      .catch(() => {
        if (!active) return;
        setFontsFailed(true);
      })
      .finally(() => {
        if (active) setLoadingFonts(false);
      });
    return () => {
      active = false;
    };
  }, [listFonts, fontLoadSeq]);

  if (
    mode === undefined ||
    baseColor === undefined ||
    fontCjk === undefined ||
    fontLatin === undefined ||
    fontMono === undefined
  ) {
    return null;
  }

  const selectMode = (next: ThemeMode): void => {
    if (savingMode || next === mode) return;
    setSavingMode(true);
    onSelectMode(next)
      .then(
        () => setModeFailure(null),
        (error: unknown) => setModeFailure(error instanceof Error ? error.message : String(error)),
      )
      .finally(() => setSavingMode(false));
  };

  const selectBaseColor = (next: BaseColor): void => {
    if (savingBaseColor || next === baseColor) return;
    setSavingBaseColor(true);
    onSelectBaseColor(next)
      .then(
        () => setBaseColorFailure(null),
        (error: unknown) => setBaseColorFailure(error instanceof Error ? error.message : String(error)),
      )
      .finally(() => setSavingBaseColor(false));
  };

  const selectFont = (slot: FontSlotKind, family: string): void => {
    if (savingFont !== null) return;
    setSavingFont(slot);
    onSelectFont(slot, family)
      .then(
        () => setFontFailure((current) => (current?.slot === slot || current?.slot === "reset" ? null : current)),
        (error: unknown) => setFontFailure({ slot, text: error instanceof Error ? error.message : String(error) }),
      )
      .finally(() => setSavingFont(null));
  };

  const resetAllFonts = (): void => {
    if (savingFont !== null) return;
    setSavingFont("reset");
    onResetFonts()
      .then(
        () => setFontFailure(null),
        (error: unknown) =>
          setFontFailure({ slot: "reset", text: error instanceof Error ? error.message : String(error) }),
      )
      .finally(() => setSavingFont(null));
  };

  const modeDescription = !connected
    ? t("theme.appearance.disconnected")
    : mode === "system"
      ? t(systemTheme === "dark" ? "theme.appearance.systemDark" : "theme.appearance.systemLight")
      : undefined;

  const hasCustomFont = fontCjk !== "" || fontLatin !== "" || fontMono !== "";

  const fontRows: readonly {
    kind: FontSlotKind;
    value: string;
    title: string;
    description: string;
    defaultLabel: string;
    recommendedGroupLabel: string;
  }[] = [
    {
      kind: "cjk",
      value: fontCjk,
      title: t("theme.appearance.fontCjk"),
      description: t("theme.appearance.fontCjkDesc"),
      defaultLabel: t("theme.appearance.fontCjkDefault"),
      recommendedGroupLabel: t("theme.appearance.fontGroupCjk"),
    },
    {
      kind: "latin",
      value: fontLatin,
      title: t("theme.appearance.fontLatin"),
      description: t("theme.appearance.fontLatinDesc"),
      defaultLabel: t("theme.appearance.fontLatinDefault"),
      recommendedGroupLabel: t("theme.appearance.fontGroupLatin"),
    },
    {
      kind: "mono",
      value: fontMono,
      title: t("theme.appearance.fontMono"),
      description: t("theme.appearance.fontMonoDesc"),
      defaultLabel: t("theme.appearance.fontMonoDefault"),
      recommendedGroupLabel: t("theme.appearance.fontGroupMono"),
    },
  ];

  return (
    <section aria-label={t("theme.appearance.title")} className="flex flex-col gap-6">
      <SettingGroup title={t("theme.appearance.themeGroup")}>
        <SettingRow
          title={t("theme.appearance.mode")}
          description={modeDescription}
          below={
            modeFailure === null ? undefined : (
              <>
                <RowError>{t("theme.appearance.saveFailed")}</RowError>
                {modeFailure === "" ? null : <Details className="mt-1 ml-4.5" text={modeFailure} />}
              </>
            )
          }
        >
          {/* Always there, so that the control does not move when the spinner appears. */}
          <span className="flex size-4 items-center justify-center text-muted-foreground">
            {slowMode ? <Spinner /> : null}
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
              if (next !== undefined) selectMode(next.mode);
            }}
          >
            {MODES.map((item) => (
              <ToggleGroupItem key={item.mode} value={item.mode}>
                {t(item.label)}
              </ToggleGroupItem>
            ))}
          </ToggleGroup>
        </SettingRow>

        <SettingRow
          title={t("theme.appearance.baseColor")}
          description={connected ? t("theme.appearance.baseColorDesc") : t("theme.appearance.disconnected")}
          below={
            <>
              <ToggleGroup
                variant="default"
                size="sm"
                spacing={2}
                aria-label={t("theme.appearance.baseColor")}
                value={[baseColor]}
                disabled={!connected}
                className="mt-2.5 flex-wrap"
                onValueChange={(value) => {
                  const next = PALETTES.find((item) => item.color === value[0]);
                  if (next !== undefined) selectBaseColor(next.color);
                }}
              >
                {PALETTES.map((item) => (
                  <ToggleGroupItem
                    key={item.color}
                    value={item.color}
                    aria-busy={savingBaseColor || undefined}
                    className="h-8 gap-2 rounded-full border-0 bg-secondary/80 px-3 text-xs font-normal text-muted-foreground transition-[background-color,color,box-shadow] hover:bg-secondary hover:text-foreground aria-pressed:bg-background aria-pressed:text-foreground aria-pressed:shadow-xs aria-pressed:ring-1 aria-pressed:ring-foreground/25 dark:bg-secondary/50 dark:hover:bg-secondary/80 dark:aria-pressed:bg-popover dark:aria-pressed:ring-foreground/30"
                  >
                    <span
                      aria-hidden="true"
                      data-palette-swatch={item.color}
                      className="size-3 shrink-0 rounded-full ring-1 ring-foreground/15"
                    />
                    <span>{t(item.label)}</span>
                  </ToggleGroupItem>
                ))}
              </ToggleGroup>
              {baseColorFailure === null ? null : (
                <div className="mt-2">
                  <RowError>{t("theme.appearance.baseColorSaveFailed")}</RowError>
                  {baseColorFailure === "" ? null : <Details className="mt-1 ml-4.5" text={baseColorFailure} />}
                </div>
              )}
            </>
          }
        >
          <span className="flex size-4 items-center justify-center text-muted-foreground">
            {slowBaseColor ? <Spinner /> : null}
          </span>
        </SettingRow>
      </SettingGroup>

      <SettingGroup title={t("theme.appearance.fontsGroup")}>
        {fontRows.map((row) => {
          const rowFailure = fontFailure?.slot === row.kind ? fontFailure.text : null;
          return (
            <SettingRow
              key={row.kind}
              title={row.title}
              description={connected ? row.description : t("theme.appearance.disconnected")}
              below={
                rowFailure === null ? undefined : (
                  <>
                    <RowError>{t("theme.appearance.fontSaveFailed")}</RowError>
                    {rowFailure === "" ? null : <Details className="mt-1 ml-4.5" text={rowFailure} />}
                  </>
                )
              }
            >
              <span className="flex size-4 items-center justify-center text-muted-foreground">
                {slowFont && savingFont === row.kind ? <Spinner /> : null}
              </span>
              <FontPicker
                kind={row.kind}
                value={row.value}
                defaultLabel={row.defaultLabel}
                recommendedGroupLabel={row.recommendedGroupLabel}
                ariaLabel={row.title}
                fonts={fonts}
                loading={loadingFonts}
                disabled={!connected || savingFont !== null}
                onSelect={(family) => selectFont(row.kind, family)}
                t={t}
              />
            </SettingRow>
          );
        })}

        <div className="relative px-4 py-3.5 before:absolute before:inset-x-4 before:top-0 before:h-px before:bg-border/60">
          <div className="flex items-center justify-between gap-2">
            <span className="text-xs font-normal text-muted-foreground">{t("theme.appearance.fontPreviewLabel")}</span>
            {hasCustomFont ? (
              <Button variant="ghost" size="xs" disabled={!connected || savingFont !== null} onClick={resetAllFonts}>
                {slowFont && savingFont === "reset" ? <Spinner /> : null}
                {t("theme.appearance.fontResetAll")}
              </Button>
            ) : null}
          </div>
          <div
            data-slot="font-preview"
            className="mt-2 flex flex-col gap-1.5 rounded-xl bg-background/75 px-4 py-3 ring-1 ring-foreground/6 dark:bg-background/40 dark:ring-foreground/8"
          >
            <p className="text-sm font-normal text-foreground">{t("theme.appearance.fontPreviewHeading")}</p>
            <p className="text-prose text-foreground">{t("theme.appearance.fontPreviewBody")}</p>
            <p className="font-mono text-code text-muted-foreground">{t("theme.appearance.fontPreviewCode")}</p>
          </div>
          {fontsFailed ? (
            <div role="alert" className="mt-2 flex flex-wrap items-center gap-2 text-xs text-destructive">
              <span>{t("theme.appearance.fontLoadFailed")}</span>
              <Button type="button" variant="outline" size="xs" onClick={() => setFontLoadSeq((n) => n + 1)}>
                {t("theme.appearance.fontLoadRetry")}
              </Button>
            </div>
          ) : null}
          {fontFailure?.slot === "reset" ? (
            <>
              <RowError className="mt-2">{t("theme.appearance.fontSaveFailed")}</RowError>
              {fontFailure.text === "" ? null : <Details className="mt-1 ml-4.5" text={fontFailure.text} />}
            </>
          ) : null}
        </div>
      </SettingGroup>
    </section>
  );
}
