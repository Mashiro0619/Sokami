// Fail-closed syntax-level command analyzer for PowerShell, Bash, and CMD (`web-tree-sitter` WASM).
// Extracts pure literal command pipelines, classifies safe read-only commands, extracts file path arguments,
// flags dangerous patterns, and guards one-click "Always allow" suggestions with strict prefix bans.

import { createRequire } from "node:module";
import { basename, dirname, join } from "node:path";
import { Language, Parser, type Node as SyntaxNode } from "web-tree-sitter";

export type ShellFlavor = "powershell" | "pwsh" | "cmd" | "bash" | "wsl";

export interface ParsedCommandSegment {
  raw: string;
  /** Lowercased executable basename with `.exe`/`.cmd`/`.bat`/`.com`/`.ps1` stripped. */
  executable: string;
  /** `[executable, ...args]`. */
  tokens: string[];
  unwrappedFrom?: string[];
  safeReadOnly: boolean;
}

export interface DangerReport {
  dangerous: boolean;
  severity: "high" | "critical";
  reasons: string[];
}

export interface CommandAnalysis {
  opaque: boolean;
  opaqueReason?: string;
  segments: ParsedCommandSegment[];
  allSafeReadOnly: boolean;
  danger: DangerReport;
  /** Narrow safe command prefix eligible for one-click "Always allow", or `null` if ineligible/banned. */
  suggestedPrefix: string[] | null;
  /** Normalized session-allow key for exact/same-command reuse during the current session. */
  sessionKey: string;
}

export interface ExtractedPathArgs {
  paths: string[];
  blockedReason?: string;
}

const MAX_COMMAND_LENGTH = 16_384;
const MAX_WRAPPER_DEPTH = 8;

// Ambiguous Unicode quotes/dashes that PowerShell 5.1/7 silently normalize into syntax operators or quotes.
const UNICODE_AMBIGUOUS_RE = /[\u2018\u2019\u201A\u201B\u201C\u201D\u201E\u201F\u2013\u2014\u2015\u2039\u203A]/;
// PowerShell `#requires`, `using`, and `--%` stop-parsing token.
const PS_REQUIRES_RE = /(?:^|[\r\n])\s*#requires\b/i;
const PS_USING_RE = /(?:^|[\r\n;])\s*using\s+(?:namespace|module|assembly)\b/i;
const PS_STOP_PARSING_RE = /(?:^|\s)--%(?:\s|$)/;
// PowerShell unquoted generic tokens containing shell metacharacters (catches `>pwn.txt`, `2>pwn.txt`, `*>pwn.txt`, `>>x`).
const PS_TOKEN_METACHAR_RE = /[><|;&(){}]/;

/**
 * Executables banned from one-click "Always allow" AT ANY TOKEN LENGTH
 * (shells, arbitrary code runtimes, wrappers, LOLBins, destructive utilities, network/exec tools).
 */
const BANNED_ANY_LENGTH_PREFIXES = new Set<string>([
  "pwsh",
  "powershell",
  "cmd",
  "bash",
  "sh",
  "zsh",
  "fish",
  "dash",
  "wsl",
  "node",
  "deno",
  "python",
  "python3",
  "py",
  "ruby",
  "perl",
  "php",
  "npx",
  "pnpx",
  "bunx",
  "uvx",
  "find",
  "awk",
  "sed",
  "xargs",
  "iex",
  "invoke-expression",
  "invoke-command",
  "icm",
  "start-process",
  "saps",
  "start",
  "invoke-item",
  "ii",
  "set-alias",
  "set-content",
  "out-file",
  "cscript",
  "wscript",
  "mshta",
  "rundll32",
  "regsvr32",
  "certutil",
  "curl",
  "wget",
  "irm",
  "iwr",
  "invoke-restmethod",
  "invoke-webrequest",
  "ssh",
  "scp",
  "sftp",
  "su",
  "sudo",
  "doas",
  "env",
  "eval",
  "exec",
  "rm",
  "del",
  "erase",
  "rd",
  "rmdir",
  "remove-item",
  "ri",
  "tar",
  "make",
  "dd",
  "mkfs",
  "format",
  "diskpart",
  "bcdedit",
  "shutdown",
  "restart-computer",
  "stop-computer",
  "reg",
  "sc",
  "net",
  "netsh",
  "icacls",
  "takeown",
  "chmod",
  "chown",
  "wmic",
  "schtasks",
]);

/** Executables that MUST NEVER be saved as a 1-token "Always allow" prefix (also includes package/VCS runners). */
export const BANNED_SINGLE_TOKEN_PREFIXES = new Set<string>([
  ...BANNED_ANY_LENGTH_PREFIXES,
  "bun",
  "java",
  "dotnet",
  "git",
  "npm",
  "pnpm",
  "yarn",
  "cargo",
  "go",
  "uv",
  "pip",
  "pip3",
  "mv",
  "move-item",
  "mi",
  "cp",
  "copy-item",
  "docker",
  "podman",
  "kubectl",
]);

/** Dangerous 2-token prefixes banned AT ANY LENGTH >= 2 (e.g. `git push origin`, `pnpm dlx foo`, `docker run`). */
const BANNED_TWO_TOKEN_ANY_LENGTH = new Set<string>([
  "pnpm exec",
  "pnpm dlx",
  "npm exec",
  "yarn dlx",
  "bun x",
  "bun eval",
  "git push",
  "git reset",
  "git clean",
  "git checkout",
  "git config",
  "git rebase",
  "git branch",
  "git remote",
  "git -c",
  "docker run",
  "docker exec",
  "podman run",
  "podman exec",
  "kubectl exec",
  "kubectl apply",
  "uv run",
]);

/** Script-runner 2-token prefixes banned at length === 2 (require at least 3 tokens, e.g. `pnpm run test`). */
const BANNED_EXACT_TWO_TOKEN_PREFIXES = new Set<string>(["pnpm run", "npm run", "yarn run", "bun run"]);

/** Read-only tools that only reach manual approval due to dangerous flags — never suggest as permanent prefix. */
const NO_SUGGEST_READ_EXECUTABLES = new Set<string>([
  "rg",
  "grep",
  "egrep",
  "fgrep",
  "sort",
  "tsc",
  "tail",
  "get-content",
  "gc",
  "cat",
  "type",
  "date",
  "get-command",
  "gcm",
]);

const WRAPPERS = new Set(["sudo", "env", "command", "nohup", "time", "nice", "trap", "stdbuf"]);

/** Tiny harmless env-var allowlist for `env KEY=VAL ...`; any other env var fails closed as opaque. */
const SAFE_ENV_VARS = new Set(["NO_COLOR", "FORCE_COLOR", "CI", "LC_ALL", "LANG", "TZ", "TERM", "COLUMNS", "LINES"]);

/** Normalizes a command executable token: strip path, strip Windows extensions (`.exe/.cmd/.bat/.com/.ps1`), lowercase. */
export function normalizeCommandToken(token: string): string {
  const unquoted = token.replace(/^["']|["']$/g, "");
  const base = basename(unquoted.replaceAll("\\", "/")).toLowerCase();
  return base.replace(/\.(exe|cmd|bat|com|ps1)$/i, "");
}

/** Returns true if the proposed `command_prefix` tokens are too broad/dangerous to allow permanently. */
export function isBannedPrefix(tokens: readonly string[]): boolean {
  if (tokens.length === 0) return true;
  const first = normalizeCommandToken(tokens[0] ?? "");
  if (first === "") return true;
  if (BANNED_ANY_LENGTH_PREFIXES.has(first)) return true;
  if (first.startsWith("mkfs.")) return true;
  if (tokens.length === 1) return BANNED_SINGLE_TOKEN_PREFIXES.has(first);

  const second = (tokens[1] ?? "").toLowerCase();
  const pair = `${first} ${second}`;
  if (BANNED_TWO_TOKEN_ANY_LENGTH.has(pair)) return true;
  if (tokens.length === 2 && BANNED_EXACT_TWO_TOKEN_PREFIXES.has(pair)) return true;
  if (first === "bun" && (second === "-e" || second === "--eval" || second === "-p")) return true;
  return false;
}

// --- Lazy web-tree-sitter singleton (resets on failure so transient errors don't permanently brick parsing) ---

interface TreeSitterRuntime {
  psLanguage: Language;
  bashLanguage: Language;
}

let runtimePromise: Promise<TreeSitterRuntime> | undefined;

async function getTreeSitterRuntime(): Promise<TreeSitterRuntime> {
  if (runtimePromise === undefined) {
    runtimePromise = (async () => {
      const req = createRequire(import.meta.url);
      const wtsDir = dirname(req.resolve("web-tree-sitter"));
      await Parser.init({
        locateFile: (scriptName: string) => join(wtsDir, scriptName),
      });
      const psLanguage = await Language.load(req.resolve("tree-sitter-powershell/tree-sitter-powershell.wasm"));
      const bashLanguage = await Language.load(req.resolve("tree-sitter-bash/tree-sitter-bash.wasm"));
      return { psLanguage, bashLanguage };
    })().catch((error: unknown) => {
      runtimePromise = undefined;
      throw error;
    });
  }
  return runtimePromise;
}

// --- CST lowering helpers ---

function stripQuotes(text: string): string {
  if ((text.startsWith('"') && text.endsWith('"')) || (text.startsWith("'") && text.endsWith("'"))) {
    return text.slice(1, -1);
  }
  return text;
}

function lowerPowerShellCommand(node: SyntaxNode): { ok: true; rawTokens: string[] } | { ok: false; reason: string } {
  const tokens: string[] = [];
  for (let i = 0; i < node.childCount; i++) {
    const child = node.child(i);
    if (child === null) continue;
    if (child.type === "command_invokation_operator") {
      return { ok: false, reason: "powershell_invocation_operator" };
    }
    if (child.type === "command_name") {
      const raw = child.text;
      if (raw.includes("`") || raw.includes("$") || raw.includes("&") || PS_TOKEN_METACHAR_RE.test(raw)) {
        return { ok: false, reason: "powershell_dynamic_command_name" };
      }
      tokens.push(raw);
      continue;
    }
    if (child.type === "command_elements") {
      for (let j = 0; j < child.childCount; j++) {
        const el = child.child(j);
        if (el === null) continue;
        if (el.type === "command_argument_sep") continue;
        if (!el.isNamed) {
          if (el.text.trim() === "") continue;
          return { ok: false, reason: `powershell_unexpected_element:${el.text}` };
        }
        if (el.type === "generic_token" || el.type === "command_parameter") {
          const text = el.text;
          if (text.includes("`") || text.includes("$") || text.includes("@")) {
            return { ok: false, reason: "powershell_dynamic_token" };
          }
          // Tree-sitter-powershell parses unspaced redirections (`>pwn.txt`, `2>x`, `*>x`, `>>x`, `>"x"`) as generic_token!
          if (PS_TOKEN_METACHAR_RE.test(text)) {
            return { ok: false, reason: "powershell_metachar_in_token" };
          }
          tokens.push(text);
          continue;
        }
        if (el.type === "array_literal_expression") {
          const lit = extractPsStaticLiteral(el);
          if (!lit.ok) return lit;
          tokens.push(lit.value);
          continue;
        }
        return { ok: false, reason: `powershell_unsupported_element:${el.type}` };
      }
      continue;
    }
    if (child.isNamed) {
      return { ok: false, reason: `powershell_unsupported_command_child:${child.type}` };
    }
    if (child.text.trim() !== "") {
      return { ok: false, reason: `powershell_unexpected_command_token:${child.text}` };
    }
  }
  if (tokens.length === 0) return { ok: false, reason: "empty_command" };
  return { ok: true, rawTokens: tokens };
}

function extractPsStaticLiteral(node: SyntaxNode): { ok: true; value: string } | { ok: false; reason: string } {
  if (node.type === "array_literal_expression") {
    if (node.namedChildCount !== 1 || node.childCount !== 1) {
      return { ok: false, reason: "powershell_array_literal" };
    }
    const inner = node.namedChild(0);
    return inner === null ? { ok: false, reason: "empty_array" } : extractPsStaticLiteral(inner);
  }
  if (node.type === "unary_expression") {
    if (node.namedChildCount !== 1 || node.childCount !== 1) {
      return { ok: false, reason: "powershell_unary_expr" };
    }
    const inner = node.namedChild(0);
    return inner === null ? { ok: false, reason: "empty_unary" } : extractPsStaticLiteral(inner);
  }
  if (node.type === "expression_with_unary_operator") {
    if (node.childCount === 2 && node.namedChildCount === 1) {
      const op = node.child(0);
      const operand = node.child(1);
      if (
        op !== null &&
        !op.isNamed &&
        (op.text === "-" || op.text === "+") &&
        operand !== null &&
        operand.type === "unary_expression" &&
        operand.childCount === 1 &&
        operand.namedChildCount === 1 &&
        /^[-+]\d+(?:\.\d+)?$/.test(node.text)
      ) {
        const inner = operand.namedChild(0);
        if (inner !== null && (inner.type === "integer_literal" || inner.type === "real_literal")) {
          return { ok: true, value: node.text };
        }
      }
    }
    return { ok: false, reason: "powershell_unary_operator" };
  }
  if (node.type === "integer_literal" || node.type === "real_literal") {
    return { ok: true, value: node.text };
  }
  if (node.type === "string_literal") {
    if (node.namedChildCount !== 1) return { ok: false, reason: "powershell_complex_string" };
    const inner = node.namedChild(0);
    if (inner === null) return { ok: false, reason: "empty_string" };
    if (inner.type === "verbatim_string_characters") {
      return { ok: true, value: stripQuotes(inner.text) };
    }
    if (inner.type === "expandable_string_literal") {
      if (inner.namedChildCount > 0) return { ok: false, reason: "powershell_string_interpolation" };
      const body = stripQuotes(inner.text);
      if (body.includes("$") || body.includes("`")) {
        return { ok: false, reason: "powershell_string_expansion_char" };
      }
      return { ok: true, value: body };
    }
    return { ok: false, reason: `powershell_unsupported_string:${inner.type}` };
  }
  return { ok: false, reason: `powershell_unsupported_expr:${node.type}` };
}

function lowerPowerShellTree(
  root: SyntaxNode,
): { ok: true; commands: Array<{ raw: string; rawTokens: string[] }> } | { ok: false; reason: string } {
  if (root.hasError || root.type !== "program") {
    return { ok: false, reason: "powershell_parse_error" };
  }
  const commands: Array<{ raw: string; rawTokens: string[] }> = [];

  const visit = (node: SyntaxNode): { ok: true } | { ok: false; reason: string } => {
    if (node.isError || node.isMissing) return { ok: false, reason: "powershell_syntax_error" };
    switch (node.type) {
      case "program":
      case "statement_list":
      case "pipeline":
      case "pipeline_chain": {
        for (let i = 0; i < node.childCount; i++) {
          const child = node.child(i);
          if (child === null) continue;
          if (!child.isNamed) {
            const t = child.text.trim();
            if (t === "" || t === "|" || t === ";" || t === "&&" || t === "||") continue;
            return { ok: false, reason: `powershell_unsupported_operator:${t}` };
          }
          const res = visit(child);
          if (!res.ok) return res;
        }
        return { ok: true };
      }
      case "pipeline_chain_tail": {
        const t = node.text.trim();
        if (t === "&&" || t === "||") return { ok: true };
        return { ok: false, reason: `powershell_unsupported_chain_tail:${t}` };
      }
      case "empty_statement":
        return { ok: true };
      case "comment": {
        if (/#requires\b/i.test(node.text)) return { ok: false, reason: "powershell_requires_directive" };
        return { ok: true };
      }
      case "command": {
        const lowered = lowerPowerShellCommand(node);
        if (!lowered.ok) return lowered;
        commands.push({ raw: node.text, rawTokens: lowered.rawTokens });
        return { ok: true };
      }
      default:
        return { ok: false, reason: `powershell_unsupported_node:${node.type}` };
    }
  };

  const res = visit(root);
  if (!res.ok) return res;
  if (commands.length === 0) return { ok: false, reason: "empty_command" };
  return { ok: true, commands };
}

function extractBashLiteral(node: SyntaxNode): { ok: true; value: string } | { ok: false; reason: string } {
  switch (node.type) {
    case "word":
    case "number": {
      if (node.text.includes("$") || node.text.includes("`")) {
        return { ok: false, reason: "bash_dynamic_word" };
      }
      // Backslash escapes in unquoted Bash words (`rg --\pre=evil.sh`, `sort -\o`, `r\m`) alter tokens at runtime!
      if (node.text.includes("\\")) {
        return { ok: false, reason: "bash_backslash_escape" };
      }
      return { ok: true, value: node.text };
    }
    case "raw_string":
      return { ok: true, value: stripQuotes(node.text) };
    case "string": {
      for (let i = 0; i < node.namedChildCount; i++) {
        const child = node.namedChild(i);
        if (child !== null && child.type !== "string_content") {
          return { ok: false, reason: `bash_string_interpolation:${child.type}` };
        }
      }
      const val = stripQuotes(node.text);
      if (val.includes("$") || val.includes("`")) return { ok: false, reason: "bash_string_expansion" };
      if (val.includes("\\")) return { ok: false, reason: "bash_string_escape" };
      return { ok: true, value: val };
    }
    case "concatenation": {
      let acc = "";
      for (let i = 0; i < node.namedChildCount; i++) {
        const child = node.namedChild(i);
        if (child === null) continue;
        const part = extractBashLiteral(child);
        if (!part.ok) return part;
        acc += part.value;
      }
      return { ok: true, value: acc };
    }
    default:
      return { ok: false, reason: `bash_unsupported_arg:${node.type}` };
  }
}

function lowerBashCommand(node: SyntaxNode): { ok: true; rawTokens: string[] } | { ok: false; reason: string } {
  const tokens: string[] = [];
  for (let i = 0; i < node.childCount; i++) {
    const child = node.child(i);
    if (child === null) continue;
    if (!child.isNamed) {
      if (child.text.trim() === "") continue;
      return { ok: false, reason: `bash_unexpected_token:${child.text}` };
    }
    if (child.type === "command_name") {
      if (child.namedChildCount !== 1) return { ok: false, reason: "bash_complex_command_name" };
      const inner = child.namedChild(0);
      if (inner === null) return { ok: false, reason: "empty_command_name" };
      const lit = extractBashLiteral(inner);
      if (!lit.ok) return lit;
      tokens.push(lit.value);
      continue;
    }
    if (child.type === "variable_assignment" || child.type === "file_redirect" || child.type === "heredoc_redirect") {
      return { ok: false, reason: `bash_disallowed_command_child:${child.type}` };
    }
    const lit = extractBashLiteral(child);
    if (!lit.ok) return lit;
    tokens.push(lit.value);
  }
  if (tokens.length === 0) return { ok: false, reason: "empty_command" };
  return { ok: true, rawTokens: tokens };
}

function lowerBashTree(
  root: SyntaxNode,
): { ok: true; commands: Array<{ raw: string; rawTokens: string[] }> } | { ok: false; reason: string } {
  if (root.hasError || root.type !== "program") {
    return { ok: false, reason: "bash_parse_error" };
  }
  const commands: Array<{ raw: string; rawTokens: string[] }> = [];

  const visit = (node: SyntaxNode): { ok: true } | { ok: false; reason: string } => {
    if (node.isError || node.isMissing) return { ok: false, reason: "bash_syntax_error" };
    switch (node.type) {
      case "program":
      case "list":
      case "pipeline": {
        for (let i = 0; i < node.childCount; i++) {
          const child = node.child(i);
          if (child === null) continue;
          if (!child.isNamed) {
            const t = child.text.trim();
            if (t === "" || t === ";" || t === "&&" || t === "||" || t === "|") continue;
            return { ok: false, reason: `bash_unsupported_operator:${t}` };
          }
          const res = visit(child);
          if (!res.ok) return res;
        }
        return { ok: true };
      }
      case "comment":
        return { ok: true };
      case "command": {
        const lowered = lowerBashCommand(node);
        if (!lowered.ok) return lowered;
        commands.push({ raw: node.text, rawTokens: lowered.rawTokens });
        return { ok: true };
      }
      default:
        return { ok: false, reason: `bash_unsupported_node:${node.type}` };
    }
  };

  const res = visit(root);
  if (!res.ok) return res;
  if (commands.length === 0) return { ok: false, reason: "empty_command" };
  return { ok: true, commands };
}

// --- Wrapper unwrapping (depth <= 8, deeper fails closed; strict `env` guard) ---

function unwrapWrappers(
  rawTokens: readonly string[],
): { ok: true; tokens: string[]; executable: string; unwrappedFrom: string[] } | { ok: false; reason: string } {
  let idx = 0;
  const unwrappedFrom: string[] = [];
  let depth = 0;

  while (idx < rawTokens.length) {
    const exe = normalizeCommandToken(rawTokens[idx] ?? "");
    if (!WRAPPERS.has(exe)) break;
    depth += 1;
    if (depth > MAX_WRAPPER_DEPTH) {
      return { ok: false, reason: "wrapper_depth_exceeded" };
    }
    unwrappedFrom.push(exe);
    idx += 1;

    if (exe === "sudo") {
      while (idx < rawTokens.length && (rawTokens[idx] ?? "").startsWith("-")) {
        const flag = rawTokens[idx] ?? "";
        idx += 1;
        if (flag === "-u" || flag === "-g" || flag === "-C" || flag === "-h" || flag === "-p") {
          idx += 1;
        }
      }
    } else if (exe === "env") {
      // Fail closed on ANY `env` flag (`-S`, `--split-string`, `-C`, `-u`, `-i`, etc.) or non-allowlisted env var
      // (defeats `env GIT_CONFIG_COUNT=...`, `env RIPGREP_CONFIG_PATH=...`, `env NODE_OPTIONS=...`, `env -S"sh -c ..."`).
      while (idx < rawTokens.length) {
        const tok = rawTokens[idx] ?? "";
        if (tok.startsWith("-")) {
          return { ok: false, reason: "env_flag_opaque" };
        }
        const assign = /^([A-Za-z_][A-Za-z0-9_]*)=/.exec(tok);
        if (assign !== null) {
          const varName = assign[1] ?? "";
          if (!SAFE_ENV_VARS.has(varName)) {
            return { ok: false, reason: `env_untrusted_var:${varName}` };
          }
          idx += 1;
          continue;
        }
        break;
      }
    } else if (exe === "nice") {
      if (rawTokens[idx] === "-n") idx += 2;
      else if ((rawTokens[idx] ?? "").startsWith("-")) idx += 1;
    } else if (exe === "stdbuf") {
      while (idx < rawTokens.length && (rawTokens[idx] ?? "").startsWith("-")) idx += 1;
    } else if (exe === "command") {
      while (idx < rawTokens.length && (rawTokens[idx] ?? "").startsWith("-")) idx += 1;
    } else if (exe === "trap") {
      return { ok: false, reason: "trap_wrapper_opaque" };
    }
  }

  if (idx >= rawTokens.length) {
    return { ok: false, reason: "wrapper_without_target" };
  }
  const executable = normalizeCommandToken(rawTokens[idx] ?? "");
  if (executable === "") return { ok: false, reason: "empty_executable" };
  const tokens = [executable, ...rawTokens.slice(idx + 1)];
  return { ok: true, tokens, executable, unwrappedFrom };
}

// --- Built-in Safe Read-Only Command Allowlist ---

const SAFE_SIMPLE_READ_COMMANDS = new Set<string>([
  "findstr",
  "where",
  "which",
  "head",
  "wc",
  "nl",
  "cut",
  "uniq",
  "tr",
  "ls",
  "dir",
  "tree",
  "pwd",
  "echo",
  "printf",
  "stat",
  "file",
  "basename",
  "dirname",
  "realpath",
  "readlink",
  "whoami",
  "hostname",
  "uname",
  "ver",
  "diff",
  "cmp",
  "comm",
  "sha256sum",
  "md5sum",
  // PowerShell read-only cmdlets & aliases (excluding `get-command`/`gcm` which can auto-import modules,
  // and handling `get-content`/`gc`/`cat`/`type`/`tail`/`sort`/`date`/`rg`/`grep` with explicit flag checks below).
  "get-childitem",
  "gci",
  "get-item",
  "gi",
  "get-location",
  "gl",
  "select-string",
  "sls",
  "measure-object",
  "measure",
  "select-object",
  "select",
  "format-table",
  "ft",
  "format-list",
  "fl",
  "sort-object",
  "test-path",
  "resolve-path",
  "get-date",
  "write-output",
]);

const VERSION_CHECK_COMMANDS = new Set([
  "node",
  "npm",
  "pnpm",
  "yarn",
  "bun",
  "deno",
  "python",
  "python3",
  "py",
  "git",
  "rg",
  "rustc",
  "cargo",
  "go",
  "dotnet",
  "java",
  "tsc",
]);

const SAFE_GIT_SUBCOMMANDS = new Set([
  "status",
  "diff",
  "log",
  "show",
  "rev-parse",
  "describe",
  "ls-files",
  "ls-tree",
  "cat-file",
  "blame",
  "shortlog",
  "merge-base",
  "check-ignore",
  "rev-list",
  "name-rev",
]);

function isSafeGitCommand(args: readonly string[]): boolean {
  let i = 0;
  // Walk leading global git flags — reject `-c`, `--config-env`, `-C`, `--git-dir`, `--work-tree`, `--exec-path`.
  while (i < args.length) {
    const a = args[i] ?? "";
    if (!a.startsWith("-")) break;
    if (a === "--version" || a === "-v" || a === "--help" || a === "-h") return i === args.length - 1;
    if (a === "--no-pager" || a === "-P" || a === "--literal-pathspecs" || a === "--no-optional-locks") {
      i += 1;
      continue;
    }
    return false;
  }

  const sub = (args[i] ?? "").toLowerCase();
  const rest = args.slice(i + 1);
  if (sub === "") return false;
  if (SAFE_GIT_SUBCOMMANDS.has(sub)) {
    return !rest.some((arg) => {
      const lower = arg.toLowerCase();
      return (
        lower === "-o" ||
        lower === "--output" ||
        lower.startsWith("--output=") ||
        lower === "--no-index" ||
        lower === "--ext-diff" ||
        lower === "--textconv" ||
        lower === "--exec" ||
        lower.startsWith("--exec=") ||
        lower === "-x"
      );
    });
  }
  if (sub === "branch") {
    const allowedFlags = new Set([
      "-a",
      "--all",
      "-r",
      "--remotes",
      "-l",
      "--list",
      "-v",
      "-vv",
      "--verbose",
      "--show-current",
      "--merged",
      "--no-merged",
      "--contains",
    ]);
    return rest.every((arg) => arg.startsWith("-") && allowedFlags.has(arg));
  }
  if (sub === "tag") {
    return rest.length === 0 || rest.every((arg) => arg === "-l" || arg === "--list" || arg === "-n");
  }
  if (sub === "remote") {
    if (rest.length === 0) return true;
    if (rest.length === 1 && (rest[0] === "-v" || rest[0] === "--verbose")) return true;
    // Allow `git remote get-url <remote-name>` ONLY (never `remote show` which performs network I/O!).
    if (
      rest.length === 2 &&
      rest[0] === "get-url" &&
      !(rest[1] ?? "").startsWith("-") &&
      !(rest[1] ?? "").includes("://")
    ) {
      return true;
    }
    return false;
  }
  if (sub === "config") {
    const hasReadFlag = rest.some((arg) => arg === "--get" || arg === "--get-all" || arg === "--list" || arg === "-l");
    const hasForbiddenFlag = rest.some((arg) => {
      const lower = arg.toLowerCase();
      return (
        lower === "--unset" ||
        lower === "--unset-all" ||
        lower === "--add" ||
        lower === "--replace-all" ||
        lower === "--remove-section" ||
        lower === "--rename-section" ||
        lower === "--edit" ||
        lower === "-e" ||
        lower === "-f" ||
        lower === "--file" ||
        lower.startsWith("--file=") ||
        lower === "--global" ||
        lower === "--system" ||
        lower === "--blob" ||
        lower.startsWith("--blob=")
      );
    });
    return hasReadFlag && !hasForbiddenFlag;
  }
  return false;
}

function isSafeTscNoEmit(args: readonly string[]): boolean {
  let sawNoEmit = false;
  for (let i = 0; i < args.length; i++) {
    const arg = args[i] ?? "";
    const lower = arg.toLowerCase();
    if (lower === "--noemit") {
      const next = (args[i + 1] ?? "").toLowerCase();
      if (next === "false" || next === "0") return false;
      if (next === "true") i += 1;
      sawNoEmit = true;
      continue;
    }
    if (lower === "-p" || lower === "--project") {
      const target = args[i + 1];
      if (target === undefined || target.startsWith("-")) return false;
      i += 1;
      continue;
    }
    if (lower === "--pretty" || lower === "--skiplibcheck" || lower === "--strict" || lower === "--listfiles") {
      const next = (args[i + 1] ?? "").toLowerCase();
      if (next === "true" || next === "false") i += 1;
      continue;
    }
    // Reject `--generateTrace`, `--incremental`, `--tsBuildInfoFile`, `--build`/`-b`, `--outDir`, `--outFile`, `--watch`, etc.
    return false;
  }
  return sawNoEmit;
}

function isSafeReadOnlySegment(
  executable: string,
  tokens: readonly string[],
  unwrappedFrom: readonly string[],
): boolean {
  // Never auto-allow wrapped commands (`sudo`, `nohup`, `env`, `time`, etc.) as safe read-only.
  if (unwrappedFrom.length > 0) return false;
  const args = tokens.slice(1);

  if (executable === "git") {
    return isSafeGitCommand(args);
  }
  if (executable === "sort") {
    // Reject GNU `-o`/`--output`, short clusters containing `o` or `T` (`-uo`, `-T`), Windows `/o`/`/O`,
    // `--compress-program` (RCE), `--files0-from`, and `--temporary-directory`.
    return !args.some((a) => {
      const lower = a.toLowerCase();
      if (lower === "-o" || lower === "--output" || lower.startsWith("--output=")) return true;
      if (lower === "/o" || lower.startsWith("/o:") || lower.startsWith("/o=")) return true;
      if (lower === "--compress-program" || lower.startsWith("--compress-program=")) return true;
      if (lower === "--files0-from" || lower.startsWith("--files0-from=")) return true;
      if (lower === "-t" && a === "-T") return true;
      if (lower === "--temporary-directory" || lower.startsWith("--temporary-directory=")) return true;
      if (a.startsWith("-") && !a.startsWith("--") && /[oT]/.test(a.slice(1))) return true;
      return false;
    });
  }
  if (executable === "rg" || executable === "grep" || executable === "egrep" || executable === "fgrep") {
    // Reject ripgrep `--pre` / `--pre-glob` (executes arbitrary preprocessor command!).
    return !args.some((a) => {
      const lower = a.toLowerCase();
      return (
        lower === "--pre" || lower.startsWith("--pre=") || lower === "--pre-glob" || lower.startsWith("--pre-glob=")
      );
    });
  }
  if (executable === "get-content" || executable === "gc" || executable === "cat" || executable === "type") {
    // Reject PowerShell `-Wait` (incl. abbreviations `-w`, `-wa`, `-wai`) and `-Stream` (`-st`, `-str`, `-stream`).
    return !args.some((a) => {
      const lower = a.toLowerCase();
      return (
        (lower.startsWith("-w") && !lower.startsWith("--")) ||
        lower === "--wait" ||
        (lower.startsWith("-st") && !lower.startsWith("--"))
      );
    });
  }
  if (executable === "tail") {
    // Reject `-f`, `-F`, `--follow`, or any short flag cluster containing `f`/`F` (blocks forever).
    return !args.some((a) => {
      const lower = a.toLowerCase();
      if (lower === "--follow" || lower.startsWith("--follow=")) return true;
      if (a.startsWith("-") && !a.startsWith("--") && /[fF]/.test(a.slice(1))) return true;
      return false;
    });
  }
  if (executable === "date") {
    // Only allow `date` with zero args or a single `+<format>` display string (rejects `date -s`, `date -f`, etc.).
    return args.length === 0 || (args.length === 1 && (args[0] ?? "").startsWith("+"));
  }
  if (SAFE_SIMPLE_READ_COMMANDS.has(executable)) {
    return true;
  }
  if (VERSION_CHECK_COMMANDS.has(executable)) {
    if (args.length === 1 && (args[0] === "-v" || args[0] === "-V" || args[0] === "--version")) {
      return true;
    }
    if (executable === "tsc") {
      return isSafeTscNoEmit(args);
    }
  }
  return false;
}

// --- Path-argument extraction for read-only shell commands ---

const FILE_READ_COMMANDS = new Set<string>([
  "cat",
  "get-content",
  "gc",
  "type",
  "head",
  "tail",
  "ls",
  "dir",
  "get-childitem",
  "gci",
  "get-item",
  "gi",
  "test-path",
  "resolve-path",
  "diff",
  "cmp",
  "comm",
  "stat",
  "file",
  "wc",
  "nl",
  "cut",
  "uniq",
  "sort",
  "tree",
  "sha256sum",
  "md5sum",
  "realpath",
  "readlink",
]);

const SEARCH_COMMANDS = new Set<string>(["rg", "grep", "egrep", "fgrep", "findstr", "select-string", "sls"]);

// Flags whose next token is a non-path parameter value (so we don't misclassify `-n 10` as a file named `10`).
const NON_PATH_VALUE_FLAGS = new Set<string>([
  "-n",
  "-c",
  "-m",
  "-a",
  "-b",
  "-d",
  "-k",
  "-t",
  "-s",
  "-w",
  "-u",
  "-j",
  "-l",
  "-g",
  "--glob",
  "--iglob",
  "--type",
  "--type-not",
  "--max-count",
  "--max-depth",
  "--after-context",
  "--before-context",
  "--context",
  "--lines",
  "--bytes",
  "--delimiter",
  "--fields",
  "--characters",
  "--format",
  "--color",
  "--encoding",
  "-first",
  "-last",
  "-skip",
  "-totalcount",
  "-head",
  "-tail",
  "-depth",
  "-filter",
  "-include",
  "-exclude",
  "-encoding",
  "-delimiter",
  "-readcount",
  "-context",
]);

const PATH_VALUE_FLAGS = new Set<string>([
  "-path",
  "-literalpath",
  "-lp",
  "-p",
  "--project",
  "-f",
  "--file",
  "--ignore-file",
]);

// PowerShell PSDrives (2+ letter drive prefix like `Env:\...`, `HKLM:\...`, `Cert:\...`, `Variable:...`, `FileSystem::...`).
const PS_DRIVE_PREFIX_RE = /^[a-z][a-z0-9_.-]+:/i;
const UNC_OR_DEVICE_RE = /^[\\/]{2}/;

function checkDangerousPathSyntax(arg: string): string | undefined {
  if (UNC_OR_DEVICE_RE.test(arg)) {
    return "UNC or Windows device path requires confirmation";
  }
  if (PS_DRIVE_PREFIX_RE.test(arg)) {
    return `PowerShell provider or URI path ("${arg.slice(0, 32)}") requires confirmation`;
  }
  return undefined;
}

/**
 * Extracts file/directory path arguments from a parsed read-only command segment so `guardShell` can
 * enforce workspace containment and protected-path rules (`.env`, `.git`, `.sokami`, `sokami.db`, PSDrives, UNC).
 */
export function extractCommandPathArgs(segment: ParsedCommandSegment): ExtractedPathArgs {
  const exe = segment.executable;
  const args = segment.tokens.slice(1);
  const paths: string[] = [];

  if (exe === "tsc") {
    for (let i = 0; i < args.length; i++) {
      const lower = (args[i] ?? "").toLowerCase();
      if (lower === "-p" || lower === "--project") {
        const val = args[i + 1];
        if (val !== undefined) {
          const blocked = checkDangerousPathSyntax(val);
          if (blocked !== undefined) return { paths, blockedReason: blocked };
          paths.push(val);
          i += 1;
        }
      }
    }
    return { paths };
  }

  if (exe === "git") {
    let afterDoubleDash = false;
    for (const arg of args) {
      if (arg === "--") {
        afterDoubleDash = true;
        continue;
      }
      const blocked = checkDangerousPathSyntax(arg);
      if (blocked !== undefined) return { paths, blockedReason: blocked };
      if (afterDoubleDash) {
        paths.push(arg);
        continue;
      }
      if (
        !arg.startsWith("-") &&
        (arg.includes("/") || arg.includes("\\") || arg.includes("..") || arg.startsWith("."))
      ) {
        // Ignore git ref:path syntax unless it looks like a filesystem path; check filesystem-looking tokens too.
        if (!arg.includes(":")) {
          paths.push(arg);
        } else {
          // e.g. `HEAD:.env` or `C:\...`: if single-letter drive, check as path; if ref:.env, check suffix!
          if (/^[a-z]:[\\/]/i.test(arg)) {
            paths.push(arg);
          } else {
            const colonIdx = arg.indexOf(":");
            const suffix = arg.slice(colonIdx + 1);
            if (suffix !== "") paths.push(suffix);
          }
        }
      }
    }
    return { paths };
  }

  const isSearch = SEARCH_COMMANDS.has(exe);
  const isFileRead = FILE_READ_COMMANDS.has(exe);
  if (!isSearch && !isFileRead) {
    // Even for non-file commands (e.g. `echo`), still catch obvious PSDrive/UNC arguments? No, `echo` doesn't open them.
    return { paths };
  }

  let hasExplicitPattern = false;
  let skippedSearchPattern = false;
  let afterDoubleDash = false;

  for (let i = 0; i < args.length; i++) {
    const arg = args[i] ?? "";
    if (!afterDoubleDash && arg === "--") {
      afterDoubleDash = true;
      continue;
    }

    if (!afterDoubleDash && (arg.startsWith("-") || (exe === "findstr" && arg.startsWith("/")))) {
      const eqIdx = arg.indexOf("=");
      const flagName = (eqIdx >= 0 ? arg.slice(0, eqIdx) : arg).toLowerCase();
      const inlineVal = eqIdx >= 0 ? arg.slice(eqIdx + 1) : undefined;

      if (isSearch && (flagName === "-e" || flagName === "--regexp" || flagName === "-pattern" || flagName === "/c")) {
        hasExplicitPattern = true;
        if (inlineVal === undefined) i += 1;
        continue;
      }
      if (PATH_VALUE_FLAGS.has(flagName)) {
        const val = inlineVal ?? args[i + 1];
        if (val !== undefined) {
          const blocked = checkDangerousPathSyntax(val);
          if (blocked !== undefined) return { paths, blockedReason: blocked };
          paths.push(val);
          if (inlineVal === undefined) i += 1;
        }
        if (isSearch && (flagName === "-f" || flagName === "--file")) {
          hasExplicitPattern = true;
        }
        continue;
      }
      if (NON_PATH_VALUE_FLAGS.has(flagName)) {
        if (inlineVal === undefined) i += 1;
        continue;
      }
      continue;
    }

    // Positional argument
    if (isSearch && !hasExplicitPattern && !skippedSearchPattern) {
      skippedSearchPattern = true;
      continue;
    }
    if (arg === "-") continue; // stdin
    const blocked = checkDangerousPathSyntax(arg);
    if (blocked !== undefined) return { paths, blockedReason: blocked };
    paths.push(arg);
  }

  return { paths };
}

// --- Dangerous Command Detector ---

const RAW_OPAQUE_CRITICAL_PATTERNS: Array<{ re: RegExp; reason: string }> = [
  // Command-position anchored so `--format=%H`, `Format-Table`, `pnpm run format` don't false-positive.
  {
    re: /(?:^|[;&|\r\n])\s*(?:format(?:\.com|\.exe)?(?=\s|$)|diskpart(?:\.exe)?\b|bcdedit(?:\.exe)?\b)/i,
    reason: "Destructive disk/boot utility",
  },
  {
    re: /(?:^|[;&|\r\n])\s*(?:shutdown(?:\.exe)?\b|restart-computer\b|stop-computer\b)/i,
    reason: "System shutdown/restart command",
  },
  { re: /(?:^|[;&|\r\n])\s*mkfs(?:\.[a-z0-9]+)?\b/i, reason: "Filesystem formatting command" },
  { re: /\bdd\s+[^\n]*\bof=\/dev\//i, reason: "Raw block-device write via dd" },
  {
    re: /\brm\s+[^\n]*(?:-[a-z]*r[a-z]*f|-[a-z]*f[a-z]*r|-[a-z]*r\b[^\n]*-[a-z]*f\b|-[a-z]*f\b[^\n]*-[a-z]*r\b)[^\n]*\s+(?:\/(?:\s|$|\*)|~|\$HOME|[a-z]:\\)/i,
    reason: "Recursive forced deletion of root/home path",
  },
  {
    re: /\b(?:remove-item|ri)\b[^\n]*(?:-rec\w*[^\n]*-fo\w*|-fo\w*[^\n]*-rec\w*)[^\n]*(?:[a-z]:\\(?:\s|$|\*)|\/(?:\s|$))/i,
    reason: "Recursive forced deletion of drive root",
  },
  {
    re: /\b(?:curl|wget|irm|iwr|invoke-webrequest|invoke-restmethod)\b[^\n]*\|\s*(?:[^\n|]*[\\/])?(?:sh|bash|zsh|pwsh|powershell|iex|invoke-expression)\b/i,
    reason: "Remote download piped directly into shell execution",
  },
  { re: /(?:^|[;&|\r\n])\s*(?:mshta|rundll32|regsvr32)(?:\.exe)?\b/i, reason: "Windows LOLBin execution" },
  { re: /\bcertutil(?:\.exe)?\b[^\n]*-urlcache\b/i, reason: "Windows certutil download abuse" },
  { re: /\breg(?:\.exe)?\s+delete\b/i, reason: "Windows Registry deletion" },
];

const RAW_OPAQUE_HIGH_PATTERNS: Array<{ re: RegExp; reason: string }> = [
  {
    re: /\brm\s+[^\n]*(?:-[a-z]*r[a-z]*f|-[a-z]*f[a-z]*r|-[a-z]*r\b[^\n]*-[a-z]*f\b|-[a-z]*f\b[^\n]*-[a-z]*r\b|--recursive[^\n]*--force|--force[^\n]*--recursive)/i,
    reason: "Recursive forced delete (rm -rf)",
  },
  {
    re: /\b(?:remove-item|ri)\b[^\n]*(?:-rec\w*[^\n]*-fo\w*|-fo\w*[^\n]*-rec\w*)/i,
    reason: "Recursive forced delete (Remove-Item -Recurse -Force)",
  },
  { re: /\b(?:del|erase)\b[^\n]*\/[fq]/i, reason: "Forced delete (del /f)" },
  { re: /\b(?:rd|rmdir)\b[^\n]*\/s/i, reason: "Recursive directory removal (rd /s)" },
  { re: /\bgit\s+(?:[^\n]*\s)?reset\s+--hard\b/i, reason: "Destructive git reset --hard" },
  { re: /\bgit\s+(?:[^\n]*\s)?push\b[^\n]*(?:--force|-f\b|--force-with-lease)/i, reason: "Force git push" },
  { re: /\bgit\s+(?:[^\n]*\s)?clean\b[^\n]*-[a-z]*f/i, reason: "Destructive git clean -f" },
  {
    re: /\b(?:start-process|saps|invoke-item|ii)\b[^\n]*(?:https?:\/\/|file:\/\/|mailto:)/i,
    reason: "ShellExecute URL launch",
  },
  { re: /\b(?:chmod\s+777|takeown|icacls\b[^\n]*\/grant)/i, reason: "Broad permission/ownership modification" },
];

const DOWNLOAD_EXECUTABLES = new Set(["curl", "wget", "irm", "iwr", "invoke-webrequest", "invoke-restmethod"]);
const SHELL_EXECUTABLES = new Set([
  "sh",
  "bash",
  "zsh",
  "dash",
  "fish",
  "pwsh",
  "powershell",
  "iex",
  "invoke-expression",
  "cmd",
]);

function isRootOrHomeTarget(arg: string): boolean {
  const t = arg.trim();
  return (
    t === "/" ||
    t === "/*" ||
    t === "~" ||
    t === "~/" ||
    t === "$HOME" ||
    /^[a-z]:[\\/]?$/i.test(t) ||
    /^[a-z]:[\\/]\*$/i.test(t)
  );
}

function findGitSubcommand(lowerArgs: readonly string[]): { sub: string; rest: string[] } {
  let i = 0;
  while (i < lowerArgs.length) {
    const a = lowerArgs[i] ?? "";
    if (!a.startsWith("-")) break;
    if (a === "-c" || a === "--git-dir" || a === "--work-tree" || a === "--config-env" || a === "--namespace") {
      i += 2;
    } else {
      i += 1;
    }
  }
  return { sub: lowerArgs[i] ?? "", rest: lowerArgs.slice(i + 1) };
}

function detectDanger(rawCommand: string, segments: readonly ParsedCommandSegment[]): DangerReport {
  const reasons: string[] = [];
  let severity: "high" | "critical" = "high";
  const add = (reason: string, sev: "high" | "critical"): void => {
    if (sev === "critical") severity = "critical";
    if (!reasons.includes(reason)) reasons.push(reason);
  };

  if (segments.length === 0) {
    // Opaque / CMD fallback: scan raw string with anchored patterns.
    for (const { re, reason } of RAW_OPAQUE_CRITICAL_PATTERNS) {
      if (re.test(rawCommand)) add(reason, "critical");
    }
    for (const { re, reason } of RAW_OPAQUE_HIGH_PATTERNS) {
      if (re.test(rawCommand)) add(reason, "high");
    }
    return { dangerous: reasons.length > 0, severity, reasons };
  }

  // Structural detection on parsed segments (eliminates false positives on `Format-Table`, `git log --format=%H`, `pnpm run format`!).
  let sawDownloader = false;
  for (const seg of segments) {
    const exe = seg.executable;
    const lowerArgs = seg.tokens.slice(1).map((a) => a.toLowerCase());

    if (DOWNLOAD_EXECUTABLES.has(exe)) {
      sawDownloader = true;
    } else if (sawDownloader && SHELL_EXECUTABLES.has(exe)) {
      add("Remote download piped directly into shell execution", "critical");
    }

    if (exe === "format" || exe === "diskpart" || exe === "bcdedit") {
      add("Destructive disk/boot utility", "critical");
    } else if (exe === "shutdown" || exe === "restart-computer" || exe === "stop-computer") {
      add("System shutdown/restart command", "critical");
    } else if (exe === "mkfs" || exe.startsWith("mkfs.")) {
      add("Filesystem formatting command", "critical");
    } else if (exe === "dd" && lowerArgs.some((a) => a.startsWith("of=/dev/"))) {
      add("Raw block-device write via dd", "critical");
    } else if (exe === "mshta" || exe === "rundll32" || exe === "regsvr32") {
      add("Windows LOLBin execution", "critical");
    } else if (exe === "certutil" && lowerArgs.includes("-urlcache")) {
      add("Windows certutil download abuse", "critical");
    } else if (exe === "reg" && lowerArgs[0] === "delete") {
      add("Windows Registry deletion", "critical");
    } else if (exe === "rm") {
      const hasR = lowerArgs.some(
        (a) => a === "--recursive" || (a.startsWith("-") && !a.startsWith("--") && a.includes("r")),
      );
      const hasF = lowerArgs.some(
        (a) => a === "--force" || (a.startsWith("-") && !a.startsWith("--") && a.includes("f")),
      );
      if (hasR && hasF) {
        const targets = seg.tokens.slice(1).filter((a) => !a.startsWith("-"));
        if (targets.some(isRootOrHomeTarget)) {
          add("Recursive forced deletion of root/home path", "critical");
        } else {
          add("Recursive forced delete (rm -rf)", "high");
        }
      }
    } else if (exe === "remove-item" || exe === "ri") {
      // PowerShell allows unambiguous parameter abbreviations like `-rec` / `-fo`.
      const hasR = lowerArgs.some((a) => a.startsWith("-rec"));
      const hasF = lowerArgs.some((a) => a.startsWith("-fo"));
      if (hasR && hasF) {
        const targets = seg.tokens.slice(1).filter((a) => !a.startsWith("-"));
        if (targets.some(isRootOrHomeTarget)) {
          add("Recursive forced deletion of drive root", "critical");
        } else {
          add("Recursive forced delete (Remove-Item -Recurse -Force)", "high");
        }
      }
    } else if ((exe === "del" || exe === "erase") && lowerArgs.some((a) => a === "/f" || a === "/q")) {
      add("Forced delete (del /f)", "high");
    } else if ((exe === "rd" || exe === "rmdir") && lowerArgs.includes("/s")) {
      add("Recursive directory removal (rd /s)", "high");
    } else if (exe === "git") {
      const { sub, rest } = findGitSubcommand(lowerArgs);
      if (sub === "reset" && rest.includes("--hard")) {
        add("Destructive git reset --hard", "high");
      } else if (sub === "push" && rest.some((a) => a === "--force" || a === "-f" || a === "--force-with-lease")) {
        add("Force git push", "high");
      } else if (
        sub === "clean" &&
        rest.some((a) => a === "--force" || (a.startsWith("-") && !a.startsWith("--") && a.includes("f")))
      ) {
        add("Destructive git clean -f", "high");
      }
    } else if (
      (exe === "start-process" || exe === "saps" || exe === "invoke-item" || exe === "ii") &&
      lowerArgs.some(
        (a) => a.includes("http://") || a.includes("https://") || a.includes("file://") || a.includes("mailto:"),
      )
    ) {
      add("ShellExecute URL launch", "high");
    } else if (
      (exe === "chmod" && lowerArgs.includes("777")) ||
      exe === "takeown" ||
      (exe === "icacls" && lowerArgs.some((a) => a.startsWith("/grant")))
    ) {
      add("Broad permission/ownership modification", "high");
    }
  }

  return { dangerous: reasons.length > 0, severity, reasons };
}

/** Suggests a narrow safe `command_prefix` eligible for "Always allow", or `null` when ineligible/banned. */
function suggestSafePrefix(segments: readonly ParsedCommandSegment[], danger: DangerReport): string[] | null {
  if (danger.dangerous || segments.length !== 1) return null;
  const seg = segments[0];
  if (seg === undefined || seg.safeReadOnly) return null;
  if ((seg.unwrappedFrom?.length ?? 0) > 0) return null;

  const exe = seg.executable;
  const tokens = seg.tokens;
  if (NO_SUGGEST_READ_EXECUTABLES.has(exe)) return null;

  // Package runners: e.g. `pnpm run test` -> require 3 tokens (`["pnpm", "run", "test"]`); `pnpm test` -> `["pnpm", "test"]`.
  if (exe === "pnpm" || exe === "npm" || exe === "yarn" || exe === "bun") {
    const sub = tokens[1];
    if (sub === undefined || sub.startsWith("-")) return null;
    if (sub === "run" || sub === "exec" || sub === "dlx") {
      const script = tokens[2];
      if (script === undefined || script.startsWith("-")) return null;
      const candidate = [exe, sub, script];
      return isBannedPrefix(candidate) ? null : candidate;
    }
    const candidate = [exe, sub];
    return isBannedPrefix(candidate) ? null : candidate;
  }

  // Git / cargo / go / dotnet / uv / docker: require subcommand (e.g. `["cargo", "test"]`, `["git", "add"]`).
  if (exe === "git" || exe === "cargo" || exe === "go" || exe === "dotnet" || exe === "uv" || exe === "docker") {
    const sub = tokens[1];
    if (sub === undefined || sub.startsWith("-")) return null;
    const candidate = [exe, sub];
    return isBannedPrefix(candidate) ? null : candidate;
  }

  // Single-token tools (e.g. `vitest`, `pytest`, `biome`, `eslint`) if not banned.
  if (!isBannedPrefix([exe])) {
    const sub = tokens[1];
    if (sub !== undefined && !sub.startsWith("-") && /^[a-z0-9_-]+$/i.test(sub)) {
      const two = [exe, sub];
      if (!isBannedPrefix(two)) return two;
    }
    return [exe];
  }

  return null;
}

/**
 * Analyzes a shell command string with strict fail-closed CST/AST lowering.
 * Any ambiguity, syntax error, dynamic expansion, redirection, or CMD invocation produces `opaque: true`.
 */
export async function analyzeCommand(command: string, shell: ShellFlavor): Promise<CommandAnalysis> {
  const trimmed = command.trim();
  const sessionKey = `shell:${shell}:${trimmed.replace(/\s+/g, " ")}`;

  const makeOpaque = (reason: string): CommandAnalysis => ({
    opaque: true,
    opaqueReason: reason,
    segments: [],
    allSafeReadOnly: false,
    danger: detectDanger(command, []),
    suggestedPrefix: null,
    sessionKey,
  });

  if (trimmed === "" || command.length > MAX_COMMAND_LENGTH) {
    return makeOpaque(trimmed === "" ? "empty_command" : "command_too_long");
  }
  if (UNICODE_AMBIGUOUS_RE.test(command)) {
    return makeOpaque("unicode_ambiguous_punctuation");
  }
  if (shell === "cmd") {
    return makeOpaque("cmd_always_opaque");
  }

  const isPowerShell = shell === "powershell" || shell === "pwsh";
  if (isPowerShell) {
    if (PS_REQUIRES_RE.test(command)) return makeOpaque("powershell_requires_directive");
    if (PS_USING_RE.test(command)) return makeOpaque("powershell_using_directive");
    if (PS_STOP_PARSING_RE.test(command)) return makeOpaque("powershell_stop_parsing");
  }

  let rawCommands: Array<{ raw: string; rawTokens: string[] }>;
  try {
    const rt = await getTreeSitterRuntime();
    const parser = new Parser();
    parser.setLanguage(isPowerShell ? rt.psLanguage : rt.bashLanguage);
    const tree = parser.parse(command);
    try {
      if (tree === null) return makeOpaque("parse_returned_null");
      const lowered = isPowerShell ? lowerPowerShellTree(tree.rootNode) : lowerBashTree(tree.rootNode);
      if (!lowered.ok) return makeOpaque(lowered.reason);
      rawCommands = lowered.commands;
    } finally {
      tree?.delete();
      parser.delete();
    }
  } catch (error) {
    return makeOpaque(`parser_exception:${error instanceof Error ? error.message : String(error)}`);
  }

  const segments: ParsedCommandSegment[] = [];
  for (const cmd of rawCommands) {
    const unwrapped = unwrapWrappers(cmd.rawTokens);
    if (!unwrapped.ok) {
      return makeOpaque(unwrapped.reason);
    }
    const safeReadOnly = isSafeReadOnlySegment(unwrapped.executable, unwrapped.tokens, unwrapped.unwrappedFrom);
    segments.push({
      raw: cmd.raw,
      executable: unwrapped.executable,
      tokens: unwrapped.tokens,
      ...(unwrapped.unwrappedFrom.length > 0 ? { unwrappedFrom: unwrapped.unwrappedFrom } : {}),
      safeReadOnly,
    });
  }

  const danger = detectDanger(command, segments);
  const allSafeReadOnly = segments.length > 0 && segments.every((s) => s.safeReadOnly) && !danger.dangerous;
  const suggestedPrefix = suggestSafePrefix(segments, danger);

  return {
    opaque: false,
    segments,
    allSafeReadOnly,
    danger,
    suggestedPrefix,
    sessionKey,
  };
}
