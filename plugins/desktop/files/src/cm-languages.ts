// Modular CodeMirror 6 language loader and zero-remount CSS-variable theme matching Sokami design tokens.

import type { Extension } from "@codemirror/state";
import { EditorView } from "@codemirror/view";

/** Maps file path extension to a fence language hint for code quotes. */
export function fenceLanguageForPath(relPath: string): string {
  const ext = relPath.slice(relPath.lastIndexOf(".") + 1).toLowerCase();
  const map: Record<string, string> = {
    ts: "ts",
    mts: "ts",
    cts: "ts",
    tsx: "tsx",
    js: "js",
    mjs: "js",
    cjs: "js",
    jsx: "jsx",
    json: "json",
    jsonc: "json",
    css: "css",
    scss: "css",
    html: "html",
    htm: "html",
    md: "markdown",
    mdx: "markdown",
    py: "python",
    rs: "rust",
    go: "go",
    sh: "bash",
    ps1: "powershell",
    yml: "yaml",
    yaml: "yaml",
    toml: "toml",
    sql: "sql",
  };
  return map[ext] ?? "";
}

type LanguageKey = "ts" | "tsx" | "js" | "jsx" | "json" | "md" | "css" | "html" | "py" | "rs";

const resolvedLanguages = new Map<LanguageKey, Extension>();
const inFlightLanguages = new Map<LanguageKey, Promise<Extension>>();

function languageKeyForPath(relPath: string): LanguageKey | null {
  const dot = relPath.lastIndexOf(".");
  if (dot <= 0) return null;
  const ext = relPath.slice(dot + 1).toLowerCase();
  switch (ext) {
    case "ts":
    case "mts":
    case "cts":
      return "ts";
    case "tsx":
      return "tsx";
    case "js":
    case "mjs":
    case "cjs":
      return "js";
    case "jsx":
      return "jsx";
    case "json":
    case "jsonc":
      return "json";
    case "md":
    case "mdx":
      return "md";
    case "css":
    case "scss":
      return "css";
    case "html":
    case "htm":
    case "svg":
    case "xml":
      return "html";
    case "py":
      return "py";
    case "rs":
      return "rs";
    default:
      return null;
  }
}

async function importLanguage(key: LanguageKey): Promise<Extension> {
  switch (key) {
    case "ts": {
      const { javascript } = await import("@codemirror/lang-javascript");
      return javascript({ typescript: true, jsx: false });
    }
    case "tsx": {
      const { javascript } = await import("@codemirror/lang-javascript");
      return javascript({ typescript: true, jsx: true });
    }
    case "js": {
      const { javascript } = await import("@codemirror/lang-javascript");
      return javascript({ typescript: false, jsx: false });
    }
    case "jsx": {
      const { javascript } = await import("@codemirror/lang-javascript");
      return javascript({ typescript: false, jsx: true });
    }
    case "json": {
      const { json } = await import("@codemirror/lang-json");
      return json();
    }
    case "md": {
      const { markdown } = await import("@codemirror/lang-markdown");
      return markdown();
    }
    case "css": {
      const { css } = await import("@codemirror/lang-css");
      return css();
    }
    case "html": {
      const { html } = await import("@codemirror/lang-html");
      return html();
    }
    case "py": {
      const { python } = await import("@codemirror/lang-python");
      return python();
    }
    case "rs": {
      const { rust } = await import("@codemirror/lang-rust");
      return rust();
    }
  }
}

/**
 * Synchronously returns a cached CodeMirror 6 language extension when already loaded (or `[]` for plain-text extensions).
 * Returns `undefined` only when the dynamic language module has not been loaded yet.
 */
export function getCachedLanguageExtension(relPath: string): Extension | undefined {
  const key = languageKeyForPath(relPath);
  if (key === null) return [];
  return resolvedLanguages.get(key);
}

/** Dynamically loads and caches the matching CodeMirror 6 language support extension (no `@codemirror/language-data` bloat). */
export async function loadLanguageExtension(relPath: string): Promise<Extension> {
  const key = languageKeyForPath(relPath);
  if (key === null) return [];
  const cached = resolvedLanguages.get(key);
  if (cached !== undefined) return cached;
  let pending = inFlightLanguages.get(key);
  if (pending === undefined) {
    pending = importLanguage(key)
      .then((ext) => {
        resolvedLanguages.set(key, ext);
        return ext;
      })
      .finally(() => {
        inFlightLanguages.delete(key);
      });
    inFlightLanguages.set(key, pending);
  }
  return pending;
}

/**
 * Semantic CSS-variable CodeMirror 6 theme.
 * Because every color references `:root` / `.dark` CSS variables, toggling Light <-> Dark updates instantly
 * with ZERO editor unmount, preserving cursor, scroll, undo history, and unsaved edits.
 */
export const sokamiCodeMirrorTheme: Extension = EditorView.theme({
  "&": {
    height: "100%",
    backgroundColor: "var(--background)",
    color: "var(--foreground)",
    fontSize: "13px",
    fontFamily: "var(--font-mono)",
  },
  "&.cm-focused": {
    outline: "none",
  },
  ".cm-scroller": {
    overflow: "auto",
    fontFamily: "var(--font-mono)",
    lineHeight: "1.6",
  },
  ".cm-content": {
    padding: "8px 0",
    caretColor: "var(--foreground)",
  },
  ".cm-cursor, .cm-dropCursor": {
    borderLeftColor: "var(--foreground)",
  },
  ".cm-selectionBackground, &.cm-focused .cm-selectionBackground, ::selection": {
    backgroundColor: "var(--diff-select-bg)",
  },
  ".cm-activeLine": {
    backgroundColor: "color-mix(in srgb, var(--muted) 45%, transparent)",
  },
  ".cm-gutters": {
    backgroundColor: "var(--background)",
    color: "var(--muted-foreground)",
    borderRight: "1px solid var(--border)",
    userSelect: "none",
  },
  ".cm-activeLineGutter": {
    backgroundColor: "color-mix(in srgb, var(--muted) 65%, transparent)",
    color: "var(--foreground)",
  },
  ".cm-lineNumbers .cm-gutterElement": {
    padding: "0 8px 0 12px",
    minWidth: "36px",
    fontSize: "11.5px",
  },
  ".cm-foldGutter .cm-gutterElement": {
    padding: "0 4px",
  },
  ".cm-matchingBracket, .cm-nonmatchingBracket": {
    backgroundColor: "color-mix(in srgb, var(--accent) 85%, transparent)",
    outline: "1px solid var(--border)",
  },
  ".cm-selectionMatch": {
    backgroundColor: "color-mix(in srgb, var(--link) 18%, transparent)",
  },
  // Search & Replace panel (`Ctrl+F`) styled to match shadcn/ui inputs & buttons.
  ".cm-panels": {
    backgroundColor: "var(--card)",
    color: "var(--card-foreground)",
    borderColor: "var(--border)",
  },
  ".cm-panels.cm-panels-top": {
    borderBottom: "1px solid var(--border)",
  },
  ".cm-panels.cm-panels-bottom": {
    borderTop: "1px solid var(--border)",
  },
  ".cm-search": {
    display: "flex",
    flexWrap: "wrap",
    alignItems: "center",
    gap: "6px",
    padding: "6px 10px",
    fontFamily: "var(--font-sans)",
    fontSize: "12px",
  },
  ".cm-search .cm-textfield": {
    backgroundColor: "var(--background)",
    color: "var(--foreground)",
    border: "1px solid var(--input)",
    borderRadius: "6px",
    padding: "2px 8px",
    fontSize: "12px",
    outline: "none",
  },
  ".cm-search .cm-textfield:focus": {
    borderColor: "var(--ring)",
  },
  ".cm-search .cm-button": {
    backgroundImage: "none",
    backgroundColor: "var(--secondary)",
    color: "var(--secondary-foreground)",
    border: "1px solid var(--border)",
    borderRadius: "6px",
    padding: "2px 8px",
    fontSize: "11.5px",
    cursor: "pointer",
  },
  ".cm-search .cm-button:hover": {
    backgroundColor: "var(--accent)",
    color: "var(--accent-foreground)",
  },
  ".cm-search label": {
    display: "inline-flex",
    alignItems: "center",
    gap: "4px",
    color: "var(--muted-foreground)",
    fontSize: "11.5px",
  },
  ".cm-search button[name=close]": {
    color: "var(--muted-foreground)",
    cursor: "pointer",
    padding: "0 4px",
  },
  // Diagnostic lint underlines & tooltip.
  ".cm-lintRange-error": {
    backgroundImage: "none",
    textDecoration: "underline wavy var(--destructive)",
    textUnderlineOffset: "2px",
  },
  ".cm-lintRange-warning": {
    backgroundImage: "none",
    textDecoration: "underline wavy var(--warning)",
    textUnderlineOffset: "2px",
  },
  ".cm-tooltip": {
    backgroundColor: "var(--popover)",
    color: "var(--popover-foreground)",
    border: "1px solid var(--border)",
    borderRadius: "8px",
    boxShadow: "0 4px 12px rgb(0 0 0 / 16%)",
    fontFamily: "var(--font-sans)",
    fontSize: "12px",
  },
  ".cm-diagnostic-error": {
    borderLeft: "3px solid var(--destructive)",
    paddingLeft: "8px",
  },
  ".cm-diagnostic-warning": {
    borderLeft: "3px solid var(--warning)",
    paddingLeft: "8px",
  },
});
