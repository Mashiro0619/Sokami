// Modal dialog for editing a session's tags.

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
import { Input } from "@sokami/ui-desktop/components/input";
import { useState } from "react";

export interface TagsDialogProps {
  readonly initialTags: readonly string[];
  readonly connected: boolean;
  readonly t: Translate;
  onSave(tags: string[]): Promise<void>;
  onClose(): void;
}

const MAX_TAG_LENGTH = 32;

export function TagsDialog({ initialTags, connected, t, onSave, onClose }: TagsDialogProps) {
  const [draft, setDraft] = useState(() => initialTags.join(", "));
  const [saving, setSaving] = useState(false);
  const [error, setError] = useState<string | null>(null);

  const handleSave = async (): Promise<void> => {
    const parsed = [
      ...new Set(
        draft
          .split(/[,，\s]+/)
          .map((item) => item.replace(/^#+/, "").trim())
          .filter((item) => item.length > 0)
          .slice(0, 20),
      ),
    ];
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
      <DialogContent>
        <DialogHeader>
          <DialogTitle>{t("sessions.tags.title")}</DialogTitle>
          <DialogDescription>{t("sessions.tags.description")}</DialogDescription>
        </DialogHeader>
        <div className="flex flex-col gap-1.5">
          <Input
            autoFocus
            value={draft}
            aria-invalid={error !== null}
            onChange={(e) => {
              setDraft(e.target.value);
              if (error !== null) setError(null);
            }}
            placeholder={t("sessions.tags.placeholder")}
            onKeyDown={(e) => {
              if (e.key === "Enter" && !e.nativeEvent.isComposing) {
                e.preventDefault();
                void handleSave();
              }
            }}
          />
          {error !== null ? <p className="text-xs text-destructive">{error}</p> : null}
        </div>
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
