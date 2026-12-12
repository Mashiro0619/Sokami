import { type ReadTextPage, readTextPages, type TextPreview, type TextSource } from "@sokami/ui-desktop/lib/text-pages";
import { useEffect, useState } from "react";

/** Keep just the visible preview and ignore late reads when changing sources. */
export function useTextPreview<Id extends string>(
  source: TextSource<Id> | undefined,
  read: ReadTextPage<Id>,
  previewBytes: number,
): TextPreview | "loading" | "error" {
  const [loaded, setLoaded] = useState<{ id: Id; result: TextPreview | null }>();
  const id = source?.resourceId;
  const size = source?.sizeBytes;
  const inline = source?.inlineText;
  useEffect(() => {
    if (id === undefined || size === undefined) {
      setLoaded(undefined);
      return;
    }
    let current = true;
    void readTextPages(
      { resourceId: id, sizeBytes: size, ...(inline === undefined ? {} : { inlineText: inline }) },
      read,
      previewBytes,
    ).then((result) => {
      if (current) setLoaded({ id, result });
    });
    return () => {
      current = false;
    };
  }, [id, size, inline, read, previewBytes]);
  return loaded && loaded.id === id ? (loaded.result ?? "error") : "loading";
}
