// The model picker of the input area: a button that names the model of the place, and a list with search above it.

import type { ModelId } from "@sokami/contracts";
import type { Target } from "@sokami/desktop-sessions";
import type { Model } from "@sokami/host-models/protocol";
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
import { Separator } from "@sokami/ui-desktop/components/separator";
import { Spinner } from "@sokami/ui-desktop/components/spinner";
import { Tooltip, TooltipContent, TooltipTrigger } from "@sokami/ui-desktop/components/tooltip";
import { useLasting } from "@sokami/ui-desktop/hooks/use-lasting";
import { Settings2, TriangleAlert } from "lucide-react";
import { useRef, useState } from "react";
import type { ControlProps } from "../entries.ts";
import type { Notice } from "../errors.ts";
import { levelFor, pickerGroups, protocolFor, triggerNames } from "../picker.ts";
import { NoticeText } from "./notice.tsx";

/** Sessions compare by id, "new session" places by project: what the picker shows belongs to one place. */
export function placeKey(target: Target): string {
  return target.kind === "session" ? target.sessionId : `new:${target.projectId ?? ""}`;
}

/** One group of the list, as the combobox takes it: the provider and the ids of its models. */
interface ListGroup {
  value: string;
  label: string;
  items: ModelId[];
}

/**
 * The popup stays open while a choice is with the Host: the row shows progress, the others cannot be picked,
 * and a failure is said right there. It closes when the choice took effect.
 */
export function ModelPicker({
  target,
  t,
  useProviders,
  useConnection,
  useSelection,
  onSelect,
  onManage,
  onFocusInput,
}: ControlProps) {
  const providers = useProviders();
  const connected = useConnection((connection) => connection.state === "connected");
  const selection = useSelection(target);
  const place = placeKey(target);
  // Each is kept with the place it is about: after a move to another place it no longer shows.
  const [openFor, setOpenFor] = useState<string | null>(null);
  const [query, setQuery] = useState("");
  const [pending, setPending] = useState<{ place: string; modelId: ModelId } | null>(null);
  const [failure, setFailure] = useState<{ place: string; notice: Notice } | null>(null);
  /** Counts choices: only the answer to the latest one is shown. */
  const request = useRef(0);
  /** The place whose choice is with the Host: its popup does not close meanwhile. */
  const busy = useRef<string | null>(null);
  /**
   * The choice took effect: the popup closes without giving the focus back to the trigger, and the text area
   * takes it once the popup is gone. Keyed by place so switching sessions never leaks focus handoff.
   */
  const handOverFor = useRef<string | null>(null);
  /** "Manage models" was pressed: the settings open once the popup has closed. */
  const leaving = useRef(false);
  const trigger = useRef<HTMLButtonElement>(null);
  const pendingId = pending?.place === place ? pending.modelId : null;
  const slow = useLasting(pendingId !== null);

  if (selection.state === "none") return null;

  const open = openFor === place;
  const current = selection.state === "model_missing" ? null : selection.model;
  const names = current === null ? null : triggerNames(current, providers);
  const byId = new Map<ModelId, Model>();
  for (const provider of providers) for (const model of provider.models) byId.set(model.id, model);
  const groups: ListGroup[] = pickerGroups(providers, query).map((group) => ({
    value: group.provider.id,
    label: group.provider.name,
    items: group.models.map((model) => model.id),
  }));
  // One provider with models: its name would only repeat itself above the list.
  const labelled = providers.filter((provider) => provider.models.length > 0).length > 1;
  const shownFailure = failure?.place === place ? failure.notice : null;

  const choose = async (model: Model): Promise<void> => {
    if (busy.current === place) return;
    if (model.id === current?.id) {
      setOpenFor(null);
      return;
    }
    request.current += 1;
    const token = request.current;
    busy.current = place;
    setPending({ place, modelId: model.id });
    setFailure(null);
    const ownProviderProtocol =
      providers.find((provider) => provider.id === model.providerId)?.protocol ?? "openai-completions";
    // Carry over the session's protocol only when leaving a multi-protocol or missing model;
    // switching away from a single-protocol model uses the target model's preferred default protocol.
    const carriedProtocol =
      selection.state === "model_missing" || selection.supportedProtocols.length > 1 ? selection.protocol : null;
    const nextProtocol = protocolFor(model, ownProviderProtocol, carriedProtocol);
    const failed = await onSelect(
      target,
      { modelId: model.id, protocol: nextProtocol, reasoning: levelFor(model, selection.reasoning) },
      "model",
    );
    if (busy.current === place) busy.current = null;
    if (token !== request.current) return;
    setPending(null);
    if (failed?.kind === "error") {
      setFailure({ place, notice: failed.notice });
      return;
    }
    // Taken: the focus goes on to the text area. Disconnected: the trigger says so by itself.
    if (failed === null) handOverFor.current = place;
    setOpenFor((shown) => (shown === place ? null : shown));
  };

  const label =
    names === null
      ? t("models.picker.choose")
      : names.ambiguous
        ? t("models.picker.withProvider", { model: names.model, provider: names.provider })
        : names.model;
  const tip = !connected
    ? t("models.picker.disconnected")
    : names === null
      ? t("models.picker.missing")
      : t("models.picker.tooltip", { model: names.model, provider: names.provider });

  return (
    <Combobox
      items={groups}
      // The list is filtered here: the provider's name counts too.
      filter={null}
      value={current?.id ?? null}
      onValueChange={(id: ModelId | null) => {
        const model = id === null ? undefined : byId.get(id);
        if (model !== undefined) void choose(model);
      }}
      itemToStringLabel={(id: ModelId) => byId.get(id)?.name ?? ""}
      inputValue={query}
      onInputValueChange={(value, details) => {
        // Only what the user types: picking an item does not rewrite the search.
        if (details.reason === "input-change" || details.reason === "input-clear") setQuery(value);
      }}
      open={open}
      onOpenChange={(next) => {
        if (!next && busy.current === place) return;
        if (next) {
          handOverFor.current = null;
          setQuery("");
          setFailure(null);
        }
        setOpenFor(next ? place : null);
      }}
      onOpenChangeComplete={(next) => {
        if (next) return;
        if (handOverFor.current === place) {
          handOverFor.current = null;
          onFocusInput();
        }
        if (!leaving.current) return;
        leaving.current = false;
        // The focus returns to what had it when the workbench was left: the trigger, not the closed popup.
        trigger.current?.focus();
        onManage();
      }}
      autoHighlight
    >
      <Tooltip open={openFor === place ? false : undefined}>
        {/*
          The trigger is a wrapper: a disabled button does not report the pointer. When the control row runs
          out of width the name gives way first, long before the hint on the left is cut: the full name is
          in the tooltip.
        */}
        <TooltipTrigger render={<span className="inline-flex min-w-0 shrink-[1000]" />}>
          <ComboboxTrigger
            render={
              <Button
                ref={trigger}
                variant="ghost"
                size="sm"
                // A button does not shrink by itself: this one follows its wrapper.
                className={
                  names === null
                    ? "min-w-0 shrink rounded-full bg-warning/10 px-2.5 text-xs font-normal text-warning hover:bg-warning/15 hover:text-warning aria-expanded:bg-warning/15 aria-expanded:text-warning dark:hover:bg-warning/20"
                    : "min-w-0 shrink rounded-full px-2.5 text-xs font-normal text-foreground hover:bg-secondary/85 aria-expanded:bg-secondary/85 dark:hover:bg-secondary/70"
                }
                aria-label={
                  names === null ? t("models.picker.choose") : t("models.picker.label", { model: names.model })
                }
                disabled={!connected}
                focusableWhenDisabled
              />
            }
          >
            {names === null ? <TriangleAlert aria-hidden="true" className="size-3.5" /> : null}
            <span className="max-w-50 min-w-0 truncate">{label}</span>
          </ComboboxTrigger>
        </TooltipTrigger>
        <TooltipContent>{tip}</TooltipContent>
      </Tooltip>
      {/* A column that is no higher than the room above the trigger: only the list gives way, and scrolls. */}
      <ComboboxContent
        side="top"
        align="start"
        className="flex w-80 min-w-0 flex-col"
        finalFocus={() => handOverFor.current !== place}
      >
        <ComboboxInput showTrigger={false} showSearch showClear placeholder={t("models.picker.search")} />
        <Separator className="bg-border/50" />
        <ComboboxEmpty>{t("models.picker.empty")}</ComboboxEmpty>
        <ComboboxList className="max-h-80">
          {(group: ListGroup) => (
            <ComboboxGroup key={group.value} items={group.items}>
              {labelled ? <ComboboxLabel>{group.label}</ComboboxLabel> : null}
              <ComboboxCollection>
                {(id: ModelId) => {
                  const model = byId.get(id);
                  if (model === undefined) return null;
                  return (
                    <ComboboxItem key={id} value={id} disabled={pendingId !== null && pendingId !== id}>
                      <span className="min-w-0 flex-1 truncate">{model.name}</span>
                      {model.modelId === model.name ? null : (
                        <span className="max-w-32 shrink-0 truncate font-mono text-xs text-muted-foreground">
                          {model.modelId}
                        </span>
                      )}
                      {pendingId === id && slow ? (
                        <span className="pointer-events-none absolute right-2 flex size-4 items-center justify-center">
                          <Spinner />
                        </span>
                      ) : null}
                    </ComboboxItem>
                  );
                }}
              </ComboboxCollection>
            </ComboboxGroup>
          )}
        </ComboboxList>
        {shownFailure === null ? null : <NoticeText notice={shownFailure} t={t} className="px-2 pt-1 pb-2" />}
        <Separator className="bg-border/50" />
        <div className="p-1">
          <Button
            variant="ghost"
            size="sm"
            className="w-full justify-start gap-2 rounded-lg font-normal text-muted-foreground hover:text-foreground"
            onClick={() => {
              if (busy.current === place) return;
              leaving.current = true;
              setOpenFor(null);
            }}
          >
            <Settings2 className="size-3.5" />
            {t("models.picker.manage")}
          </Button>
        </div>
      </ComboboxContent>
    </Combobox>
  );
}
