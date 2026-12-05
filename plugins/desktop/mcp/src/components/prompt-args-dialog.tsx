// In-app shadcn Dialog for collecting MCP Prompt arguments safely in sandboxed Electron renderer (no `window.prompt()`).

import type { Translate } from "@sokami/desktop-i18n";
import type { Target } from "@sokami/desktop-sessions";
import type { SourceHook } from "@sokami/desktop-slots";
import type { McpPromptInfo } from "@sokami/host-mcp/protocol";
import { Badge } from "@sokami/ui-desktop/components/badge";
import { Button } from "@sokami/ui-desktop/components/button";
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogTitle,
} from "@sokami/ui-desktop/components/dialog";
import { Field, FieldDescription, FieldLabel } from "@sokami/ui-desktop/components/field";
import { Input } from "@sokami/ui-desktop/components/input";
import { useEffect, useState } from "react";

export interface PendingPromptArgs {
  readonly prompt: McpPromptInfo;
  readonly commandName: string;
  readonly target: Target;
}

export interface PromptArgsDialogProps {
  readonly t: Translate;
  readonly usePending: SourceHook<PendingPromptArgs | null>;
  onSubmit(pending: PendingPromptArgs, args: Record<string, string>): Promise<void>;
  onClose(): void;
}

export function PromptArgsDialog({ t, usePending, onSubmit, onClose }: PromptArgsDialogProps) {
  const pending = usePending();
  const [renderedPending, setRenderedPending] = useState<PendingPromptArgs | null>(pending);
  const [values, setValues] = useState<Record<string, string>>({});
  const [submitting, setSubmitting] = useState(false);

  useEffect(() => {
    if (pending === null) return;
    setRenderedPending(pending);
    const init: Record<string, string> = {};
    for (const arg of pending.prompt.arguments ?? []) {
      init[arg.name] = "";
    }
    setValues(init);
    setSubmitting(false);
  }, [pending]);

  const active = pending ?? renderedPending;
  if (active === null) return null;

  const argsDef = active.prompt.arguments ?? [];
  const missingRequired = argsDef.some((arg) => arg.required === true && (values[arg.name] ?? "").trim() === "");

  const handleSubmit = async (): Promise<void> => {
    if (pending === null || submitting || missingRequired) return;
    const filled: Record<string, string> = {};
    for (const arg of argsDef) {
      const raw = values[arg.name] ?? "";
      if (raw !== "" || arg.required === true) {
        filled[arg.name] = raw;
      }
    }
    setSubmitting(true);
    try {
      await onSubmit(pending, filled);
      onClose();
    } catch {
      // Caller already displays an error toast; keep the dialog open so the user can retry or cancel.
    } finally {
      setSubmitting(false);
    }
  };

  return (
    <Dialog
      open={pending !== null}
      onOpenChange={(open) => {
        if (!open && !submitting) onClose();
      }}
      onOpenChangeComplete={(open) => {
        if (!open) setRenderedPending(null);
      }}
    >
      <DialogContent className="sm:max-w-md">
        <DialogHeader>
          <DialogTitle>{t("mcp.promptDialog.title")}</DialogTitle>
          <DialogDescription>{t("mcp.promptDialog.description", { name: active.commandName })}</DialogDescription>
        </DialogHeader>

        <div className="flex flex-col gap-3">
          {argsDef.map((arg, index) => {
            const inputId = `mcp-prompt-arg-${index}-${arg.name}`;
            return (
              <Field key={arg.name}>
                <FieldLabel htmlFor={inputId} className="font-mono text-xs">
                  <span>{arg.name}</span>
                  <Badge variant={arg.required === true ? "default" : "outline"}>
                    {arg.required === true ? t("mcp.promptDialog.required") : t("mcp.promptDialog.optional")}
                  </Badge>
                </FieldLabel>
                {arg.description !== undefined && arg.description !== "" ? (
                  <FieldDescription className="text-xs">{arg.description}</FieldDescription>
                ) : null}
                <Input
                  id={inputId}
                  autoFocus={index === 0}
                  value={values[arg.name] ?? ""}
                  disabled={submitting}
                  placeholder={t("mcp.promptDialog.placeholder", { name: arg.name })}
                  onChange={(e) => setValues((prev) => ({ ...prev, [arg.name]: e.target.value }))}
                  onKeyDown={(e) => {
                    if (e.key === "Enter" && !e.nativeEvent.isComposing && e.keyCode !== 229) {
                      e.preventDefault();
                      void handleSubmit();
                    }
                  }}
                />
              </Field>
            );
          })}
        </div>

        <DialogFooter>
          <Button type="button" variant="outline" disabled={submitting} onClick={onClose}>
            {t("mcp.promptDialog.cancel")}
          </Button>
          <Button type="button" disabled={submitting || missingRequired} onClick={() => void handleSubmit()}>
            {submitting ? t("mcp.promptDialog.loading") : t("mcp.promptDialog.submit")}
          </Button>
        </DialogFooter>
      </DialogContent>
    </Dialog>
  );
}
