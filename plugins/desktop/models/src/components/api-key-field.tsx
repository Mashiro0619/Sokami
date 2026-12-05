// The API key & environment variable reference fields of the connection form.

import type { ModelProviderId } from "@sokami/contracts";
import type { Translate } from "@sokami/desktop-i18n";
import type { ModelProvider } from "@sokami/host-models/protocol";
import { Badge } from "@sokami/ui-desktop/components/badge";
import { Button } from "@sokami/ui-desktop/components/button";
import { Field, FieldLabel } from "@sokami/ui-desktop/components/field";
import { Input } from "@sokami/ui-desktop/components/input";
import {
  InputGroup,
  InputGroupAddon,
  InputGroupButton,
  InputGroupInput,
} from "@sokami/ui-desktop/components/input-group";
import { Spinner } from "@sokami/ui-desktop/components/spinner";
import { Tooltip, TooltipContent, TooltipTrigger } from "@sokami/ui-desktop/components/tooltip";
import { useLasting } from "@sokami/ui-desktop/hooks/use-lasting";
import { Check, Copy, Eye, EyeOff, TriangleAlert } from "lucide-react";
import { type KeyboardEvent, useEffect, useRef, useState } from "react";
import type { KeyEdit } from "../form.ts";
import { focusKey } from "../view-store.ts";
import { FieldNote } from "./field-note.tsx";
import { useFocusAfter } from "./use-focus-after.ts";

export interface ApiKeyFieldProps {
  /** The `id` of the input. */
  id: string;
  /** The saved provider ID when editing an existing provider; `null` while adding. */
  providerId: ModelProviderId | null;
  edit: KeyEdit;
  /** The environment variable name typed in the form; blank means unset. */
  apiKeyEnv: string;
  /** Optional protocol-specific environment variable placeholder (e.g. `ANTHROPIC_API_KEY`). */
  envPlaceholder?: string;
  /** What is saved; `null` while the provider is being added. */
  saved: ModelProvider["apiKey"] | null;
  /** The API key field's error, already in the user's language. */
  error: string | undefined;
  /** The environment variable field's error, already in the user's language. */
  envError: string | undefined;
  locked: boolean;
  connected: boolean;
  t: Translate;
  onChange(next: KeyEdit): void;
  onEnvChange(value: string): void;
  onRevealApiKey(providerId: ModelProviderId): Promise<string | null>;
  onBlur(): void;
  onKeyDown(event: KeyboardEvent<HTMLInputElement>): void;
}

const FIRST_CONTROL = "input, button";
const COPIED_MS = 1600;

/**
 * Displays the saved local key (masked by default with on-demand reveal & copy, plus Replace / Clear actions),
 * or an input for adding/replacing a local key, followed by the optional environment variable fallback field.
 */
export function ApiKeyField({
  id,
  providerId,
  edit,
  apiKeyEnv,
  envPlaceholder,
  saved,
  error,
  envError,
  locked,
  connected,
  t,
  onChange,
  onEnvChange,
  onRevealApiKey,
  onBlur,
  onKeyDown,
}: ApiKeyFieldProps) {
  const hasSaved = saved?.set === true;
  // Whether the user asked to see what they type in input/replace mode.
  const [revealed, setRevealed] = useState(false);
  // Plaintext decrypted on demand for a saved key; always cleared on hide, edit mode switch, or provider switch.
  const [savedSecret, setSavedSecret] = useState<string | null>(null);
  const [revealing, setRevealing] = useState(false);
  const [copying, setCopying] = useState(false);
  const revealingSlow = useLasting(revealing);
  const copyingSlow = useLasting(copying);
  const [revealError, setRevealError] = useState<string | null>(null);
  const [copied, setCopied] = useState(false);
  const [controls, focusAfter] = useFocusAfter<HTMLDivElement>();
  const requestIdRef = useRef(0);
  const mountedRef = useRef(true);

  useEffect(() => {
    mountedRef.current = true;
    return () => {
      mountedRef.current = false;
      requestIdRef.current += 1;
    };
  }, []);

  const savedSet = saved?.set ?? false;
  const savedHint = saved?.hint ?? null;
  // biome-ignore lint/correctness/useExhaustiveDependencies: wipe any revealed secret and cancel stale reveals whenever target provider or key metadata changes.
  useEffect(() => {
    requestIdRef.current += 1;
    setRevealed(false);
    setSavedSecret(null);
    setRevealing(false);
    setCopying(false);
    setRevealError(null);
    setCopied(false);
  }, [providerId, savedSet, savedHint, edit.mode]);

  useEffect(() => {
    if (!copied) return;
    const timer = setTimeout(() => setCopied(false), COPIED_MS);
    return () => clearTimeout(timer);
  }, [copied]);

  const change = (next: KeyEdit): void => {
    requestIdRef.current += 1;
    setRevealed(false);
    setSavedSecret(null);
    setRevealError(null);
    onChange(next);
    focusAfter(FIRST_CONTROL);
  };
  const noteId = `${id}-note`;
  const envId = `${id}-env`;
  const envNoteId = `${id}-env-note`;
  const label = t("models.common.optional", { label: t("models.form.apiKey") });
  const envLabel = t("models.common.optional", { label: t("models.form.apiKeyEnv") });
  const envMatchesSaved = saved !== null && saved.envVar !== null && saved.envVar === apiKeyEnv.trim();

  const toggleSavedReveal = async (): Promise<void> => {
    if (savedSecret !== null) {
      requestIdRef.current += 1;
      setSavedSecret(null);
      setRevealError(null);
      return;
    }
    if (providerId === null || revealing || !connected) return;
    requestIdRef.current += 1;
    const token = requestIdRef.current;
    setRevealing(true);
    setRevealError(null);
    try {
      const secret = await onRevealApiKey(providerId);
      if (!mountedRef.current || requestIdRef.current !== token) return;
      setSavedSecret(secret);
      if (secret === null) setRevealError(t("models.key.revealFailed"));
    } catch {
      if (!mountedRef.current || requestIdRef.current !== token) return;
      setRevealError(t("models.key.revealFailed"));
    } finally {
      if (mountedRef.current && requestIdRef.current === token) setRevealing(false);
    }
  };

  const copySavedKey = async (): Promise<void> => {
    if (providerId === null || revealing || copying) return;
    setRevealError(null);
    requestIdRef.current += 1;
    const token = requestIdRef.current;
    let secret = savedSecret;
    if (secret === null) {
      if (!connected) return;
      setCopying(true);
      try {
        secret = await onRevealApiKey(providerId);
      } catch {
        if (mountedRef.current && requestIdRef.current === token) {
          setRevealError(t("models.key.revealFailed"));
        }
        return;
      } finally {
        if (mountedRef.current && requestIdRef.current === token) setCopying(false);
      }
      if (!mountedRef.current || requestIdRef.current !== token) return;
    }
    if (secret === null) {
      setRevealError(t("models.key.revealFailed"));
      return;
    }
    try {
      await navigator.clipboard.writeText(secret);
      if (mountedRef.current && requestIdRef.current === token) setCopied(true);
    } catch {
      if (mountedRef.current && requestIdRef.current === token) setRevealError(t("models.key.copyFailed"));
    }
  };

  const envField = (
    <Field data-invalid={envError !== undefined}>
      <div className="flex items-center justify-between gap-2">
        <FieldLabel htmlFor={envId}>{envLabel}</FieldLabel>
        {envMatchesSaved ? (
          saved.envSet ? (
            <Badge variant="success">{t("models.form.apiKeyEnvSet")}</Badge>
          ) : (
            <Badge variant="warning">
              <TriangleAlert aria-hidden="true" />
              {t("models.form.apiKeyEnvMissing")}
            </Badge>
          )
        ) : null}
      </div>
      <Input
        id={envId}
        data-models-focus={focusKey({ kind: "field", field: "apiKeyEnv" })}
        className="font-mono"
        value={apiKeyEnv}
        placeholder={envPlaceholder ?? t("models.form.apiKeyEnvPlaceholder")}
        readOnly={locked}
        autoCorrect="off"
        autoCapitalize="none"
        spellCheck={false}
        autoComplete="off"
        aria-invalid={envError !== undefined}
        aria-describedby={envError === undefined ? undefined : envNoteId}
        onChange={(event) => onEnvChange(event.target.value)}
        onBlur={onBlur}
        onKeyDown={onKeyDown}
      />
      <FieldNote id={envNoteId} error={envError} />
    </Field>
  );

  if (edit.mode === "clear") {
    return (
      <>
        <Field>
          <FieldLabel>{label}</FieldLabel>
          <div ref={controls} className="flex min-h-8 flex-wrap items-center gap-2">
            <span className="text-sm text-muted-foreground">{t("models.key.clearPending")}</span>
            <Button variant="ghost" size="sm" disabled={locked} onClick={() => change({ mode: "keep" })}>
              {t("models.key.undo")}
            </Button>
          </div>
        </Field>
        {envField}
      </>
    );
  }

  if (edit.mode === "keep") {
    const isRevealed = savedSecret !== null;
    const maskedValue = saved?.hint != null && saved.hint !== "" ? `••••••••••••${saved.hint}` : "••••••••••••••••";
    const toggleLabel = t(isRevealed ? "models.key.hide" : "models.key.show");
    const copyLabel = t(copied ? "models.key.copied" : "models.key.copy");
    const canDecrypt = connected && providerId !== null && saved?.unreadable !== true;
    return (
      <>
        <Field>
          <FieldLabel htmlFor={id}>{label}</FieldLabel>
          <div ref={controls} className="flex flex-wrap items-center gap-2">
            <InputGroup className="min-w-0 flex-1">
              <InputGroupInput
                id={id}
                type="text"
                readOnly
                className={isRevealed ? "font-mono select-text" : "font-mono text-muted-foreground"}
                value={isRevealed ? savedSecret : maskedValue}
                aria-label={label}
                autoCorrect="off"
                autoCapitalize="none"
                spellCheck={false}
              />
              <InputGroupAddon align="inline-end">
                <Tooltip>
                  <TooltipTrigger
                    render={
                      <InputGroupButton
                        size="icon-xs"
                        data-models-key-reveal=""
                        aria-label={toggleLabel}
                        aria-pressed={isRevealed}
                        disabled={revealing || copying || (!isRevealed && !canDecrypt)}
                        onClick={() => void toggleSavedReveal()}
                      />
                    }
                  >
                    {revealingSlow ? <Spinner /> : isRevealed ? <EyeOff /> : <Eye />}
                  </TooltipTrigger>
                  <TooltipContent>{toggleLabel}</TooltipContent>
                </Tooltip>
                <Tooltip>
                  <TooltipTrigger
                    render={
                      <InputGroupButton
                        size="icon-xs"
                        data-models-key-copy=""
                        aria-label={copyLabel}
                        disabled={revealing || copying || (!isRevealed && !canDecrypt)}
                        onClick={() => void copySavedKey()}
                      />
                    }
                  >
                    {copyingSlow ? <Spinner /> : copied ? <Check className="text-success" /> : <Copy />}
                  </TooltipTrigger>
                  <TooltipContent>{copyLabel}</TooltipContent>
                </Tooltip>
              </InputGroupAddon>
            </InputGroup>
            <Button variant="ghost" size="sm" disabled={locked} onClick={() => change({ mode: "replace", value: "" })}>
              {t("models.key.replace")}
            </Button>
            <Button variant="ghost" size="sm" disabled={locked} onClick={() => change({ mode: "clear" })}>
              {t("models.key.clear")}
            </Button>
          </div>
          {saved?.unreadable === true ? (
            <p role="alert" className="flex items-start gap-1 text-xs text-destructive">
              <TriangleAlert aria-hidden="true" className="mt-px size-3.5 shrink-0" />
              <span>{t("models.key.unreadable")}</span>
            </p>
          ) : revealError !== null ? (
            <p role="alert" className="flex items-start gap-1 text-xs text-destructive">
              <TriangleAlert aria-hidden="true" className="mt-px size-3.5 shrink-0" />
              <span>{revealError}</span>
            </p>
          ) : null}
        </Field>
        {envField}
      </>
    );
  }

  const shown = revealed && edit.value !== "";
  const toggleLabel = t(shown ? "models.key.hide" : "models.key.show");
  return (
    <>
      <Field data-invalid={error !== undefined}>
        <FieldLabel htmlFor={id}>{label}</FieldLabel>
        <div ref={controls} className="flex items-center gap-2">
          <InputGroup className="min-w-0 flex-1">
            <InputGroupInput
              id={id}
              data-models-focus={focusKey({ kind: "field", field: "apiKey" })}
              type={shown ? "text" : "password"}
              className="font-mono"
              value={edit.value}
              placeholder={hasSaved ? undefined : t("models.key.placeholder")}
              readOnly={locked}
              autoCorrect="off"
              autoCapitalize="none"
              spellCheck={false}
              autoComplete="off"
              aria-invalid={error !== undefined}
              aria-describedby={error === undefined ? undefined : noteId}
              onChange={(event) => {
                if (event.target.value === "") setRevealed(false);
                onChange({ mode: "replace", value: event.target.value });
              }}
              onBlur={onBlur}
              onKeyDown={onKeyDown}
            />
            <InputGroupAddon align="inline-end">
              <Tooltip>
                <TooltipTrigger
                  render={
                    <InputGroupButton
                      size="icon-xs"
                      aria-label={toggleLabel}
                      aria-pressed={shown}
                      disabled={edit.value === ""}
                      onClick={() => setRevealed(!shown)}
                    />
                  }
                >
                  {shown ? <EyeOff /> : <Eye />}
                </TooltipTrigger>
                <TooltipContent>{toggleLabel}</TooltipContent>
              </Tooltip>
            </InputGroupAddon>
          </InputGroup>
          {hasSaved ? (
            <Button variant="ghost" size="sm" disabled={locked} onClick={() => change({ mode: "keep" })}>
              {t("models.key.cancelReplace")}
            </Button>
          ) : null}
        </div>
        <FieldNote id={noteId} error={error} />
      </Field>
      {envField}
    </>
  );
}
