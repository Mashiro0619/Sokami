/** Immutable UTF-8 source. Continuation starts at the actual decoded boundary, never the requested byte count. */
export interface TextSource<Id extends string> {
  resourceId: Id;
  sizeBytes: number;
  inlineText?: string;
}

export type ReadTextPage<Id extends string> = (
  id: Id,
  offsetBytes: number,
  maxBytes: number,
) => Promise<{
  text: string;
  totalBytes: number;
  truncated: boolean;
} | null>;

export interface TextPreview {
  text: string;
  shownBytes: number;
  totalBytes: number;
}

const PAGE_BYTES = 512 * 1024;

/** A preview is one bounded request. For copy and editing, fail closed on a missing, shortened or inconsistent page. */
export async function readTextPages<Id extends string>(
  source: TextSource<Id>,
  read: ReadTextPage<Id>,
  previewBytes?: number,
): Promise<TextPreview | null> {
  const { resourceId, sizeBytes: totalBytes, inlineText } = source;
  const encoder = new TextEncoder();
  if (inlineText !== undefined) {
    const bytes = encoder.encode(inlineText);
    if (bytes.length === totalBytes) {
      if (previewBytes === undefined || totalBytes <= previewBytes)
        return { text: inlineText, shownBytes: totalBytes, totalBytes };
      const text = new TextDecoder("utf-8", { ignoreBOM: true }).decode(bytes.subarray(0, previewBytes), {
        stream: true,
      });
      return { text, shownBytes: encoder.encode(text).length, totalBytes };
    }
  }
  const parts: string[] = [];
  let shownBytes = 0;
  const maxBytes = previewBytes ?? PAGE_BYTES;
  while (shownBytes < totalBytes) {
    const page = await read(resourceId, shownBytes, maxBytes);
    if (!page || page.totalBytes !== totalBytes) return null;
    const length = encoder.encode(page.text).length;
    if (!length || length > maxBytes) return null;
    shownBytes += length;
    if (shownBytes > totalBytes || page.truncated !== shownBytes < totalBytes) return null;
    parts.push(page.text);
    if (previewBytes !== undefined) break;
  }
  return { text: parts.join(""), shownBytes, totalBytes };
}
