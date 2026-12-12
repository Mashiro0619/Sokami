import { useCallback, useState } from "react";

/** Dismiss the action immediately, but keep the last wording during the dialog's exit animation. */
export function useConfirmTarget<T>() {
  const [target, setTarget] = useState<T | null>(null);
  const [open, setOpen] = useState(false);
  const select = useCallback((next: T | null) => {
    if (next !== null) setTarget(next);
    setOpen(next !== null);
  }, []);
  return [open ? target : null, select, target] as const;
}
