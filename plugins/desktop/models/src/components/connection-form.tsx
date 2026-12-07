// The connection form of a model provider: the fields, what went wrong with a save, and the connection check.

import type { MessageKey, Translate } from "@sokami/desktop-i18n";
import type { ModelProtocol, ModelProvider, ProviderProxy } from "@sokami/host-models/protocol";
import { Button } from "@sokami/ui-desktop/components/button";
import { Collapsible, CollapsibleContent, CollapsibleTrigger } from "@sokami/ui-desktop/components/collapsible";
import { Field, FieldLabel, FieldTitle } from "@sokami/ui-desktop/components/field";
import { Input } from "@sokami/ui-desktop/components/input";
import { Label } from "@sokami/ui-desktop/components/label";
import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from "@sokami/ui-desktop/components/select";
import { Switch } from "@sokami/ui-desktop/components/switch";
import { Textarea } from "@sokami/ui-desktop/components/textarea";
import { ToggleGroup, ToggleGroupItem } from "@sokami/ui-desktop/components/toggle-group";
import { IconActionButton } from "@sokami/ui-desktop/composed/icon-action-button";
import { Check, ChevronRight, Plus, Trash2, TriangleAlert } from "lucide-react";
import { type KeyboardEvent, useId, useLayoutEffect, useRef, useState } from "react";
import type { PageHandlers } from "../entries.ts";
import {
  AUTH_MODES,
  CACHE_RETENTIONS,
  type ConflictField,
  conflictFields,
  type FormField,
  formName,
  isDirty,
  LIMITS,
  nextHeaderId,
  PROTOCOLS,
  type ProviderForm,
  urlWarnings,
} from "../form.ts";
import { defaultNames } from "../names.ts";
import { matchPreset, PROVIDER_PRESETS } from "../presets.ts";
import { type CheckState, type FormState, type FormTarget, focusKey } from "../view-store.ts";
import { ApiKeyField } from "./api-key-field.tsx";
import { FieldNote } from "./field-note.tsx";
import { NoticeAlert, NoticeText } from "./notice.tsx";
import { RequestButton } from "./request-button.tsx";
import { useFocusAfter } from "./use-focus-after.ts";

/** Example addresses, not interface text: the same in every language. */
const URL_PLACEHOLDER: Readonly<Record<ModelProtocol, string>> = {
  "openai-completions": "https://api.openai.com/v1",
  "openai-responses": "https://api.openai.com/v1",
  "anthropic-messages": "https://api.anthropic.com",
  "google-generative-ai": "https://generativelanguage.googleapis.com/v1beta",
};
const ENV_PLACEHOLDER: Readonly<Record<ModelProtocol, string>> = {
  "openai-completions": "OPENAI_API_KEY",
  "openai-responses": "OPENAI_API_KEY",
  "anthropic-messages": "ANTHROPIC_API_KEY",
  "google-generative-ai": "GEMINI_API_KEY",
};
const COMPAT_PLACEHOLDER = '{ "supportsDeveloperRole": false }';

/** One line of the conflict notice: a field somebody else changed, and what it is now. */
function conflictLine(field: ConflictField, t: Translate): string {
  const line = (label: MessageKey, value: string): string => t("models.save.conflictField", { field: t(label), value });
  switch (field.field) {
    case "name":
      return line("models.form.name", field.value);
    case "protocol":
      return line("models.form.protocol", t(`models.protocol.${field.value}`));
    case "baseUrl":
      return line("models.form.baseUrl", field.value);
    case "fullUrl":
      return line("models.form.fullUrl", t(field.value ? "models.save.conflictOn" : "models.save.conflictOff"));
    case "apiKey":
      return line(
        "models.form.apiKey",
        t(
          field.change === "replaced"
            ? "models.save.conflictReplaced"
            : field.change === "cleared"
              ? "models.save.conflictCleared"
              : "models.save.conflictSet",
        ),
      );
    case "apiKeyEnv":
      return line("models.form.apiKeyEnv", field.value ?? t("models.save.conflictNone"));
    case "authMode":
      return line("models.form.authMode", t(`models.form.authMode.${field.value}`));
    case "cacheRetention":
      return line("models.form.promptCache", t(`models.form.cacheRetention.${field.value}`));
    case "headers": {
      const headers = Object.entries(field.value);
      return line(
        "models.form.headers",
        headers.length === 0
          ? t("models.save.conflictNoHeaders")
          : headers.map(([name, value]) => `${name}: ${value}`).join(", "),
      );
    }
    case "compat":
      return line(
        "models.form.compat",
        field.value === null ? t("models.save.conflictAuto") : JSON.stringify(field.value),
      );
    case "proxy":
      return line(
        "models.form.proxy",
        field.value.mode === "custom" ? field.value.url : t(`models.form.proxy.${field.value.mode}`),
      );
  }
}

/** The result of the last check; nothing while there is none. */
function CheckResult({ check, t }: { check: CheckState; t: Translate }) {
  if (check.status === "ok") {
    return (
      <p className="flex flex-wrap items-center gap-x-2 gap-y-1 text-sm">
        <span className="flex items-center gap-1">
          <Check aria-hidden="true" className="size-4 text-success" />
          {t("models.check.ok")}
        </span>
        <span className="text-xs text-muted-foreground">{t("models.check.okList", { latency: check.latencyMs })}</span>
      </p>
    );
  }
  if (check.status === "failed") return <NoticeText notice={check.notice} t={t} live={false} />;
  if (check.status === "removed") {
    return <NoticeText notice={{ message: "models.common.providerRemoved", details: null }} t={t} live={false} />;
  }
  return null;
}

export interface ConnectionFormProps {
  target: FormTarget;
  /** The form as the view store has it, or a fresh one for a provider nobody touched. */
  entry: FormState;
  /** The provider as the mirror has it now; `undefined` while adding one, and once it is gone. */
  current: ModelProvider | undefined;
  connected: boolean;
  t: Translate;
  handlers: PageHandlers;
}

/** Mounted for one form. Everything typed lives in the view store: only "advanced is open" is the component's own. */
export function ConnectionForm({ target, entry, current, connected, t, handlers }: ConnectionFormProps) {
  const { form, base, errors, check } = entry;
  const id = useId();
  const names = defaultNames(t);
  const locked = entry.saving || entry.removed;
  const dirty = base === null || isDirty(form, base);
  const showSaveActions = !entry.removed && (base === null || dirty);
  const reason = connected ? null : t("models.common.disconnected");
  const checkReason = reason ?? (form.fullUrl ? t("models.check.disabledFullUrl") : null);
  const warnings = urlWarnings(form.protocol, form.baseUrl, form.fullUrl);
  const [root, focusAfter] = useFocusAfter<HTMLDivElement>();
  const hadSaveActions = useRef(showSaveActions);
  useLayoutEffect(() => {
    const had = hadSaveActions.current;
    hadSaveActions.current = showSaveActions;
    // Saving or cancelling on a saved provider hides Cancel/Save: keep focus inside the form instead of body.
    if (had && !showSaveActions && (document.activeElement === null || document.activeElement === document.body)) {
      root.current?.querySelector<HTMLElement>("[data-check]")?.focus();
    }
  }, [showSaveActions, root]);
  const [advancedWanted, setAdvancedWanted] = useState(
    () =>
      form.authMode !== "default" ||
      form.cacheRetention !== "short" ||
      form.headers.length > 0 ||
      form.compat.trim() !== "" ||
      form.proxyMode !== "inherit",
  );
  // An error inside opens the section: the field it stands below has to be on display.
  const advancedOpen =
    advancedWanted ||
    Object.keys(errors).some((field) => field === "compat" || field === "proxyUrl" || field.startsWith("header."));

  const activePreset = target === "new" ? matchPreset(form.protocol, form.baseUrl) : null;
  const PROXY_MODES: readonly ProviderProxy["mode"][] = ["inherit", "direct", "custom"];

  const edit = (next: ProviderForm): void => handlers.onEditForm(target, next);
  const revalidate = (): void => handlers.onRevalidate(target);
  const errorOf = (field: FormField): string | undefined => {
    const key = errors[field];
    return key === undefined ? undefined : t(key);
  };
  const save = (): void => {
    if (dirty && !locked && connected) handlers.onSave(target);
  };
  const onEnter = (event: KeyboardEvent<HTMLInputElement>): void => {
    // While the input method composes, Enter belongs to it.
    if (event.key !== "Enter" || event.nativeEvent.isComposing || event.keyCode === 229) return;
    event.preventDefault();
    save();
  };
  const fieldProps = (field: FormField) => ({
    "data-models-focus": focusKey({ kind: "field", field }),
    "aria-invalid": errors[field] !== undefined,
    readOnly: locked,
    onBlur: revalidate,
  });

  const failure = entry.removed ? null : entry.failure;
  const conflict = failure?.kind === "conflict" && base !== null && current !== undefined ? { base, current } : null;

  return (
    <div ref={root} className="flex flex-col gap-5 p-4">
      {target === "new" ? (
        <Field>
          <FieldTitle className="font-normal">{t("models.form.preset")}</FieldTitle>
          <ToggleGroup
            variant="outline"
            spacing={0}
            className="w-fit flex-wrap"
            disabled={locked}
            value={activePreset === null ? [] : [activePreset]}
            onValueChange={(value) => {
              const preset = PROVIDER_PRESETS.find((item) => item.id === value[0]);
              if (preset === undefined) return;
              edit({ ...form, name: preset.name, protocol: preset.protocol, baseUrl: preset.baseUrl, fullUrl: false });
            }}
          >
            {PROVIDER_PRESETS.map((preset) => (
              <ToggleGroupItem key={preset.id} value={preset.id}>
                {t(`models.form.preset.${preset.id}`)}
              </ToggleGroupItem>
            ))}
          </ToggleGroup>
        </Field>
      ) : null}

      <Field data-invalid={errors.name !== undefined}>
        <FieldLabel htmlFor={`${id}-name`}>{t("models.form.name")}</FieldLabel>
        <Input
          id={`${id}-name`}
          {...fieldProps("name")}
          value={formName(form, names)}
          aria-describedby={errors.name === undefined ? undefined : `${id}-name-note`}
          onChange={(event) => edit({ ...form, name: event.target.value })}
          onKeyDown={onEnter}
        />
        <FieldNote id={`${id}-name-note`} error={errorOf("name")} />
      </Field>

      <Field>
        <FieldLabel id={`${id}-protocol-label`} htmlFor={`${id}-protocol`}>
          {t("models.form.protocol")}
        </FieldLabel>
        <Select
          items={PROTOCOLS.map((protocol) => ({ value: protocol, label: t(`models.protocol.${protocol}`) }))}
          value={form.protocol}
          disabled={locked}
          onValueChange={(value) => {
            const protocol = PROTOCOLS.find((item) => item === value);
            if (protocol !== undefined) edit({ ...form, protocol });
          }}
        >
          <SelectTrigger id={`${id}-protocol`} className="w-full">
            <SelectValue />
          </SelectTrigger>
          <SelectContent aria-labelledby={`${id}-protocol-label`}>
            {PROTOCOLS.map((protocol) => (
              <SelectItem key={protocol} value={protocol}>
                {t(`models.protocol.${protocol}`)}
              </SelectItem>
            ))}
          </SelectContent>
        </Select>
      </Field>

      <Field data-invalid={errors.baseUrl !== undefined}>
        <div className="flex items-center justify-between gap-2">
          <FieldLabel htmlFor={`${id}-url`}>{t("models.form.baseUrl")}</FieldLabel>
          <div className="flex items-center gap-2">
            <Label htmlFor={`${id}-fullUrl`} className="cursor-default text-xs font-normal text-muted-foreground">
              {t("models.form.fullUrl")}
            </Label>
            <Switch
              id={`${id}-fullUrl`}
              size="sm"
              checked={form.fullUrl}
              disabled={locked}
              onCheckedChange={(checked) => edit({ ...form, fullUrl: checked })}
            />
          </div>
        </div>
        <Input
          id={`${id}-url`}
          {...fieldProps("baseUrl")}
          value={form.baseUrl}
          placeholder={URL_PLACEHOLDER[form.protocol]}
          autoCorrect="off"
          autoCapitalize="none"
          spellCheck={false}
          aria-describedby={errors.baseUrl === undefined ? undefined : `${id}-url-note`}
          onChange={(event) => edit({ ...form, baseUrl: event.target.value })}
          onKeyDown={onEnter}
        />
        <FieldNote id={`${id}-url-note`} error={errorOf("baseUrl")} />
        {/* Hints, not errors: none of them stops a save. */}
        {errors.baseUrl === undefined
          ? warnings.map((warning) => (
              <p key={warning.message} className="flex items-start gap-1 text-xs text-warning">
                <TriangleAlert aria-hidden="true" className="mt-px size-3.5 shrink-0" />
                <span>{t(warning.message, warning.params)}</span>
              </p>
            ))
          : null}
      </Field>

      <ApiKeyField
        id={`${id}-key`}
        providerId={base === null ? null : base.id}
        edit={form.apiKey}
        apiKeyEnv={form.apiKeyEnv}
        envPlaceholder={
          matchPreset(form.protocol, form.baseUrl) === "deepseek" ? "DEEPSEEK_API_KEY" : ENV_PLACEHOLDER[form.protocol]
        }
        saved={base === null ? null : base.apiKey}
        error={errorOf("apiKey")}
        envError={errorOf("apiKeyEnv")}
        locked={locked}
        connected={connected}
        t={t}
        onChange={(apiKey) => edit({ ...form, apiKey })}
        onEnvChange={(apiKeyEnv) => edit({ ...form, apiKeyEnv })}
        onRevealApiKey={handlers.onRevealApiKey}
        onBlur={revalidate}
        onKeyDown={onEnter}
      />

      <Collapsible open={advancedOpen} onOpenChange={setAdvancedWanted} className="flex flex-col gap-4">
        <CollapsibleTrigger render={<Button variant="ghost" size="sm" className="group/advanced -ml-2 self-start" />}>
          <ChevronRight className="transition-transform duration-150 ease-out group-data-panel-open/advanced:rotate-90" />
          {t("models.form.advanced")}
        </CollapsibleTrigger>
        <CollapsibleContent className="flex flex-col gap-5">
          <Field>
            <FieldLabel id={`${id}-authMode-label`} htmlFor={`${id}-authMode`}>
              {t("models.form.authMode")}
            </FieldLabel>
            <Select
              items={AUTH_MODES.map((mode) => ({ value: mode, label: t(`models.form.authMode.${mode}`) }))}
              value={form.authMode}
              disabled={locked}
              onValueChange={(value) => {
                const mode = AUTH_MODES.find((item) => item === value);
                if (mode !== undefined) edit({ ...form, authMode: mode });
              }}
            >
              <SelectTrigger id={`${id}-authMode`} className="w-full">
                <SelectValue />
              </SelectTrigger>
              <SelectContent aria-labelledby={`${id}-authMode-label`}>
                {AUTH_MODES.map((mode) => (
                  <SelectItem key={mode} value={mode}>
                    {t(`models.form.authMode.${mode}`)}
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
              items={CACHE_RETENTIONS.map((mode) => ({ value: mode, label: t(`models.form.cacheRetention.${mode}`) }))}
              value={form.cacheRetention}
              disabled={locked}
              onValueChange={(value) => {
                const mode = CACHE_RETENTIONS.find((item) => item === value);
                if (mode !== undefined) edit({ ...form, cacheRetention: mode });
              }}
            >
              <SelectTrigger id={`${id}-cacheRetention`} className="w-full">
                <SelectValue />
              </SelectTrigger>
              <SelectContent aria-labelledby={`${id}-cacheRetention-label`}>
                {CACHE_RETENTIONS.map((mode) => (
                  <SelectItem key={mode} value={mode}>
                    {t(`models.form.cacheRetention.${mode}`)}
                  </SelectItem>
                ))}
              </SelectContent>
            </Select>
            {form.cacheRetention === "long" ? (
              <p className="text-xs text-muted-foreground">{t("models.form.cacheRetention.longHint")}</p>
            ) : null}
          </Field>

          <Field data-invalid={errors.proxyUrl !== undefined}>
            <FieldLabel id={`${id}-proxy-label`} htmlFor={`${id}-proxy`}>
              {t("models.form.proxy")}
            </FieldLabel>
            <Select
              items={PROXY_MODES.map((mode) => ({ value: mode, label: t(`models.form.proxy.${mode}`) }))}
              value={form.proxyMode}
              disabled={locked}
              onValueChange={(value) => {
                const mode = PROXY_MODES.find((item) => item === value);
                if (mode !== undefined) edit({ ...form, proxyMode: mode });
              }}
            >
              <SelectTrigger id={`${id}-proxy`} className="w-full">
                <SelectValue />
              </SelectTrigger>
              <SelectContent aria-labelledby={`${id}-proxy-label`}>
                {PROXY_MODES.map((mode) => (
                  <SelectItem key={mode} value={mode}>
                    {t(`models.form.proxy.${mode}`)}
                  </SelectItem>
                ))}
              </SelectContent>
            </Select>
            {form.proxyMode === "custom" ? (
              <div className="mt-2 flex flex-col gap-1">
                <Input
                  id={`${id}-proxyUrl`}
                  {...fieldProps("proxyUrl")}
                  value={form.proxyUrl}
                  placeholder={t("models.global.proxyUrlPlaceholder")}
                  aria-label={t("models.form.proxyUrl")}
                  aria-describedby={errors.proxyUrl === undefined ? undefined : `${id}-proxyUrl-note`}
                  autoCorrect="off"
                  autoCapitalize="none"
                  spellCheck={false}
                  onChange={(event) => edit({ ...form, proxyUrl: event.target.value })}
                  onKeyDown={onEnter}
                />
                <FieldNote id={`${id}-proxyUrl-note`} error={errorOf("proxyUrl")} />
              </div>
            ) : null}
          </Field>

          <Field>
            <FieldTitle className="font-normal">{t("models.form.headers")}</FieldTitle>
            {form.headers.map((row) => {
              const nameError = errorOf(`header.${row.id}.name`);
              const valueError = errorOf(`header.${row.id}.value`);
              const change = (patch: { name?: string; value?: string }): void =>
                edit({
                  ...form,
                  headers: form.headers.map((item) => (item.id === row.id ? { ...item, ...patch } : item)),
                });
              return (
                <div key={row.id} className="flex flex-col gap-1">
                  <div className="flex items-center gap-2">
                    <Input
                      {...fieldProps(`header.${row.id}.name`)}
                      className="basis-1/3"
                      value={row.name}
                      placeholder={t("models.form.headerName")}
                      aria-label={t("models.form.headerName")}
                      autoCorrect="off"
                      autoCapitalize="none"
                      spellCheck={false}
                      onChange={(event) => change({ name: event.target.value })}
                      onKeyDown={onEnter}
                    />
                    <Input
                      {...fieldProps(`header.${row.id}.value`)}
                      className="flex-1"
                      value={row.value}
                      placeholder={t("models.form.headerValue")}
                      aria-label={t("models.form.headerValue")}
                      autoCorrect="off"
                      autoCapitalize="none"
                      spellCheck={false}
                      onChange={(event) => change({ value: event.target.value })}
                      onKeyDown={onEnter}
                    />
                    <IconActionButton
                      tooltip={t("models.form.headerRemove")}
                      disabled={locked}
                      focusableWhenDisabled
                      onClick={() => {
                        edit({ ...form, headers: form.headers.filter((item) => item.id !== row.id) });
                        // The row is gone with its button: the focus goes to the button that adds one.
                        focusAfter("[data-header-add]");
                      }}
                    >
                      <Trash2 />
                    </IconActionButton>
                  </div>
                  <FieldNote id={`${id}-header-${row.id}-name`} error={nameError} />
                  <FieldNote id={`${id}-header-${row.id}-value`} error={valueError} />
                </div>
              );
            })}
            <Button
              data-header-add=""
              variant="outline"
              size="sm"
              className="self-start"
              disabled={locked || form.headers.length >= LIMITS.maxHeaders}
              onClick={() => {
                const rowId = nextHeaderId(form);
                edit({ ...form, headers: [...form.headers, { id: rowId, name: "", value: "" }] });
                focusAfter(`[data-models-focus="${focusKey({ kind: "field", field: `header.${rowId}.name` })}"]`);
              }}
            >
              <Plus />
              {t("models.form.headerAdd")}
            </Button>
          </Field>

          <Field data-invalid={errors.compat !== undefined}>
            <FieldLabel htmlFor={`${id}-compat`}>{t("models.form.compat")}</FieldLabel>
            <Textarea
              id={`${id}-compat`}
              {...fieldProps("compat")}
              className="min-h-34 font-mono text-code"
              value={form.compat}
              placeholder={COMPAT_PLACEHOLDER}
              autoCorrect="off"
              autoCapitalize="none"
              spellCheck={false}
              aria-describedby={errors.compat === undefined ? undefined : `${id}-compat-note`}
              onChange={(event) => edit({ ...form, compat: event.target.value })}
            />
            <FieldNote id={`${id}-compat-note`} error={errorOf("compat")} />
          </Field>
        </CollapsibleContent>
      </Collapsible>

      {conflict !== null ? (
        <NoticeAlert
          variant="warning"
          title={t("models.save.conflict")}
          actions={
            <>
              <RequestButton
                variant="outline"
                size="sm"
                reason={reason}
                busy={entry.saving}
                onClick={() => handlers.onOverwrite(conflict.current.id)}
              >
                {t("models.common.overwrite")}
              </RequestButton>
              <Button variant="outline" size="sm" disabled={entry.saving} onClick={() => handlers.onCancel(target)}>
                {t("models.common.discard")}
              </Button>
            </>
          }
        >
          {conflictFields(conflict.base, conflict.current).map((field) => (
            <p key={field.field} className="break-all">
              {conflictLine(field, t)}
            </p>
          ))}
        </NoticeAlert>
      ) : failure?.kind === "removed" ? (
        <NoticeAlert
          variant="warning"
          title={t("models.common.providerRemoved")}
          actions={
            <Button variant="outline" size="sm" onClick={handlers.onShowList}>
              {t("models.common.backToPage")}
            </Button>
          }
        />
      ) : failure?.kind === "error" ? (
        <NoticeAlert
          variant="destructive"
          title={t(failure.notice.message, failure.notice.params)}
          details={failure.notice.details}
          detailsOpen={failure.notice.detailsOpen === true}
        />
      ) : null}
      {/* Said once the connection is back: until then the page says that it is gone. */}
      {entry.interrupted && connected ? (
        <NoticeAlert
          variant="warning"
          title={t("models.save.interrupted")}
          actions={
            <Button variant="outline" size="sm" onClick={handlers.onShowList}>
              {t("models.save.viewList")}
            </Button>
          }
        />
      ) : null}

      <div className="sticky bottom-0 z-10 -mx-4 -mb-4 flex flex-col gap-2 border-t border-border/80 bg-card/95 px-4 py-3 backdrop-blur-xs">
        <div className="flex flex-wrap items-center gap-2">
          <RequestButton
            variant="outline"
            reason={checkReason}
            {...(form.fullUrl ? {} : { hint: t("models.check.tooltip") })}
            busy={check.status === "running"}
            disabled={entry.removed}
            data-check=""
            onClick={() => handlers.onCheck(target)}
          >
            {t(check.status === "running" ? "models.check.running" : "models.check.button")}
          </RequestButton>
          {check.status === "running" ? (
            <Button
              variant="ghost"
              // The form's own "cancel" stands in the same row: read aloud, the two must not sound the same.
              aria-label={t("models.check.cancelLabel")}
              onClick={() => {
                handlers.onCancelCheck(target);
                // This button goes with the check: the focus returns to the one that started it.
                focusAfter("[data-check]");
              }}
            >
              {t("models.common.cancel")}
            </Button>
          ) : null}
          <span className="flex-1" />
          {entry.justSaved ? (
            <span role="status" className="text-xs text-muted-foreground">
              {t("models.form.saved")}
            </span>
          ) : null}
          {showSaveActions ? (
            <>
              <Button variant="ghost" disabled={locked} onClick={() => handlers.onCancel(target)}>
                {t("models.common.cancel")}
              </Button>
              <RequestButton reason={reason} busy={entry.saving} disabled={entry.removed} onClick={save}>
                {t("models.common.save")}
              </RequestButton>
            </>
          ) : null}
        </div>
        <div aria-live="polite" className="empty:hidden">
          <CheckResult check={check} t={t} />
        </div>
      </div>
    </div>
  );
}
