// The boundary of a forked session: a shadcn Marker separator between copied turns and new ones.

import type { Translate } from "@sokami/desktop-i18n";
import { Button } from "@sokami/ui-desktop/components/button";
import { Marker, MarkerContent, MarkerIcon } from "@sokami/ui-desktop/components/marker";
import { GitFork } from "lucide-react";

export interface ForkBoundaryProps {
  /** The title of the session it was forked from; `null` when that session is not in the list any more. */
  title: string | null;
  t: Translate;
  onOpen(): void;
}

/** One row that does not wrap: the title is what gets cut. */
export function ForkBoundary({ title, t, onOpen }: ForkBoundaryProps) {
  return (
    <Marker variant="separator" className="min-w-0 shrink-0">
      <MarkerIcon>
        <GitFork />
      </MarkerIcon>
      <MarkerContent className="flex min-w-0 shrink items-center gap-1">
        <span className="min-w-0 truncate">
          {title === null ? t("conversation.fork.originGone") : t("conversation.fork.origin", { title })}
        </span>
        {title === null ? null : (
          <Button variant="link" size="xs" className="shrink-0 px-1" onClick={onOpen}>
            {t("conversation.fork.openOrigin")}
          </Button>
        )}
      </MarkerContent>
    </Marker>
  );
}
