// Registration order is preserved for contributed pages inside the Extensions group.
import type { Translate } from "@sokami/desktop-i18n";
import type { SlotEntryInfo } from "@sokami/desktop-slots";
import type {} from "./slots.ts";

const GROUPS = [
  {
    id: "general",
    labelKey: "settings.view.group.general",
    keys: ["appearance", "notifications", "shortcuts", "about"],
  },
  {
    id: "conversation",
    labelKey: "settings.view.group.conversation",
    keys: ["chat", "models", "prompts", "memory", "archived"],
  },
  { id: "workspace", labelKey: "settings.view.group.workspace", keys: ["workbench", "browser", "skills", "mcp"] },
  { id: "access", labelKey: "settings.view.group.access", keys: ["permissions", "computer-use", "remote"] },
  { id: "extensions", labelKey: "settings.view.group.extensions", keys: ["hooks", "plugins"] },
] as const;

type Page = SlotEntryInfo<"settings.page">;

const normalize = (text: string) => text.normalize("NFKC").trim().toLowerCase();
const tokens = (query: string) =>
  normalize(query)
    .split(/[\s+]+/u)
    .filter(Boolean);

export function settingsDirectory(pages: readonly Page[], t: Translate) {
  const remaining = new Map(pages.map((page) => [page.key, page]));
  return GROUPS.map((group) => {
    const items: Page[] = [];
    for (const key of group.keys) {
      const page = remaining.get(key);
      if (page) {
        items.push(page);
        remaining.delete(key);
      }
    }
    if (group.id === "extensions") items.push(...remaining.values());
    return { id: group.id, label: t(group.labelKey), items };
  }).filter((group) => group.items.length > 0);
}

export function searchSettings(groups: ReturnType<typeof settingsDirectory>, raw: string, t: Translate) {
  const query = normalize(raw);
  const terms = tokens(query);
  if (!terms.length) return [];
  return groups
    .flatMap((group) =>
      group.items.flatMap((page) => {
        const title = t(page.meta.title);
        const keywords = page.meta.keywords ? t(page.meta.keywords) : "";
        const fields = [title, page.key, keywords, group.label].map(normalize);
        if (!terms.every((term) => fields.some((field) => field.includes(term)))) return [];
        const score =
          fields[0] === query || fields[1] === query
            ? 0
            : terms.every((term) => fields[0]?.includes(term))
              ? 1
              : terms.every((term) => fields.slice(0, 3).some((f) => f.includes(term)))
                ? 2
                : 3;
        return [{ page, title, group: group.label, score }];
      }),
    )
    .sort((a, b) => a.score - b.score);
}

/** Only match translated headings and descriptions. Input values and editable secrets never enter the index. */
export function scoreSetting(raw: string, heading: string, group: string, description: string): number {
  const title = normalize(heading),
    parent = normalize(group),
    hint = normalize(description);
  const terms = tokens(raw);
  if (!terms.length || !title) return 0;
  if (normalize(raw) === title) return Number.MAX_SAFE_INTEGER;
  let score = 0;
  for (const term of terms) {
    if (title.includes(term)) score += 8;
    else if (parent.includes(term)) score += 3;
    else if (hint.includes(term)) score++;
  }
  return score;
}
