// Tolerant YAML frontmatter parser for `SKILL.md` with Codex-style line-oriented unquoted colon scalar repair.

import { parse as parseYaml } from "yaml";

const MAX_NAME_LEN = 64;
const MAX_DESCRIPTION_LEN = 1024;
const VALID_SKILL_NAME_RE = /^[a-zA-Z0-9._-]+$/;

export interface ParsedSkillDocument {
  readonly name: string;
  readonly description: string;
  readonly shortDescription?: string;
  readonly disableModelInvocation: boolean;
  readonly userInvocable: boolean;
  readonly internal: boolean;
  readonly allowedTools?: string[];
  readonly body: string;
}

export type ParseSkillResult = { ok: true; value: ParsedSkillDocument } | { ok: false; message: string };

function sanitizeSingleLine(raw: string): string {
  return raw.trim().replace(/\s+/g, " ");
}

/** Extracts `--- ... ---` YAML frontmatter block and trailing Markdown body. */
function splitFrontmatter(contents: string): { frontmatter: string; body: string } | null {
  const normalized = contents.replace(/^\uFEFF/, "");
  const lines = normalized.split(/\r?\n/);
  if (lines[0]?.trim() !== "---") return null;

  const fmLines: string[] = [];
  let closingIndex = -1;
  for (let i = 1; i < lines.length; i++) {
    if (lines[i]?.trim() === "---") {
      closingIndex = i;
      break;
    }
    fmLines.push(lines[i] ?? "");
  }
  if (closingIndex === -1 || fmLines.length === 0) return null;
  return {
    frontmatter: fmLines.join("\n"),
    body: lines
      .slice(closingIndex + 1)
      .join("\n")
      .trim(),
  };
}

/**
 * Line-oriented repair adapted from Codex `skills/src/parser.rs`:
 * third-party skills often write unquoted prose containing `: ` such as `description: Build for AWS: ECS`.
 */
export function repairFrontmatterScalarFields(frontmatter: string): string | null {
  let changed = false;
  let blockScalarIndent: number | null = null;
  const out: string[] = [];

  for (const line of frontmatter.split("\n")) {
    const indent = line.length - line.trimStart().length;
    if (blockScalarIndent !== null) {
      if (line.trim() === "" || indent > blockScalarIndent) {
        out.push(line);
        continue;
      }
      blockScalarIndent = null;
    }

    const trimmedLine = line.trimStart();
    if (trimmedLine.startsWith("#")) {
      out.push(line);
      continue;
    }

    const colonIdx = line.indexOf(":");
    if (colonIdx <= 0) {
      out.push(line);
      continue;
    }
    const key = line.slice(0, colonIdx);
    const value = line.slice(colonIdx + 1);
    if (key.trim() === "" || (value !== "" && !/^\s/.test(value))) {
      out.push(line);
      continue;
    }

    const trimmedStart = value.trimStart();
    const leadingWs = value.slice(0, value.length - trimmedStart.length);
    const scalar = trimmedStart.trimEnd();
    if (scalar === "") {
      out.push(line);
      continue;
    }
    const first = scalar[0] ?? "";
    if (first === "|" || first === ">") {
      blockScalarIndent = indent;
      out.push(line);
      continue;
    }
    // Never quote quoted strings or YAML flow mappings/sequences (`{ ... }`, `[ ... ]`).
    if (first === "'" || first === '"' || first === "{" || first === "[") {
      out.push(line);
      continue;
    }

    const hasColonSpace = /:\s/.test(scalar);
    if (!hasColonSpace) {
      out.push(line);
      continue;
    }

    const quoted = `'${scalar.replaceAll("'", "''")}'`;
    out.push(`${key}:${leadingWs}${quoted}`);
    changed = true;
  }

  return changed ? out.join("\n") : null;
}

function parseFrontmatterObject(
  frontmatter: string,
): { ok: true; data: Record<string, unknown> } | { ok: false; message: string } {
  let firstError: unknown;
  try {
    const parsed: unknown = parseYaml(frontmatter);
    if (typeof parsed === "object" && parsed !== null && !Array.isArray(parsed)) {
      return { ok: true, data: parsed as Record<string, unknown> };
    }
    return { ok: false, message: "YAML frontmatter must be a mapping object" };
  } catch (error) {
    firstError = error;
  }

  const repaired = repairFrontmatterScalarFields(frontmatter);
  if (repaired !== null) {
    try {
      const parsed: unknown = parseYaml(repaired);
      if (typeof parsed === "object" && parsed !== null && !Array.isArray(parsed)) {
        return { ok: true, data: parsed as Record<string, unknown> };
      }
    } catch {
      // Fall through to report the original YAML error.
    }
  }
  const msg = firstError instanceof Error ? firstError.message : String(firstError);
  return { ok: false, message: `invalid YAML: ${msg}` };
}

function parseAllowedTools(raw: unknown): string[] | undefined {
  if (typeof raw === "string") {
    const items = raw
      .split(/[,\s]+/)
      .map((s) => s.trim())
      .filter((s) => s.length > 0);
    return items.length > 0 ? items : undefined;
  }
  if (Array.isArray(raw)) {
    const items = raw.filter((v): v is string => typeof v === "string" && v.trim() !== "").map((s) => s.trim());
    return items.length > 0 ? items : undefined;
  }
  return undefined;
}

/** Parses and validates a `SKILL.md` file's frontmatter and Markdown body. */
export function parseSkillDocument(contents: string, fallbackName: string): ParseSkillResult {
  const split = splitFrontmatter(contents);
  if (split === null) {
    return { ok: false, message: "missing YAML frontmatter delimited by ---" };
  }
  const parsed = parseFrontmatterObject(split.frontmatter);
  if (!parsed.ok) return parsed;
  const data = parsed.data;

  const rawName = typeof data.name === "string" ? sanitizeSingleLine(data.name) : "";
  const name = rawName !== "" ? rawName : sanitizeSingleLine(fallbackName);
  if (name === "") {
    return { ok: false, message: "missing field `name`" };
  }
  if (name.length > MAX_NAME_LEN) {
    return { ok: false, message: `invalid name: exceeds maximum length of ${MAX_NAME_LEN} characters` };
  }
  if (!VALID_SKILL_NAME_RE.test(name)) {
    return {
      ok: false,
      message: `invalid name "${name}": only letters, digits, ".", "_", and "-" are allowed`,
    };
  }

  const description = typeof data.description === "string" ? sanitizeSingleLine(data.description) : "";
  if (description === "") {
    return { ok: false, message: "missing field `description`" };
  }
  const clippedDescription =
    description.length > MAX_DESCRIPTION_LEN ? `${description.slice(0, MAX_DESCRIPTION_LEN - 1)}…` : description;

  const meta =
    typeof data.metadata === "object" && data.metadata !== null && !Array.isArray(data.metadata)
      ? (data.metadata as Record<string, unknown>)
      : undefined;
  const rawShort =
    typeof data["short-description"] === "string"
      ? data["short-description"]
      : typeof meta?.["short-description"] === "string"
        ? meta["short-description"]
        : undefined;
  const shortDescription = rawShort !== undefined ? sanitizeSingleLine(rawShort) : undefined;

  const disableModelInvocation = data["disable-model-invocation"] === true;
  const userInvocable = data["user-invocable"] !== false;
  const rawInternal = meta?.internal;
  const internal = rawInternal === true || rawInternal === "true" || rawInternal === "1";
  const allowedTools = parseAllowedTools(data["allowed-tools"]);

  return {
    ok: true,
    value: {
      name,
      description: clippedDescription,
      ...(shortDescription !== undefined && shortDescription !== "" ? { shortDescription } : {}),
      disableModelInvocation,
      userInvocable,
      internal,
      ...(allowedTools === undefined ? {} : { allowedTools }),
      body: split.body,
    },
  };
}
