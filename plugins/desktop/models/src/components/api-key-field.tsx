// The API key of the connection form: typed in, saved and hidden, about to be replaced, or about to be cleared.

import type { Translate } from "@sokami/desktop-i18n";
import type { ModelProvider } from "@sokami/host-models/protocol";
import { Button } from "@sokami/ui-desktop/components/button";
import { Field, FieldLabel } from "@sokami/ui-desktop/components/field";
import {
  InputGroup,
  InputGroupAddon,
  InputGroupButton,
  InputGroupInput,
} from "@sokami/ui-desktop/components/input-group";
import { Tooltip, TooltipContent, TooltipTrigger } from "@sokami/ui-desktop/components/tooltip";
import { Eye, EyeOff } from "lucide-react";
import { type KeyboardEvent, useState } from "react";
import type { KeyEdit } from "../form.ts";
import { focusKey } from "../view-store.ts";
import { FieldNote } from "./field-note.tsx";
import { useFocusAfter } from "./use-focus-after.ts";

export interface ApiKeyFieldProps {
  /** The `id` of the input. */
  id: string;
  edit: KeyEdit;
  /** What is saved; `null` while the provider is being added. */
  saved: ModelProvider["apiKey"] | null;
  /** The field's error, already in the user's language. */
  error: string | undefined;
  /** The form cannot be changed now. */
  locked: boolean;
  t: Translate;
  onChange(edit: KeyEdit): void;
  onBlur(): void;
  onKeyDown(event: KeyboardEvent<HTMLInputElement>): void;
}

/** The first control of the field: where the focus goes after a button of the field replaced what it shows. */
const FIRST_CONTROL = "input, button";

/** The plain text exists only in the input: a saved key is never read back. */
export function ApiKeyField({ id, edit, saved, error, locked, t, onChange, onBlur, onKeyDown }: ApiKeyFieldProps) {
  const hasSaved = saved?.set === true;
  // Whether the user asked to see what they type. An empty input is hidden again.
  const [revealed, setRevealed] = useState(false);
  const [controls, focusAfter] = useFocusAfter<HTMLDivElement>();
  const change = (next: KeyEdit): void => {
    onChange(next);
    focusAfter(FIRST_CONTROL);
  };
  const noteId = `${id}-note`;
  const label = t("models.common.optional", { label: t("models.form.apiKey") });

  if (edit.mode !== "replace") {
    const text =
      edit.mode === "clear"
        ? t("models.key.clearPending")
        : saved?.hint != null && saved.hint !== ""
          ? t("models.key.setWithHint", { hint: saved.hint })
          : t("models.key.set");
    return (
      <Field>
        <FieldLabel>{label}</FieldLabel>
        <div ref={controls} className="flex min-h-8 flex-wrap items-center gap-2">
          <span className="text-sm text-muted-foreground">{text}</span>
          {edit.mode === "clear" ? (
            <Button variant="ghost" size="sm" disabled={locked} onClick={() => change({ mode: "keep" })}>
              {t("models.key.undo")}
            </Button>
          ) : (
            <>
              <Button
                variant="ghost"
                size="sm"
                disabled={locked}
                onClick={() => change({ mode: "replace", value: "" })}
              >
                {t("models.key.replace")}
              </Button>
              <Button variant="ghost" size="sm" disabled={locked} onClick={() => change({ mode: "clear" })}>
                {t("models.key.clear")}
              </Button>
            </>
          )}
        </div>
      </Field>
    );
  }

  const shown = revealed && edit.value !== "";
  const toggleLabel = t(shown ? "models.key.hide" : "models.key.show");
  return (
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
            spellCheck={false}
            autoComplete="off"
            aria-invalid={error !== undefined}
            aria-describedby={noteId}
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
      <FieldNote
        id={noteId}
        error={error}
        description={t(hasSaved ? "models.key.replaceDescription" : "models.key.description")}
      />
    </Field>
  );
}
