// The system prompt templates, by version. A template is never edited: a change is a new version.

/** What a template is rendered with. Recorded in `step.started`. */
export interface SystemPromptInput {
  /** `YYYY-MM-DD`. */
  date: string;
  os: string;
  /** `null`: the session has no project, or it was removed. */
  project: { name: string; path: string } | null;
}

/** The version new requests use. */
export const SYSTEM_PROMPT_VERSION = 1;

function version1({ date, os, project }: SystemPromptInput): string {
  const lines = [
    "You are an AI assistant running in Sokami, an open-source desktop application.",
    "",
    "In this conversation you have no tools. You cannot read or change files, run commands, or reach the network; you only see what the user writes here. When a task needs something you cannot do, say so plainly and tell the user what to run or what to paste into the conversation.",
    "",
    "Reply in the language the user writes in unless they ask for another one. Your replies are rendered as Markdown: use fenced code blocks with a language tag for code and commands, and inline code for file paths and identifiers.",
    "",
    "Environment:",
    `- Date: ${date}`,
    `- Operating system: ${os}`,
  ];
  if (project !== null) {
    lines.push(
      `- Project: ${project.name} (${project.path}). You cannot open this folder; the user may refer to files in it.`,
    );
  }
  return lines.join("\n");
}

const templates = new Map<number, (input: SystemPromptInput) => string>([[1, version1]]);

/** The system prompt of `version` with the values put in as they are. Throws for a version the source lacks. */
export function renderSystemPrompt(version: number, input: SystemPromptInput): string {
  const template = templates.get(version);
  if (template === undefined) throw new Error(`Unknown system prompt version: ${version}`);
  return template(input);
}

/** The day `now` falls on in the Host's time zone, `YYYY-MM-DD`. */
export function localDate(now: number): string {
  const date = new Date(now);
  const year = String(date.getFullYear()).padStart(4, "0");
  const month = String(date.getMonth() + 1).padStart(2, "0");
  const day = String(date.getDate()).padStart(2, "0");
  return `${year}-${month}-${day}`;
}

const ACTIVE_SHELL_RE = /Active shell:\s*([^.\r\n]+)/i;

/** Extracts the active shell label exposed by `@sokami/host-tool-shell`'s `shell` tool description when present. */
export function extractActiveShellFromTools(
  tools: readonly { name: string; description: string }[],
): string | undefined {
  const shellTool = tools.find((t) => t.name === "shell");
  if (shellTool === undefined) return undefined;
  const match = ACTIVE_SHELL_RE.exec(shellTool.description);
  const label = match?.[1]?.trim();
  return label !== undefined && label !== "" ? label : undefined;
}
