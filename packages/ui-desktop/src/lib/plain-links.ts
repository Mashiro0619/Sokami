// Which link addresses Markdown renders as clickable links, and the rehype plugin that turns every other link into plain text.

/** The part of a hast node the plugin reads and rewrites. */
export interface HastNode {
  type: string;
  tagName?: string;
  properties?: Record<string, unknown>;
  children?: HastNode[];
}

/** Whether the address is one the system browser is asked to open: `http:` and `https:` only. */
export function isWebUrl(href: string): boolean {
  if (!URL.canParse(href)) return false;
  const { protocol } = new URL(href);
  return protocol === "http:" || protocol === "https:";
}

/** Whether the address stays inside the message: the references and back-references of footnotes. */
export function isInPageLink(href: string): boolean {
  return href.startsWith("#");
}

function rewrite(node: HastNode): void {
  if (node.type === "element" && node.tagName === "a") {
    const href = node.properties?.href;
    if (typeof href !== "string" || !(isWebUrl(href) || isInPageLink(href))) {
      // Only the link's text stays; the address is kept where pointing at the text shows it.
      node.tagName = "span";
      node.properties = typeof href === "string" && href !== "" ? { title: href } : {};
    }
  }
  for (const child of node.children ?? []) rewrite(child);
}

/**
 * A rehype plugin, placed before sanitizing: links that are neither web addresses nor in-page references
 * become a `span` with the address as its `title`. Left alone, the later steps replace some of them
 * (`file:`, custom protocols) by a notice in English and let others (`mailto:`) through as links.
 */
export function plainLinks(): (tree: HastNode) => void {
  return rewrite;
}
