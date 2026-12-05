// Modal dialog for editing a session's tags with auto-focus and quick toggle pills for existing tags.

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
import { Field, FieldError } from "@sokami/ui-desktop/components/field";
import { Input } from "@sokami/ui-desktop/components/input";
import { Toggle } from "@sokami/ui-desktop/components/toggle";
import { useMemo, useRef, useState } from "react";

export interface TagsDialogProps {
  readonly initialTags: readonly string[];
  /** Existing tags across sessions offered as one-click toggles. */
  readonly suggestedTags?: readonly string[];
  readonly connected: boolean;
  readonly t: Translate;
  onSave(tags: string[]): Promise<void>;
  onClose(): void;
}

const MAX_TAG_LENGTH = 32;
const MAX_TAGS = 20;

function normalizeTagToken(item: string): string {
  return item.replace(/^#+/, "").trim();
}

function parseDraftTags(raw: string): string[] {
  return [
    ...new Set(
      raw
        .split(/[,，\s]+/)
        .map(normalizeTagToken)
        .filter((item) => item.length > 0),
    ),
  ];
}

export function TagsDialog({ initialTags, suggestedTags = [], connected, t, onSave, onClose }: TagsDialogProps) {
  const [draft, setDraft] = useState(() => initialTags.join(", "));
  const [saving, setSaving] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const inputRef = useRef<HTMLInputElement>(null);

  const selectedTags = useMemo(() => parseDraftTags(draft), [draft]);
  const selectedSet = useMemo(() => new Set(selectedTags), [selectedTags]);
  const atLimit = selectedTags.length >= MAX_TAGS;

  const toggleSuggested = (tag: string): void => {
    const normalized = normalizeTagToken(tag);
    if (normalized === "") return;
    const isSelected = selectedSet.has(normalized);
    if (!isSelected && selectedTags.length >= MAX_TAGS) {
      setError(t("sessions.tags.tooMany", { max: MAX_TAGS }));
      return;
    }
    const next = isSelected ? selectedTags.filter((item) => item !== normalized) : [...selectedTags, normalized];
    setDraft(next.join(", "));
    if (error !== null) setError(null);
    inputRef.current?.focus();
  };

  const handleSave = async (): Promise<void> => {
    if (!connected || saving) return;
    const parsed = parseDraftTags(draft);
    if (parsed.length > MAX_TAGS) {
      setError(t("sessions.tags.tooMany", { max: MAX_TAGS }));
      return;
    }
    if (parsed.some((tag) => tag.length > MAX_TAG_LENGTH)) {
      setError(t("sessions.tags.tooLong"));
      return;
    }
    setError(null);
    setSaving(true);
    try {
      await onSave(parsed);
      onClose();
    } catch {
      // Caller surfaces the error toast; keep the dialog open so the user can adjust tags.
    } finally {
      setSaving(false);
    }
  };

  return (
    <Dialog
      open
      onOpenChange={(open) => {
        if (!open) onClose();
      }}
    >
      <DialogContent initialFocus={() => inputRef.current} className="sm:max-w-md">
        <DialogHeader>
          <DialogTitle>{t("sessions.tags.title")}</DialogTitle>
          <DialogDescription>{t("sessions.tags.description")}</DialogDescription>
        </DialogHeader>
        <Field data-invalid={error !== null}>
          <Input
            ref={inputRef}
            value={draft}
            aria-label={t("sessions.tags.title")}
            aria-invalid={error !== null}
            onChange={(e) => {
              setDraft(e.target.value);
              if (error !== null) setError(null);
            }}
            placeholder={t("sessions.tags.placeholder")}
            onKeyDown={(e) => {
              if (e.nativeEvent.isComposing || e.keyCode === 229) return;
              if (e.key === "Enter") {
                e.preventDefault();
                void handleSave();
              }
            }}
          />
          {error !== null ? <FieldError>{error}</FieldError> : null}
        </Field>
        {suggestedTags.length > 0 ? (
          <div className="flex flex-col gap-1.5">
            <span className="text-xs text-muted-foreground">{t("sessions.tags.existing")}</span>
            <div className="flex flex-wrap gap-1.5">
              {suggestedTags.map((tag) => {
                const normalized = normalizeTagToken(tag);
                const pressed = selectedSet.has(normalized);
                return (
                  <Toggle
                    key={tag}
                    size="xs"
                    variant="outline"
                    disabled={saving || (!pressed && atLimit)}
                    pressed={pressed}
                    onPressedChange={() => toggleSuggested(tag)}
                    className="rounded-md px-2 text-xs font-normal"
                  >
                    #{normalized || tag}
                  </Toggle>
                );
              })}
            </div>
          </div>
        ) : null}
        <DialogFooter>
          <Button type="button" variant="outline" onClick={onClose}>
            {t("sessions.tags.cancel")}
          </Button>
          <Button type="button" disabled={!connected || saving} onClick={() => void handleSave()}>
            {t("sessions.tags.save")}
          </Button>
        </DialogFooter>
      </DialogContent>
    </Dialog>
  );
}
