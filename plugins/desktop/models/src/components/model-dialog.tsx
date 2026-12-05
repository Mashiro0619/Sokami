// The dialog for adding a model by hand, and the two-tier dialog for editing a model.

import type { Translate } from "@sokami/desktop-i18n";
import type { ModelProvider } from "@sokami/host-models/protocol";
import { Button } from "@sokami/ui-desktop/components/button";
import { Collapsible, CollapsibleContent, CollapsibleTrigger } from "@sokami/ui-desktop/components/collapsible";
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogTitle,
} from "@sokami/ui-desktop/components/dialog";
import { Field, FieldLabel, FieldTitle } from "@sokami/ui-desktop/components/field";
import { Input } from "@sokami/ui-desktop/components/input";
import { Label } from "@sokami/ui-desktop/components/label";
import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from "@sokami/ui-desktop/components/select";
import { Switch } from "@sokami/ui-desktop/components/switch";
import { Textarea } from "@sokami/ui-desktop/components/textarea";
import { ToggleGroup, ToggleGroupItem } from "@sokami/ui-desktop/components/toggle-group";
import { Tooltip, TooltipContent, TooltipTrigger } from "@sokami/ui-desktop/components/tooltip";
import { ChevronRight } from "lucide-react";
import { type KeyboardEvent, useEffect, useId, useState } from "react";
import type { PageHandlers } from "../entries.ts";
import {
  AUTH_MODES,
  CACHE_RETENTIONS,
  LIMITS,
  PROTOCOLS,
  resolveEffectiveModelUrl,
  resolveModelProtocols,
  shouldWarnCrossProtocolCache,
  validateEndpointUrl,
} from "../form.ts";
import { formatCapacity, REASONING_LEVELS } from "../format.ts";
import {
  hasAdvancedModelConfig,
  type ModelForm,
  type ModelFormField,
  modelFormDirty,
  parseTokens,
} from "../model-form.ts";
import { focusKey, type ModelDialog } from "../view-store.ts";
import { FieldNote } from "./field-note.tsx";
import { NoticeAlert } from "./notice.tsx";
import { RequestButton } from "./request-button.tsx";

const INHERIT = "__inherit__";

export interface ModelDialogViewProps {
  open: boolean;
  dialog: ModelDialog;
  /** The parent provider, for displaying inherited defaults and live effective URL preview. */
  provider: ModelProvider | undefined;
  connected: boolean;
  t: Translate;
  handlers: PageHandlers;
  onExited?(): void;
}

/** Mounted for one opening. What is typed lives in the view store, so a failed request loses nothing. */
export function ModelDialogView({ open, dialog, provider, connected, t, handlers, onExited }: ModelDialogViewProps) {
  const { base, form, errors, busy } = dialog;
  const id = useId();
  const adding = base === null;
  const removed = dialog.failure?.kind === "removed";
  const locked = busy || removed;
  const touched = adding
    ? form.modelId !== "" || form.name !== "" || form.protocol !== null || form.protocols !== null
    : modelFormDirty(form, base);
  const reason = connected ? null : t("models.common.disconnected");
  const presetOf = (value: string | null): "auto" | "omit" | "none" | "off" | "custom" =>
    value === null ? "auto" : value === "" ? "omit" : value === "none" || value === "off" ? value : "custom";
  const [customOffActive, setCustomOffActive] = useState(() => presetOf(form.reasoningOffParam) === "custom");
  const [customOffDraft, setCustomOffDraft] = useState(() =>
    presetOf(form.reasoningOffParam) === "custom" ? (form.reasoningOffParam ?? "") : "",
  );
  // Keep local custom-mode state in sync when conflict discard rebases `base` / `form`.
  const baseRevision = base?.revision ?? null;
  const baseOffParam = base?.reasoningOffParam ?? null;
  // biome-ignore lint/correctness/useExhaustiveDependencies: sync only when the dialog rebases onto a new model revision.
  useEffect(() => {
    const isCustom = presetOf(baseOffParam) === "custom";
    setCustomOffActive(isCustom);
    setCustomOffDraft(isCustom ? (baseOffParam ?? "") : "");
  }, [baseRevision]);
  const offMode = customOffActive ? "custom" : presetOf(form.reasoningOffParam);
  const [advancedWanted, setAdvancedWanted] = useState(() => hasAdvancedModelConfig(form));
  const advancedOpen =
    advancedWanted ||
    errors.baseUrl !== undefined ||
    errors.reasoningOffParam !== undefined ||
    errors.compat !== undefined;

  const providerProtocol = provider?.protocol ?? "openai-completions";
  const providerAuthMode = provider?.authMode ?? "default";
  const providerCacheRetention = provider?.cacheRetention ?? "short";

  const isFollowingProviderProtocol = form.protocols === null && form.protocol === null;
  const resolvedProtocols = resolveModelProtocols(providerProtocol, {
    protocol: form.protocol,
    protocols: form.protocols,
  });
  const selectedProtocols = resolvedProtocols.supported;
  const effectiveDefaultProtocol = resolvedProtocols.defaultProtocol;

  const trimmedOverrideUrl = form.baseUrl.trim();
  const overrideUrlValid =
    trimmedOverrideUrl === "" || validateEndpointUrl(trimmedOverrideUrl, form.fullUrl, false) === undefined;
  const effectiveUrls =
    provider === undefined || !overrideUrlValid
      ? []
      : selectedProtocols.map((protocol) =>
          resolveEffectiveModelUrl(
            provider,
            {
              protocol: form.protocol,
              protocols: form.protocols,
              baseUrl: trimmedOverrideUrl === "" ? null : trimmedOverrideUrl,
              fullUrl: trimmedOverrideUrl !== "" && form.fullUrl,
            },
            protocol,
          ),
        );
  const allSameEffectiveUrl =
    effectiveUrls.length > 0 && effectiveUrls.every((item) => item.baseUrl === effectiveUrls[0]?.baseUrl);

  const canSubmit = adding ? form.modelId.trim() !== "" : touched;
  const edit = (patch: Partial<ModelForm>): void => handlers.onEditModelForm({ ...form, ...patch });
  const submit = (): void => {
    if (!locked && connected && canSubmit) handlers.onSubmitModel();
  };
  const onEnter = (event: KeyboardEvent<HTMLInputElement>): void => {
    // While the input method composes, Enter belongs to it.
    if (event.key !== "Enter" || event.nativeEvent.isComposing || event.keyCode === 229) return;
    event.preventDefault();
    submit();
  };
  const errorOf = (field: ModelFormField): string | undefined => {
    const key = errors[field];
    return key === undefined ? undefined : t(key);
  };
  const fieldProps = (field: ModelFormField) => ({
    id: `${id}-${field}`,
    "data-models-focus": focusKey({ kind: "modelField", field }),
    "aria-invalid": errors[field] !== undefined,
    "aria-describedby": errors[field] === undefined ? undefined : `${id}-${field}-note`,
    readOnly: locked,
    onKeyDown: onEnter,
  });

  const defaultProtocolItems = selectedProtocols.map((protocol) => ({
    value: protocol,
    label: t(`models.protocol.${protocol}`),
  }));

  const authModeItems = [
    {
      value: INHERIT,
      label: t("models.modelForm.followProvider", { value: t(`models.form.authMode.${providerAuthMode}`) }),
    },
    ...AUTH_MODES.map((mode) => ({ value: mode, label: t(`models.form.authMode.${mode}`) })),
  ];

  const cacheRetentionItems = [
    {
      value: INHERIT,
      label: t("models.modelForm.followProvider", {
        value: t(`models.modelForm.cacheRetention.${providerCacheRetention}`),
      }),
    },
    ...CACHE_RETENTIONS.map((mode) => ({ value: mode, label: t(`models.modelForm.cacheRetention.${mode}`) })),
  ];
  const effectiveCacheRetention = form.cacheRetention ?? providerCacheRetention;
  const crossProtocolCacheWarning =
    effectiveCacheRetention !== "none" &&
    selectedProtocols.some((protocol) => {
      const targetUrl =
        effectiveUrls.find((item) => item.protocol === protocol)?.baseUrl ??
        (trimmedOverrideUrl !== "" ? trimmedOverrideUrl : (provider?.baseUrl ?? ""));
      return shouldWarnCrossProtocolCache(protocol, targetUrl, form.modelId);
    });

  const capacity = (field: "contextWindow" | "maxOutputTokens", label: string) => {
    const tokens = parseTokens(form[field]);
    return (
      <Field data-invalid={errors[field] !== undefined}>
        <FieldLabel htmlFor={`${id}-${field}`}>{label}</FieldLabel>
        <div className="flex items-center gap-2">
          <Input
            {...fieldProps(field)}
            className="min-w-0 flex-1"
            inputMode="numeric"
            value={form[field]}
            // Digits only: everything else typed or pasted is dropped.
            onChange={(event) => edit({ [field]: event.target.value.replace(/[^0-9]/g, "") })}
          />
          {tokens === undefined ? null : (
            <span className="shrink-0 text-xs text-muted-foreground">
              {t("models.modelForm.tokens", { value: formatCapacity(tokens) })}
            </span>
          )}
        </div>
        <FieldNote id={`${id}-${field}-note`} error={errorOf(field)} />
      </Field>
    );
  };

  return (
    <Dialog
      open={open}
      onOpenChange={(nextOpen, details) => {
        if (nextOpen || busy) return;
        // Accidental clicks beside the dialog do not throw away what was typed (README: Escape still closes).
        if (details.reason === "outside-press" && touched) return;
        handlers.onCloseDialog();
      }}
      onOpenChangeComplete={(nextOpen) => {
        if (!nextOpen) onExited?.();
      }}
    >
      {/* Where the focus goes afterwards is the page's: the dialog is gone the moment it closes. */}
      <DialogContent finalFocus={false} className="flex max-h-[calc(100dvh-48px)] flex-col sm:max-w-130">
        <DialogHeader>
          <DialogTitle>{t(adding ? "models.modelForm.addTitle" : "models.modelForm.editTitle")}</DialogTitle>
          <DialogDescription className="sr-only">
            {adding ? t("models.modelForm.addTitle") : base.name}
          </DialogDescription>
        </DialogHeader>

        {/* Only the fields scroll in a short window: the notices and the buttons stay in view. The padding keeps
            the focus rings from being cut off. */}
        <div className="-mx-2 flex min-h-24 flex-1 flex-col gap-5 overflow-x-hidden overflow-y-auto px-2 py-0.5">
          <Field data-invalid={errors.modelId !== undefined}>
            <FieldLabel htmlFor={`${id}-modelId`}>{t("models.modelForm.modelId")}</FieldLabel>
            <Input
              {...fieldProps("modelId")}
              className="font-mono"
              value={form.modelId}
              placeholder={
                effectiveDefaultProtocol === "anthropic-messages"
                  ? "claude-sonnet-4-5"
                  : effectiveDefaultProtocol === "google-generative-ai"
                    ? "gemini-2.5-pro"
                    : "gpt-5-mini"
              }
              maxLength={LIMITS.modelIdMaxLength * 2}
              autoCorrect="off"
              autoCapitalize="none"
              spellCheck={false}
              onChange={(event) => edit({ modelId: event.target.value })}
            />
            <FieldNote id={`${id}-modelId-note`} error={errorOf("modelId")} />
          </Field>

          <Field data-invalid={errors.name !== undefined}>
            <FieldLabel htmlFor={`${id}-name`}>
              {t("models.common.optional", { label: t("models.modelForm.name") })}
            </FieldLabel>
            <Input
              {...fieldProps("name")}
              value={form.name}
              placeholder={t("models.modelForm.namePlaceholder")}
              onChange={(event) => edit({ name: event.target.value })}
            />
            <FieldNote id={`${id}-name-note`} error={errorOf("name")} />
          </Field>

          <Field>
            <div className="flex items-center justify-between gap-2">
              <FieldTitle id={`${id}-protocol-label`}>{t("models.modelForm.protocol")}</FieldTitle>
              {isFollowingProviderProtocol ? (
                <span className="text-xs text-muted-foreground">
                  {t("models.modelForm.followProvider", { value: t(`models.protocol.short.${providerProtocol}`) })}
                </span>
              ) : (
                <Button
                  variant="ghost"
                  size="xs"
                  className="h-6 px-1.5 text-xs text-muted-foreground"
                  disabled={locked}
                  onClick={() => edit({ protocol: null, protocols: null })}
                >
                  {t("models.modelForm.followProviderShort")}
                </Button>
              )}
            </div>
            <ToggleGroup
              multiple
              variant="outline"
              spacing={0}
              className="w-fit flex-wrap"
              aria-labelledby={`${id}-protocol-label`}
              disabled={locked}
              value={selectedProtocols}
              onValueChange={(value) => {
                const ordered = PROTOCOLS.filter((item) => value.includes(item));
                if (ordered.length === 0) return;
                const nextDefault =
                  form.protocol !== null && ordered.includes(form.protocol)
                    ? form.protocol
                    : ordered.includes(providerProtocol)
                      ? providerProtocol
                      : (ordered[0] ?? providerProtocol);
                edit({ protocols: ordered, protocol: nextDefault });
              }}
            >
              {PROTOCOLS.map((protocol) => (
                <ToggleGroupItem key={protocol} value={protocol}>
                  {t(`models.protocol.short.${protocol}`)}
                </ToggleGroupItem>
              ))}
            </ToggleGroup>
            {crossProtocolCacheWarning ? (
              <p className="text-xs text-warning">{t("models.form.crossProtocolCacheHint")}</p>
            ) : null}
          </Field>

          {selectedProtocols.length > 1 ? (
            <Field>
              <FieldLabel id={`${id}-default-protocol-label`} htmlFor={`${id}-default-protocol`}>
                {t("models.modelForm.defaultProtocol")}
              </FieldLabel>
              <Select
                items={defaultProtocolItems}
                value={effectiveDefaultProtocol}
                disabled={locked}
                onValueChange={(value) => {
                  const next = selectedProtocols.find((item) => item === value);
                  if (next !== undefined) edit({ protocol: next, protocols: selectedProtocols });
                }}
              >
                <SelectTrigger id={`${id}-default-protocol`} className="w-full">
                  <SelectValue />
                </SelectTrigger>
                <SelectContent aria-labelledby={`${id}-default-protocol-label`}>
                  {defaultProtocolItems.map((item) => (
                    <SelectItem key={item.value} value={item.value}>
                      {item.label}
                    </SelectItem>
                  ))}
                </SelectContent>
              </Select>
            </Field>
          ) : null}

          {adding ? null : (
            <>
              <div className="grid grid-cols-1 gap-4 sm:grid-cols-2">
                {capacity("contextWindow", t("models.modelForm.contextWindow"))}
                {capacity("maxOutputTokens", t("models.modelForm.maxOutput"))}
              </div>

              <Field>
                <FieldTitle id={`${id}-levels`} className="font-normal">
                  {t("models.modelForm.reasoningLevels")}
                </FieldTitle>
                <ToggleGroup
                  multiple
                  variant="outline"
                  spacing={0}
                  className="w-fit flex-wrap"
                  aria-labelledby={`${id}-levels`}
                  disabled={locked}
                  value={form.reasoningLevels}
                  // Any set is a value, the empty one too: the model does not think then.
                  onValueChange={(value) =>
                    edit({ reasoningLevels: REASONING_LEVELS.filter((level) => value.includes(level)) })
                  }
                >
                  {REASONING_LEVELS.map((level) => (
                    <ToggleGroupItem key={level} value={level}>
                      {t(`models.reasoning.${level}`)}
                    </ToggleGroupItem>
                  ))}
                </ToggleGroup>
              </Field>

              <div className="flex items-center justify-between gap-4">
                <Label htmlFor={`${id}-supportsImage`} className="cursor-default font-normal">
                  {t("models.modelForm.supportsImage")}
                </Label>
                <Switch
                  id={`${id}-supportsImage`}
                  checked={form.supportsImage}
                  disabled={locked}
                  onCheckedChange={(checked) => edit({ supportsImage: checked })}
                />
              </div>

              <Collapsible open={advancedOpen} onOpenChange={setAdvancedWanted} className="flex min-w-0 flex-col gap-4">
                <CollapsibleTrigger
                  render={<Button variant="ghost" size="sm" className="group/model-advanced self-start px-1.5" />}
                >
                  <ChevronRight className="transition-transform duration-150 ease-out group-data-panel-open/model-advanced:rotate-90" />
                  {t("models.form.advanced")}
                </CollapsibleTrigger>
                <CollapsibleContent className="flex min-w-0 flex-col gap-5">
                  <Field data-invalid={errors.baseUrl !== undefined} className="min-w-0">
                    <div className="flex items-center justify-between gap-2">
                      <FieldLabel htmlFor={`${id}-baseUrl`}>
                        {t("models.common.optional", { label: t("models.modelForm.baseUrl") })}
                      </FieldLabel>
                      <div className="flex items-center gap-2">
                        <Label
                          htmlFor={`${id}-fullUrl`}
                          className="cursor-default text-xs font-normal text-muted-foreground"
                        >
                          {t("models.form.fullUrl")}
                        </Label>
                        <Switch
                          id={`${id}-fullUrl`}
                          size="sm"
                          checked={form.baseUrl.trim() !== "" && form.fullUrl}
                          disabled={locked || form.baseUrl.trim() === ""}
                          onCheckedChange={(checked) => edit({ fullUrl: checked })}
                        />
                      </div>
                    </div>
                    <Input
                      {...fieldProps("baseUrl")}
                      className="font-mono"
                      value={form.baseUrl}
                      placeholder={t("models.modelForm.baseUrlPlaceholder")}
                      autoCorrect="off"
                      autoCapitalize="none"
                      spellCheck={false}
                      onChange={(event) => {
                        const nextUrl = event.target.value;
                        edit({ baseUrl: nextUrl, ...(nextUrl.trim() === "" ? { fullUrl: false } : {}) });
                      }}
                    />
                    <FieldNote id={`${id}-baseUrl-note`} error={errorOf("baseUrl")} />
                    {effectiveUrls.length === 0 ? null : allSameEffectiveUrl ? (
                      <Tooltip>
                        <TooltipTrigger render={<p className="truncate font-mono text-xs text-muted-foreground" />}>
                          {t("models.modelForm.effectiveUrlValue", { url: effectiveUrls[0]?.baseUrl ?? "" })}
                        </TooltipTrigger>
                        <TooltipContent className="max-w-md font-mono break-all">
                          {effectiveUrls[0]?.baseUrl}
                        </TooltipContent>
                      </Tooltip>
                    ) : (
                      <div className="flex min-w-0 flex-col gap-0.5 font-mono text-xs text-muted-foreground">
                        {effectiveUrls.map((entry) => (
                          <Tooltip key={entry.protocol}>
                            <TooltipTrigger render={<p className="truncate" />}>
                              {t("models.modelForm.effectiveUrlProtocol", {
                                protocol: t(`models.protocol.short.${entry.protocol}`),
                                url: entry.baseUrl,
                              })}
                            </TooltipTrigger>
                            <TooltipContent className="max-w-md font-mono break-all">{entry.baseUrl}</TooltipContent>
                          </Tooltip>
                        ))}
                      </div>
                    )}
                  </Field>

                  {form.reasoningLevels.length > 0 ? (
                    <Field data-invalid={errors.reasoningOffParam !== undefined}>
                      <FieldLabel id={`${id}-off-label`} htmlFor={`${id}-off`}>
                        {t("models.modelForm.reasoningOffParam")}
                      </FieldLabel>
                      <Select
                        items={[
                          { value: "auto", label: t("models.modelForm.reasoningOff.auto") },
                          { value: "omit", label: t("models.modelForm.reasoningOff.omit") },
                          { value: "none", label: "none" },
                          { value: "off", label: "off" },
                          { value: "custom", label: t("models.modelForm.reasoningOff.custom") },
                        ]}
                        value={offMode}
                        disabled={locked}
                        onValueChange={(value) => {
                          if (value === "auto") {
                            setCustomOffActive(false);
                            edit({ reasoningOffParam: null });
                          } else if (value === "omit") {
                            setCustomOffActive(false);
                            edit({ reasoningOffParam: "" });
                          } else if (value === "none" || value === "off") {
                            setCustomOffActive(false);
                            edit({ reasoningOffParam: value });
                          } else if (value === "custom") {
                            setCustomOffActive(true);
                            const initial =
                              form.reasoningOffParam !== null &&
                              form.reasoningOffParam !== "" &&
                              form.reasoningOffParam !== "none" &&
                              form.reasoningOffParam !== "off"
                                ? form.reasoningOffParam
                                : customOffDraft;
                            setCustomOffDraft(initial);
                            edit({ reasoningOffParam: initial.trim() === "" ? null : initial });
                          }
                        }}
                      >
                        <SelectTrigger id={`${id}-off`} className="w-full">
                          <SelectValue />
                        </SelectTrigger>
                        <SelectContent aria-labelledby={`${id}-off-label`}>
                          <SelectItem value="auto">{t("models.modelForm.reasoningOff.auto")}</SelectItem>
                          <SelectItem value="omit">{t("models.modelForm.reasoningOff.omit")}</SelectItem>
                          <SelectItem value="none">none</SelectItem>
                          <SelectItem value="off">off</SelectItem>
                          <SelectItem value="custom">{t("models.modelForm.reasoningOff.custom")}</SelectItem>
                        </SelectContent>
                      </Select>
                      {offMode === "custom" ? (
                        <Input
                          {...fieldProps("reasoningOffParam")}
                          className="mt-2 font-mono"
                          value={customOffDraft}
                          placeholder={t("models.modelForm.reasoningOff.placeholder")}
                          autoCorrect="off"
                          autoCapitalize="none"
                          spellCheck={false}
                          onChange={(event) => {
                            const next = event.target.value;
                            setCustomOffDraft(next);
                            edit({ reasoningOffParam: next.trim() === "" ? null : next });
                          }}
                        />
                      ) : null}
                      <FieldNote id={`${id}-reasoningOffParam-note`} error={errorOf("reasoningOffParam")} />
                    </Field>
                  ) : null}

                  <div className="grid grid-cols-1 gap-4 sm:grid-cols-2">
                    <Field>
                      <FieldLabel id={`${id}-authMode-label`} htmlFor={`${id}-authMode`}>
                        {t("models.form.authMode")}
                      </FieldLabel>
                      <Select
                        items={authModeItems}
                        value={form.authMode ?? INHERIT}
                        disabled={locked}
                        onValueChange={(value) => {
                          if (value === INHERIT) {
                            edit({ authMode: null });
                            return;
                          }
                          const mode = AUTH_MODES.find((item) => item === value);
                          if (mode !== undefined) edit({ authMode: mode });
                        }}
                      >
                        <SelectTrigger id={`${id}-authMode`} className="w-full">
                          <SelectValue />
                        </SelectTrigger>
                        <SelectContent aria-labelledby={`${id}-authMode-label`}>
                          {authModeItems.map((item) => (
                            <SelectItem key={item.value} value={item.value}>
                              {item.label}
                            </SelectItem>
                          ))}
                        </SelectContent>
                      </Select>
                    </Field>

                    <Field>
                      <FieldLabel id={`${id}-cacheRetention-label`} htmlFor={`${id}-cacheRetention`}>
                        {t("models.form.promptCache")}
                      </FieldLabel>
                      <Select
                        items={cacheRetentionItems}
                        value={form.cacheRetention ?? INHERIT}
                        disabled={locked}
                        onValueChange={(value) => {
                          if (value === INHERIT) {
                            edit({ cacheRetention: null });
                            return;
                          }
                          const mode = CACHE_RETENTIONS.find((item) => item === value);
                          if (mode !== undefined) edit({ cacheRetention: mode });
                        }}
                      >
                        <SelectTrigger id={`${id}-cacheRetention`} className="w-full">
                          <SelectValue />
                        </SelectTrigger>
                        <SelectContent aria-labelledby={`${id}-cacheRetention-label`}>
                          {cacheRetentionItems.map((item) => (
                            <SelectItem key={item.value} value={item.value}>
                              {item.label}
                            </SelectItem>
                          ))}
                        </SelectContent>
                      </Select>
                    </Field>
                  </div>
                  {form.cacheRetention === "long" ? (
                    <p className="text-xs text-muted-foreground">{t("models.form.cacheRetention.longHint")}</p>
                  ) : null}

                  <Field data-invalid={errors.compat !== undefined}>
                    <FieldLabel htmlFor={`${id}-compat`}>{t("models.form.compat")}</FieldLabel>
                    <Textarea
                      id={`${id}-compat`}
                      data-models-focus={focusKey({ kind: "modelField", field: "compat" })}
                      className="min-h-24 font-mono text-code"
                      value={form.compat}
                      placeholder={t("models.modelForm.compatPlaceholder")}
                      readOnly={locked}
                      autoCorrect="off"
                      autoCapitalize="none"
                      spellCheck={false}
                      aria-invalid={errors.compat !== undefined}
                      aria-describedby={errors.compat === undefined ? undefined : `${id}-compat-note`}
                      onChange={(event) => edit({ compat: event.target.value })}
                    />
                    <FieldNote id={`${id}-compat-note`} error={errorOf("compat")} />
                  </Field>
                </CollapsibleContent>
              </Collapsible>
            </>
          )}
        </div>

        {dialog.failure?.kind === "conflict" ? (
          <NoticeAlert
            variant="warning"
            title={t("models.modelForm.conflict")}
            actions={
              <>
                <RequestButton
                  variant="outline"
                  size="sm"
                  reason={reason}
                  busy={busy}
                  onClick={handlers.onOverwriteModel}
                >
                  {t("models.common.overwrite")}
                </RequestButton>
                <Button variant="outline" size="sm" disabled={busy} onClick={handlers.onDiscardModel}>
                  {t("models.common.discard")}
                </Button>
              </>
            }
          />
        ) : dialog.failure?.kind === "removed" ? (
          <NoticeAlert variant="warning" title={t("models.modelForm.removed")} />
        ) : dialog.failure?.kind === "error" ? (
          <NoticeAlert
            variant="destructive"
            title={t(dialog.failure.notice.message, dialog.failure.notice.params)}
            details={dialog.failure.notice.details}
            detailsOpen={dialog.failure.notice.detailsOpen === true}
          />
        ) : null}

        {reason === null ? null : (
          <p role="status" className="text-xs text-muted-foreground">
            {reason}
          </p>
        )}
        <DialogFooter>
          <Button
            variant="outline"
            disabled={busy}
            data-models-focus={focusKey({ kind: "modelClose" })}
            onClick={handlers.onCloseDialog}
          >
            {t(removed ? "models.common.close" : "models.common.cancel")}
          </Button>
          {removed ? null : (
            <RequestButton reason={reason} busy={busy} disabled={!canSubmit} onClick={submit}>
              {t(adding ? "models.modelForm.add" : "models.common.save")}
            </RequestButton>
          )}
        </DialogFooter>
      </DialogContent>
    </Dialog>
  );
}
