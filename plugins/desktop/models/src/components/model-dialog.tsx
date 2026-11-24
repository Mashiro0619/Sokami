// The dialog for adding a model by hand, and the one for editing a model.

import type { Translate } from "@sokami/desktop-i18n";
import { Button } from "@sokami/ui-desktop/components/button";
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogTitle,
} from "@sokami/ui-desktop/components/dialog";
import { Field, FieldDescription, FieldLabel, FieldTitle } from "@sokami/ui-desktop/components/field";
import { Input } from "@sokami/ui-desktop/components/input";
import { ToggleGroup, ToggleGroupItem } from "@sokami/ui-desktop/components/toggle-group";
import { type KeyboardEvent, useId } from "react";
import type { PageHandlers } from "../entries.ts";
import { LIMITS } from "../form.ts";
import { formatCapacity, REASONING_LEVELS } from "../format.ts";
import { type ModelForm, type ModelFormField, modelFormDirty, parseTokens } from "../model-form.ts";
import { focusKey, type ModelDialog } from "../view-store.ts";
import { FieldNote } from "./field-note.tsx";
import { NoticeAlert } from "./notice.tsx";
import { RequestButton } from "./request-button.tsx";

export interface ModelDialogViewProps {
  dialog: ModelDialog;
  connected: boolean;
  t: Translate;
  handlers: PageHandlers;
}

/** Mounted for one opening. What is typed lives in the view store, so a failed request loses nothing. */
export function ModelDialogView({ dialog, connected, t, handlers }: ModelDialogViewProps) {
  const { base, form, errors, busy } = dialog;
  const id = useId();
  const adding = base === null;
  const removed = dialog.failure?.kind === "removed";
  const locked = busy || removed;
  const touched = adding ? form.modelId !== "" || form.name !== "" : modelFormDirty(form, base);
  const reason = connected ? null : t("models.common.disconnected");

  const edit = (patch: Partial<ModelForm>): void => handlers.onEditModelForm({ ...form, ...patch });
  const submit = (): void => {
    if (!locked && connected && (adding || touched)) handlers.onSubmitModel();
  };
  const onEnter = (event: KeyboardEvent<HTMLInputElement>): void => {
    // While the input method composes, Enter belongs to it.
    if (event.key !== "Enter" || event.nativeEvent.isComposing) return;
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
    "aria-describedby": `${id}-${field}-note`,
    readOnly: locked,
    onKeyDown: onEnter,
  });
  const capacity = (field: "contextWindow" | "maxOutputTokens", label: string) => {
    const tokens = parseTokens(form[field]);
    return (
      <Field data-invalid={errors[field] !== undefined}>
        <FieldLabel htmlFor={`${id}-${field}`}>{label}</FieldLabel>
        <div className="flex items-center gap-2">
          <Input
            {...fieldProps(field)}
            className="max-w-40"
            inputMode="numeric"
            value={form[field]}
            // Digits only: everything else typed or pasted is dropped.
            onChange={(event) => edit({ [field]: event.target.value.replace(/[^0-9]/g, "") })}
          />
          {tokens === undefined ? null : (
            <span className="text-xs text-muted-foreground">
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
      open
      onOpenChange={(open, details) => {
        if (open || busy) return;
        // A click beside the dialog does not throw away what was typed.
        if (details.reason === "outside-press" && touched) return;
        handlers.onCloseDialog();
      }}
    >
      {/* Where the focus goes afterwards is the page's: the dialog is gone the moment it closes. */}
      <DialogContent finalFocus={false} className="flex max-h-[calc(100dvh-2rem)] flex-col sm:max-w-130">
        <DialogHeader>
          <DialogTitle className="font-normal">
            {t(adding ? "models.modelForm.addTitle" : "models.modelForm.editTitle")}
          </DialogTitle>
          <DialogDescription className={adding ? "text-xs" : "sr-only"}>
            {adding ? t("models.modelForm.addNote") : base.name}
          </DialogDescription>
        </DialogHeader>

        {/* Only the fields scroll in a short window: the notices and the buttons stay in view. The padding keeps
            the focus rings from being cut off. */}
        <div className="-mx-1 flex min-h-24 flex-1 flex-col gap-5 overflow-y-auto px-1 py-0.5">
          <Field data-invalid={errors.modelId !== undefined}>
            <FieldLabel htmlFor={`${id}-modelId`}>{t("models.modelForm.modelId")}</FieldLabel>
            <Input
              {...fieldProps("modelId")}
              className="font-mono"
              value={form.modelId}
              maxLength={LIMITS.modelIdMaxLength * 2}
              spellCheck={false}
              onChange={(event) => edit({ modelId: event.target.value })}
            />
            <FieldNote
              id={`${id}-modelId-note`}
              error={errorOf("modelId")}
              description={t("models.modelForm.modelIdDescription")}
            />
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
          {adding ? null : (
            <>
              {capacity("contextWindow", t("models.modelForm.contextWindow"))}
              {capacity("maxOutputTokens", t("models.modelForm.maxOutput"))}
              <Field>
                <FieldTitle id={`${id}-levels`} className="font-normal">
                  {t("models.modelForm.reasoningLevels")}
                </FieldTitle>
                <ToggleGroup
                  multiple
                  variant="outline"
                  spacing={0}
                  className="w-fit"
                  aria-labelledby={`${id}-levels`}
                  aria-describedby={`${id}-levels-note`}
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
                <FieldDescription id={`${id}-levels-note`} className="text-xs">
                  {t("models.modelForm.reasoningDescription")}
                </FieldDescription>
              </Field>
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
            <RequestButton reason={reason} busy={busy} disabled={!adding && !touched} onClick={submit}>
              {t(adding ? "models.modelForm.add" : "models.common.save")}
            </RequestButton>
          )}
        </DialogFooter>
      </DialogContent>
    </Dialog>
  );
}
