// A "copy" button: after a successful write it shows a check mark for two seconds.

import { Button } from "@sokami/ui-desktop/components/button";
import { Tooltip, TooltipContent, TooltipTrigger } from "@sokami/ui-desktop/components/tooltip";
import { Check, Copy } from "lucide-react";
import { useEffect, useState } from "react";

const COPIED_FEEDBACK_MS = 2000;

export interface CopyButtonProps {
  label: string;
  /** `text`: the label stands next to the icon. `icon`: the label is the button's name and its tooltip. */
  variant: "icon" | "text";
  disabled?: boolean;
  /** Writes to the clipboard; `false` when it failed, which the user is told elsewhere. */
  onCopy(): Promise<boolean>;
}

/** Keeps the check mark as its own state: it is nobody else's business. */
export function CopyButton({ label, variant, disabled = false, onCopy }: CopyButtonProps) {
  const [copied, setCopied] = useState(false);
  // The timer belongs to the browser, not to React state: cleared when the flag flips or on unmount.
  useEffect(() => {
    if (!copied) return;
    const timer = setTimeout(() => setCopied(false), COPIED_FEEDBACK_MS);
    return () => clearTimeout(timer);
  }, [copied]);

  const copy = (): void => {
    void onCopy().then((written) => {
      if (written) setCopied(true);
    });
  };
  const icon = copied ? <Check /> : <Copy />;
  if (variant === "text") {
    return (
      <Button variant="ghost" size="xs" disabled={disabled} onClick={copy}>
        {icon}
        {label}
      </Button>
    );
  }
  return (
    <Tooltip>
      <TooltipTrigger
        render={<Button variant="ghost" size="icon-xs" aria-label={label} disabled={disabled} />}
        onClick={copy}
      >
        {icon}
      </TooltipTrigger>
      <TooltipContent>{label}</TooltipContent>
    </Tooltip>
  );
}
