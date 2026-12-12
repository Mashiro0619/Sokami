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
import { Label } from "@sokami/ui-desktop/components/label";
import { RadioGroup, RadioGroupItem } from "@sokami/ui-desktop/components/radio-group";
import { useId, useState } from "react";
import type { ForkDecision, ForkWorkspace } from "../fork-workspaces.ts";

interface Props {
  readonly t: Translate;
  readonly useChoices: () => readonly ForkWorkspace[] | null;
  readonly onResolve: (decision: ForkDecision) => void;
}

export function ForkWorkspaceDialog({ t, useChoices, onResolve }: Props) {
  const choices = useChoices();
  if (!choices) return null;
  return <WorkspaceOptions t={t} choices={choices} onResolve={onResolve} />;
}

function WorkspaceOptions({
  t,
  choices,
  onResolve,
}: Pick<Props, "t" | "onResolve"> & { choices: readonly ForkWorkspace[] }) {
  const prefix = useId();
  const [value, setValue] = useState(choices[0]?.target);
  return (
    <Dialog
      open
      onOpenChange={(open) => {
        if (!open) onResolve(null);
      }}
    >
      <DialogContent className="sm:max-w-lg">
        <DialogHeader>
          <DialogTitle>{t("sessions.fork.title")}</DialogTitle>
          <DialogDescription>{t("sessions.fork.description")}</DialogDescription>
        </DialogHeader>
        <RadioGroup
          className="max-h-[45vh] gap-1 overflow-y-auto p-1"
          aria-label={t("sessions.fork.title")}
          value={value}
          onValueChange={(next) => {
            const target = choices.find((item) => item.target === next);
            if (target) setValue(target.target);
          }}
        >
          {choices.map((row) => (
            <Label
              key={row.target}
              htmlFor={prefix + row.target}
              className="flex min-w-0 cursor-pointer items-start gap-3 rounded-md px-3 py-2.5 hover:bg-muted has-[[data-checked]]:bg-muted"
            >
              <RadioGroupItem className="mt-0.5" id={prefix + row.target} value={row.target} />
              <span className="grid min-w-0 flex-1 gap-1 font-normal">
                <span className="break-all font-medium">
                  {row.branch ?? t("sessions.fork.project")}
                  {row.current ? (
                    <span className="ml-2 text-xs text-muted-foreground">{t("sessions.fork.current")}</span>
                  ) : null}
                </span>
                <span className="break-all font-mono text-xs text-muted-foreground">{row.path}</span>
                {row.sharedBy.length > 0 ? (
                  <span className="truncate text-xs text-muted-foreground" title={row.sharedBy.join("\n")}>
                    {t("sessions.fork.shared", { count: row.sharedBy.length, names: row.sharedBy.join(", ") })}
                  </span>
                ) : null}
              </span>
            </Label>
          ))}
        </RadioGroup>
        <DialogFooter>
          <Button variant="outline" onClick={() => onResolve(null)}>
            {t("sessions.fork.cancel")}
          </Button>
          <Button disabled={value === undefined} onClick={() => onResolve(value)}>
            {t("sessions.fork.confirm")}
          </Button>
        </DialogFooter>
      </DialogContent>
    </Dialog>
  );
}
