import type {} from "@sokami/desktop-conversation";
import type { SlotComponentProps } from "@sokami/desktop-slots";
import { Button } from "@sokami/ui-desktop/components/button";
import { ShieldAlert } from "lucide-react";
import type { PermissionsStore } from "../store.ts";

type StartAttentionProps = SlotComponentProps<
  "conversation.new.attention",
  // biome-ignore lint/complexity/noBannedTypes: this entry has no child slots
  {},
  PermissionsStore
>;

/** Navigate to the owning chat. Every decision still goes through the actual prompt there. */
export function StartAttention({ useStore, t, onOpenSession }: StartAttentionProps) {
  const approvals = useStore((state) => state.approvals);
  const clarifications = useStore((state) => state.clarifications);
  const plans = useStore((state) => state.plans);
  const first = approvals[0] ?? clarifications[0] ?? plans[0];
  if (!first) return null;
  return (
    <Button variant="outline" size="sm" onClick={() => onOpenSession(first.sessionId)}>
      <ShieldAlert className="text-warning" aria-hidden="true" />
      {t("permissions.pending.open", { count: approvals.length + clarifications.length + plans.length })}
    </Button>
  );
}
