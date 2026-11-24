// The boundary of a forked session: one row between the turns it copied and its own, with the way back to its source.

import type { Translate } from "@sokami/desktop-i18n";
import { Button } from "@sokami/ui-desktop/components/button";

export interface ForkBoundaryProps {
  /** The title of the session it was forked from; `null` when that session is not in the list any more. */
  title: string | null;
  t: Translate;
  onOpen(): void;
}

/** One row that does not wrap: the title is what gets cut. */
export function ForkBoundary({ title, t, onOpen }: ForkBoundaryProps) {
  return (
    <div className="flex w-full min-w-0 shrink-0 items-center gap-2 text-xs text-muted-foreground">
      <span aria-hidden="true" className="h-px min-w-4 flex-1 bg-border" />
      <span className="min-w-0 truncate">
        {title === null ? t("conversation.fork.originGone") : t("conversation.fork.origin", { title })}
      </span>
      {title === null ? null : (
        <Button variant="link" size="xs" className="shrink-0 px-1" onClick={onOpen}>
          {t("conversation.fork.openOrigin")}
        </Button>
      )}
      <span aria-hidden="true" className="h-px min-w-4 flex-1 bg-border" />
    </div>
  );
}
