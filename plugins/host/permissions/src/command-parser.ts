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
  /** True when this PowerShell/`pwsh` segment sits on the right-hand side of `|` inside the same pipeline. */
  receivesPipeInput?: boolean;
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
  "pnpm install",
  "pnpm add",
  "npm exec",
  "npm x",
  "npm install",
  "yarn dlx",
  "yarn exec",
  "yarn install",
  "yarn add",
  "bun x",
  "bun eval",
  "bun install",
  "bun add",
  "pip install",
  "pip3 install",
  "uv run",
  "uv pip",
  "cargo run",
  "go run",
  "dotnet run",
  "git push",
  "git reset",
  "git clean",
  "git checkout",
  "git config",
  "git rebase",
  "git branch",
  "git remote",
  "git clone",
  "git fetch",
  "git pull",
  "git archive",
  "git bisect",
  "git submodule",
  "git difftool",
  "git mergetool",
  "git filter-branch",
  "git restore",
  "git switch",
  "git tag",
  "git am",
  "git apply",
  "git -c",
  "docker run",
  "docker exec",
  "podman run",
  "podman exec",
  "kubectl exec",
  "kubectl apply",
]);

/** Versioned interpreter binaries (`python3.12`, `node24`, `perl5.38`, `ruby3.3`, `php8.3`, `pwsh7`). */
const VERSIONED_INTERPRETER_RE =
  /^(?:python\d*(?:\.\d+)*|py\d+(?:\.\d+)*|node\d*|perl\d*(?:\.\d+)*|ruby\d*(?:\.\d+)*|php\d*(?:\.\d+)*|lua\d*(?:\.\d+)*|pwsh\d*)$/i;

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
  if (BANNED_ANY_LENGTH_PREFIXES.has(first) || VERSIONED_INTERPRETER_RE.test(first)) return true;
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
):
  | { ok: true; commands: Array<{ raw: string; rawTokens: string[]; receivesPipeInput?: boolean }> }
  | { ok: false; reason: string } {
  if (root.hasError || root.type !== "program") {
    return { ok: false, reason: "powershell_parse_error" };
  }
  const commands: Array<{ raw: string; rawTokens: string[]; receivesPipeInput?: boolean }> = [];

  const visit = (node: SyntaxNode, receivesPipe: boolean): { ok: true } | { ok: false; reason: string } => {
    if (node.isError || node.isMissing) return { ok: false, reason: "powershell_syntax_error" };
    switch (node.type) {
      case "program":
      case "statement_list":
      case "pipeline":
      case "pipeline_chain": {
        let sawPipe = false;
        const isPipelineScope = node.type === "pipeline" || node.type === "pipeline_chain";
        for (let i = 0; i < node.childCount; i++) {
          const child = node.child(i);
          if (child === null) continue;
          if (!child.isNamed) {
            const t = child.text.trim();
            if (t === "|") {
              sawPipe = true;
              continue;
            }
            if (t === "" || t === ";" || t === "&&" || t === "||") continue;
            return { ok: false, reason: `powershell_unsupported_operator:${t}` };
          }
          const res = visit(child, isPipelineScope ? receivesPipe || sawPipe : receivesPipe);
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
        commands.push({
          raw: node.text,
          rawTokens: lowered.rawTokens,
          ...(receivesPipe ? { receivesPipeInput: true } : {}),
        });
        return { ok: true };
      }
      default:
        return { ok: false, reason: `powershell_unsupported_node:${node.type}` };
    }
  };

  const res = visit(root, false);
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
      const sudoBoolFlags = new Set(["-n", "-k", "-K", "-E", "-H", "-i", "-s", "-b", "-v", "-S", "-A", "-P"]);
      const sudoArgFlags = new Set([
        "-u",
        "-U",
        "-g",
        "-C",
        "-h",
        "-p",
        "-D",
        "-R",
        "-T",
        "--user",
        "--other-user",
        "--group",
        "--prompt",
        "--host",
        "--chdir",
        "--chroot",
        "--close-from",
        "--command-timeout",
      ]);
      while (idx < rawTokens.length && (rawTokens[idx] ?? "").startsWith("-")) {
        const flag = rawTokens[idx] ?? "";
        if (flag === "--") {
          idx += 1;
          break;
        }
        const eqIdx = flag.indexOf("=");
        const flagName = eqIdx >= 0 ? flag.slice(0, eqIdx) : flag;
        if (sudoArgFlags.has(flagName)) {
          idx += eqIdx >= 0 ? 1 : 2;
          continue;
        }
        if (eqIdx === -1 && sudoBoolFlags.has(flagName)) {
          idx += 1;
          continue;
        }
        return { ok: false, reason: `sudo_flag_opaque:${flagName}` };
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
      while (idx < rawTokens.length && (rawTokens[idx] ?? "").startsWith("-")) {
        const flag = rawTokens[idx] ?? "";
        if (flag === "--") {
          idx += 1;
          break;
        }
        if (flag === "-n" || flag === "--adjustment") {
          idx += 2;
          continue;
        }
        if (flag.startsWith("--adjustment=") || /^-\d+$/.test(flag) || /^-n-?\d+$/.test(flag)) {
          idx += 1;
          continue;
        }
        return { ok: false, reason: `nice_flag_opaque:${flag}` };
      }
    } else if (exe === "stdbuf") {
      while (idx < rawTokens.length && (rawTokens[idx] ?? "").startsWith("-")) {
        const flag = rawTokens[idx] ?? "";
        if (flag === "--") {
          idx += 1;
          break;
        }
        if (
          flag === "-i" ||
          flag === "-o" ||
          flag === "-e" ||
          flag === "--input" ||
          flag === "--output" ||
          flag === "--error"
        ) {
          idx += 2;
          continue;
        }
        if (
          /^-[ioe](?:[0L]|\d+[A-Za-z]*)$/.test(flag) ||
          flag.startsWith("--input=") ||
          flag.startsWith("--output=") ||
          flag.startsWith("--error=")
        ) {
          idx += 1;
          continue;
        }
        return { ok: false, reason: `stdbuf_flag_opaque:${flag}` };
      }
    } else if (exe === "nohup") {
      if (rawTokens[idx] === "--") idx += 1;
      else if ((rawTokens[idx] ?? "").startsWith("-")) {
        return { ok: false, reason: `nohup_flag_opaque:${rawTokens[idx] ?? ""}` };
      }
    } else if (exe === "time") {
      while (idx < rawTokens.length && (rawTokens[idx] ?? "").startsWith("-")) {
        const flag = rawTokens[idx] ?? "";
        if (flag === "--") {
          idx += 1;
          break;
        }
        if (flag === "-p" || flag === "--portability") {
          idx += 1;
          continue;
        }
        return { ok: false, reason: `time_flag_opaque:${flag}` };
      }
    } else if (exe === "command") {
      while (idx < rawTokens.length && (rawTokens[idx] ?? "").startsWith("-")) {
        const flag = rawTokens[idx] ?? "";
        if (flag === "--") {
          idx += 1;
          break;
        }
        if (flag === "-p" || flag === "-v" || flag === "-V") {
          idx += 1;
          continue;
        }
        return { ok: false, reason: `command_flag_opaque:${flag}` };
      }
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
  "blame",
  "shortlog",
  "merge-base",
  "check-ignore",
  "rev-list",
  "name-rev",
]);

const CAT_FILE_SAFE_METADATA_FLAGS = new Set(["-t", "-s", "-e"]);

// PowerShell cmdlets/aliases whose `-Path`/`-LiteralPath` bind from pipeline input (`ValueFromPipeline` / `ByPropertyName`).
// When on the RHS of `|` without an explicit static path argument, upstream strings (e.g. `echo "../.env" | gi | gc`
// or `echo "Env:\" | gci`) would otherwise bypass `extractCommandPathArgs`.
const PS_PIPE_PATH_BINDING_CMDLETS = new Set<string>([
  "get-content",
  "gc",
  "cat",
  "type",
  "get-item",
  "gi",
  "get-childitem",
  "gci",
  "dir",
  "ls",
  "test-path",
  "resolve-path",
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
  if (sub === "cat-file") {
    // Strictly allow metadata-only queries (`-t`, `-s`, `-e`) with one non-flag object target.
    // Rejects `--batch*`, `--filters`, `--smudge`, `--path=`, `-p <oid>`, and arbitrary blob dumps.
    return rest.length === 2 && CAT_FILE_SAFE_METADATA_FLAGS.has(rest[0] ?? "") && !(rest[1] ?? "").startsWith("-");
  }
  if (SAFE_GIT_SUBCOMMANDS.has(sub)) {
    return !rest.some((arg) => {
      const lower = arg.toLowerCase();
      if (sub === "blame" && (arg === "-S" || (arg.startsWith("-S") && !arg.startsWith("--")))) {
        return true;
      }
      return (
        lower === "-o" ||
        (lower.startsWith("-o") && !lower.startsWith("--")) ||
        lower === "--output" ||
        lower.startsWith("--output=") ||
        lower === "--orderfile" ||
        lower.startsWith("--orderfile=") ||
        lower === "--no-index" ||
        lower === "--ext-diff" ||
        lower === "--textconv" ||
        lower === "--exec" ||
        lower.startsWith("--exec=") ||
        lower === "-x" ||
        (lower.startsWith("-x") && !lower.startsWith("--")) ||
        lower === "--contents" ||
        lower.startsWith("--contents=") ||
        lower === "--pathspec-from-file" ||
        lower.startsWith("--pathspec-from-file=") ||
        lower === "--exclude-from" ||
        lower.startsWith("--exclude-from=") ||
        lower === "--mailmap" ||
        lower.startsWith("--mailmap=") ||
        lower === "--mailmap-file" ||
        lower.startsWith("--mailmap-file=") ||
        lower === "--revs-file" ||
        lower.startsWith("--revs-file=") ||
        lower === "--ignore-revs-file" ||
        lower.startsWith("--ignore-revs-file=")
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
        (lower.startsWith("-e") && !lower.startsWith("--")) ||
        lower === "-f" ||
        (lower.startsWith("-f") && !lower.startsWith("--")) ||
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
  options?: { readonly isPowerShell?: boolean; readonly receivesPipeInput?: boolean },
): boolean {
  // Never auto-allow wrapped commands (`sudo`, `nohup`, `env`, `time`, etc.) as safe read-only.
  if (unwrappedFrom.length > 0) return false;
  // PowerShell/`pwsh` pipeline parameter binding: fail closed when a path-reading cmdlet sits on the RHS
  // of `|` without an explicit, static path argument of its own.
  if (options?.isPowerShell && options.receivesPipeInput && PS_PIPE_PATH_BINDING_CMDLETS.has(executable)) {
    const extracted = extractCommandPathArgs({
      raw: "",
      executable,
      tokens: [...tokens],
      receivesPipeInput: true,
      safeReadOnly: false,
    });
    if (extracted.blockedReason !== undefined || extracted.paths.length === 0) {
      return false;
    }
  }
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
    // Reject ripgrep `--pre` / `--pre-glob` (executes arbitrary preprocessor command!),
    // ripgrep ignore/hidden/symlink bypasses (`-u`/`-uu`/`-uuu`, `--unrestricted`, `--no-ignore*`, `-L`/`--follow`,
    // `-.`/`--hidden`), and GNU grep recursive/symlink-dereferencing traversal (`-r`, `-R`, `--recursive`,
    // `--dereference-recursive`, `-d recurse`, `--directories=recurse`).
    // Stop flag scanning at `--`, skip values of separate value-taking flags, and do NOT block `grep -L`
    // (`--files-without-match`, which does not follow symlinks).
    const rgValueShortFlags = new Set(["e", "f", "g", "t", "T", "E", "m", "A", "B", "C", "d", "j", "M"]);
    const rgValueLongFlags = new Set([
      "--regexp",
      "--file",
      "--glob",
      "--iglob",
      "--type",
      "--type-not",
      "--type-add",
      "--type-clear",
      "--encoding",
      "--max-count",
      "--max-depth",
      "--max-filesize",
      "--max-columns",
      "--after-context",
      "--before-context",
      "--context",
      "--threads",
      "--replace",
      "--color",
      "--colors",
      "--engine",
      "--sort",
      "--sortr",
    ]);
    const grepValueShortFlags = new Set(["e", "f", "m", "A", "B", "C", "D", "d"]);
    const grepValueLongFlags = new Set([
      "--regexp",
      "--file",
      "--max-count",
      "--after-context",
      "--before-context",
      "--context",
      "--devices",
      "--binary-files",
      "--label",
      "--color",
      "--colour",
      "--include",
      "--exclude",
      "--exclude-from",
      "--exclude-dir",
    ]);

    for (let i = 0; i < args.length; i += 1) {
      const a = args[i] ?? "";
      if (a === "--") break;
      if (!a.startsWith("-") || a === "-") continue;
      const lower = a.toLowerCase();

      if (executable === "rg") {
        if (
          lower === "--pre" ||
          lower.startsWith("--pre=") ||
          lower === "--pre-glob" ||
          lower.startsWith("--pre-glob=") ||
          lower === "--no-ignore" ||
          lower.startsWith("--no-ignore-") ||
          lower.startsWith("--no-ignore=") ||
          lower === "--unrestricted" ||
          lower.startsWith("--unrestricted=") ||
          lower === "--follow" ||
          lower.startsWith("--follow=") ||
          lower === "--hidden" ||
          lower.startsWith("--hidden=")
        ) {
          return false;
        }
        if (a.startsWith("--")) {
          if (rgValueLongFlags.has(lower)) i += 1;
          continue;
        }
        const cluster = a.slice(1);
        for (let k = 0; k < cluster.length; k += 1) {
          const ch = cluster[k] ?? "";
          if (ch === "u" || ch === "L" || ch === ".") return false;
          if (rgValueShortFlags.has(ch)) {
            if (k === cluster.length - 1) i += 1;
            break;
          }
        }
        continue;
      }

      // grep / egrep / fgrep
      if (
        lower === "--recursive" ||
        lower === "--dereference-recursive" ||
        lower === "--directories=recurse" ||
        lower === "-drecurse"
      ) {
        return false;
      }
      if ((lower === "-d" || lower === "--directories") && (args[i + 1] ?? "").toLowerCase() === "recurse") {
        return false;
      }
      if (a.startsWith("--")) {
        if (grepValueLongFlags.has(lower) || lower === "--directories") i += 1;
        continue;
      }
      const cluster = a.slice(1);
      for (let k = 0; k < cluster.length; k += 1) {
        const ch = cluster[k] ?? "";
        if (ch === "r" || ch === "R") return false;
        if (ch === "d") {
          const rest = cluster.slice(k + 1).toLowerCase();
          if (rest === "recurse") return false;
          if (rest === "" && (args[i + 1] ?? "").toLowerCase() === "recurse") return false;
          if (k === cluster.length - 1) i += 1;
          break;
        }
        if (grepValueShortFlags.has(ch)) {
          if (k === cluster.length - 1) i += 1;
          break;
        }
      }
    }
    return true;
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
  if (executable === "printf") {
    // Reject Bash `printf -v VAR ...` (mutates exported environment variables such as PATH in-place!).
    if (args[0]?.startsWith("-") && args[0] !== "--") return false;
    return true;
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

const PS_READ_CMDLETS = new Set<string>([
  "get-content",
  "gc",
  "type",
  "get-childitem",
  "gci",
  "get-item",
  "gi",
  "test-path",
  "resolve-path",
  "select-string",
  "sls",
]);

const PS_NON_PATH_VALUE_FLAGS = new Set<string>([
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
  "-attributes",
  "-pathtype",
  "-culture",
]);

/**
 * Per-command allowlist of flags that consume the NEXT token as a non-path parameter value.
 * Never share single-letter switches globally (e.g. `-n` takes a count in `head`, but is a boolean in `cat`/`rg`/`grep`/`Get-ChildItem`).
 */
const COMMAND_NON_PATH_VALUE_FLAGS: Readonly<Record<string, ReadonlySet<string>>> = {
  head: new Set(["-n", "-c", "--lines", "--bytes"]),
  tail: new Set(["-n", "-c", "--lines", "--bytes", "-s", "--sleep-interval", "--pid"]),
  cat: new Set([
    "-totalcount",
    "-head",
    "-tail",
    "-encoding",
    "-delimiter",
    "-readcount",
    "-filter",
    "-include",
    "-exclude",
  ]),
  nl: new Set(["-b", "-d", "-f", "-h", "-i", "-l", "-n", "-s", "-v", "-w"]),
  ls: new Set([
    "-I",
    "-T",
    "-w",
    "--color",
    "--sort",
    "--time",
    "--time-style",
    "--format",
    "--hide",
    "--ignore",
    "--block-size",
    "--quoting-style",
  ]),
  dir: new Set([
    "-I",
    "-T",
    "-w",
    "--color",
    "--sort",
    "--time",
    "--time-style",
    "--format",
    "--hide",
    "--ignore",
    "--block-size",
    "--quoting-style",
  ]),
  cut: new Set(["-b", "-c", "-d", "-f", "--bytes", "--characters", "--delimiter", "--fields", "--output-delimiter"]),
  uniq: new Set(["-f", "-s", "-w", "--skip-fields", "--skip-chars", "--check-chars"]),
  sort: new Set([
    "-k",
    "-t",
    "-S",
    "--key",
    "--field-separator",
    "--buffer-size",
    "--parallel",
    "--sort",
    "--batch-size",
  ]),
  diff: new Set([
    "-U",
    "-C",
    "-W",
    "-I",
    "-S",
    "-x",
    "--unified",
    "--context",
    "--width",
    "--label",
    "--exclude",
    "--color",
  ]),
  cmp: new Set(["-i", "-n", "--ignore-initial", "--bytes"]),
  comm: new Set(["--output-delimiter"]),
  stat: new Set(["-c", "--format", "--printf"]),
  file: new Set(["-m", "-F", "--magic-file", "--separator"]),
  tree: new Set(["-L", "-P", "-I", "--filelimit", "--charset", "--sort", "--timefmt"]),
  rg: new Set([
    "-A",
    "-B",
    "-C",
    "-m",
    "-d",
    "-g",
    "-t",
    "-T",
    "-j",
    "-M",
    "-E",
    "-r",
    "--after-context",
    "--before-context",
    "--context",
    "--max-count",
    "--max-depth",
    "--glob",
    "--iglob",
    "--type",
    "--type-not",
    "--threads",
    "--max-columns",
    "--encoding",
    "--color",
    "--engine",
    "--sort",
    "--sortr",
    "--replace",
    "--field-context-separator",
    "--field-match-separator",
    "--context-separator",
    "--path-separator",
  ]),
  grep: new Set([
    "-A",
    "-B",
    "-C",
    "-m",
    "-d",
    "-D",
    "--after-context",
    "--before-context",
    "--context",
    "--max-count",
    "--devices",
    "--directories",
    "--include",
    "--exclude",
    "--exclude-dir",
    "--color",
    "--binary-files",
    "--label",
  ]),
  egrep: new Set([
    "-A",
    "-B",
    "-C",
    "-m",
    "-d",
    "-D",
    "--after-context",
    "--before-context",
    "--context",
    "--max-count",
    "--devices",
    "--directories",
    "--include",
    "--exclude",
    "--exclude-dir",
    "--color",
    "--binary-files",
    "--label",
  ]),
  fgrep: new Set([
    "-A",
    "-B",
    "-C",
    "-m",
    "-d",
    "-D",
    "--after-context",
    "--before-context",
    "--context",
    "--max-count",
    "--devices",
    "--directories",
    "--include",
    "--exclude",
    "--exclude-dir",
    "--color",
    "--binary-files",
    "--label",
  ]),
};

const COMMAND_PATH_VALUE_FLAGS: Readonly<Record<string, ReadonlySet<string>>> = {
  wc: new Set(["--files0-from"]),
  diff: new Set(["-X", "--exclude-from"]),
  rg: new Set(["-f", "--file", "--ignore-file", "--glob-file"]),
  grep: new Set(["-f", "--file", "--exclude-from"]),
  egrep: new Set(["-f", "--file", "--exclude-from"]),
  fgrep: new Set(["-f", "--file", "--exclude-from"]),
  cat: new Set(["-path", "-literalpath", "-lp"]),
  tsc: new Set(["-p", "--project"]),
};

const SENSITIVE_WILDCARD_EXT_RE =
  /\.(?:env|pem|key|p12|pfx|jks|keystore|kdbx|crt|cer|der|pub|db|sqlite|sqlite3|wal|shm|npmrc|netrc|pypirc|htpasswd|secret|secrets|cfg|conf|ini|bak)$/i;
const SAFE_LITERAL_EXT_RE = /\.[a-z0-9]{1,8}$/i;

// PowerShell PSDrives (2+ letter drive prefix like `Env:\...`, `HKLM:\...`, `Cert:\...`, `Variable:...`, `FileSystem::...`).
const PS_DRIVE_PREFIX_RE = /^[a-z][a-z0-9_.-]+:/i;
const UNC_OR_DEVICE_RE = /^[\\/]{2}/;
const BASH_BRACE_EXPANSION_RE = /\{[^{}]*(?:,|\.\.)[^{}]*\}/;

function isRiskyWildcardPath(arg: string): boolean {
  if (!/[*?[\]]/.test(arg)) return false;
  const segments = arg.split(/[\\/]/).filter((s) => s !== "");
  for (let i = 0; i < segments.length; i++) {
    const seg = segments[i] ?? "";
    if (!/[*?[\]]/.test(seg)) continue;
    // Wildcards in directory segments (e.g. `.g*/config`, `*/*`, `**`) can descend into `.git`/`.ssh`/`.sokami`.
    if (i < segments.length - 1) return true;
    // Dot-prefixed wildcards (`.e*`, `.en?`, `.en[v]`, `.*`) can directly hit `.env` or `.git`.
    if (seg.startsWith(".")) return true;
    // Require a concrete non-sensitive literal file extension (allows `*.ts`, `src/*.md`; blocks `*`, `?env`, `[.]env`, `*.env`, `*.pem`, `*.db`).
    if (!SAFE_LITERAL_EXT_RE.test(seg) || SENSITIVE_WILDCARD_EXT_RE.test(seg)) return true;
  }
  return false;
}

function checkDangerousPathSyntax(arg: string, options?: { readonly skipPsDrive?: boolean }): string | undefined {
  if (UNC_OR_DEVICE_RE.test(arg)) {
    return "UNC or Windows device path requires confirmation";
  }
  if (!options?.skipPsDrive && PS_DRIVE_PREFIX_RE.test(arg)) {
    return `PowerShell provider or URI path ("${arg.slice(0, 32)}") requires confirmation`;
  }
  if (arg === "~" || arg.startsWith("~/") || arg.startsWith("~\\")) {
    return "Home directory path expansion (~) requires confirmation";
  }
  if (BASH_BRACE_EXPANSION_RE.test(arg)) {
    return "Shell brace expansion path requires confirmation";
  }
  if (isRiskyWildcardPath(arg)) {
    return "Wildcard path argument requires confirmation";
  }
  return undefined;
}

function classifyPsParam(
  exe: string,
  flagLower: string,
): "path" | "pattern" | "non_path_value" | "ambiguous" | "other" {
  if (flagLower === "-lp" || (flagLower.length >= 3 && "-literalpath".startsWith(flagLower))) {
    return "path";
  }
  if (exe === "select-string" || exe === "sls") {
    if (flagLower === "-path") return "path";
    if (flagLower.length >= 5 && "-pattern".startsWith(flagLower)) return "pattern";
    if (flagLower === "-p" || flagLower === "-pa" || flagLower === "-pat") return "ambiguous";
  } else if (flagLower.length >= 2 && "-path".startsWith(flagLower)) {
    return "path";
  }
  if (PS_NON_PATH_VALUE_FLAGS.has(flagLower)) return "non_path_value";
  return "other";
}

/**
 * Extracts file/directory path arguments from a parsed read-only command segment so `guardShell` can
 * enforce workspace containment and protected-path rules (`.env`, `.git`, `.sokami`, `sokami.db`, PSDrives, UNC, `~`, braces, globs).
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
    for (let i = 0; i < args.length; i++) {
      const arg = args[i] ?? "";
      if (!afterDoubleDash && arg === "--") {
        afterDoubleDash = true;
        continue;
      }
      if (UNC_OR_DEVICE_RE.test(arg)) {
        return { paths, blockedReason: "UNC or Windows device path requires confirmation" };
      }
      if (afterDoubleDash) {
        const blocked = checkDangerousPathSyntax(arg);
        if (blocked !== undefined) return { paths, blockedReason: blocked };
        paths.push(arg);
        continue;
      }
      if (arg.startsWith("-")) {
        const lower = arg.toLowerCase();
        if (lower === "-f" || lower === "--file") {
          const val = args[i + 1];
          if (val !== undefined) {
            const blocked = checkDangerousPathSyntax(val);
            if (blocked !== undefined) return { paths, blockedReason: blocked };
            paths.push(val);
            i += 1;
          }
        } else if (lower.startsWith("--file=")) {
          const val = arg.slice(7);
          const blocked = checkDangerousPathSyntax(val);
          if (blocked !== undefined) return { paths, blockedReason: blocked };
          if (val !== "") paths.push(val);
        } else if (lower.startsWith("-f") && !lower.startsWith("--") && arg.length > 2) {
          const val = arg.slice(2);
          const blocked = checkDangerousPathSyntax(val);
          if (blocked !== undefined) return { paths, blockedReason: blocked };
          paths.push(val);
        }
        continue;
      }
      if (arg.includes("://")) {
        return {
          paths,
          blockedReason: `PowerShell provider or URI path ("${arg.slice(0, 32)}") requires confirmation`,
        };
      }
      if (/^[a-z]:[\\/]/i.test(arg)) {
        const blocked = checkDangerousPathSyntax(arg, { skipPsDrive: true });
        if (blocked !== undefined) return { paths, blockedReason: blocked };
        paths.push(arg);
        continue;
      }
      if (arg.includes(":")) {
        // Git object spec `HEAD:src/a.ts`, `@:.env`, `:.env`, `0:.env`, `4b825dc:.env` — always inspect suffix!
        const colonIdx = arg.indexOf(":");
        const suffix = arg.slice(colonIdx + 1);
        if (suffix !== "") {
          const blocked = checkDangerousPathSyntax(suffix, { skipPsDrive: true });
          if (blocked !== undefined) return { paths, blockedReason: blocked };
          paths.push(suffix);
        }
        continue;
      }
      if (
        arg.includes("/") ||
        arg.includes("\\") ||
        arg.includes("..") ||
        arg.startsWith(".") ||
        arg === "~" ||
        arg.startsWith("~") ||
        BASH_BRACE_EXPANSION_RE.test(arg) ||
        /[*?[\]]/.test(arg)
      ) {
        const blocked = checkDangerousPathSyntax(arg);
        if (blocked !== undefined) return { paths, blockedReason: blocked };
        paths.push(arg);
      }
    }
    return { paths };
  }

  const isSearch = SEARCH_COMMANDS.has(exe);
  const isFileRead = FILE_READ_COMMANDS.has(exe);
  if (!isSearch && !isFileRead) {
    return { paths };
  }

  const isPsCmdlet = PS_READ_CMDLETS.has(exe);
  const nonPathValueFlags = COMMAND_NON_PATH_VALUE_FLAGS[exe];
  const pathValueFlags = COMMAND_PATH_VALUE_FLAGS[exe];

  let hasExplicitPattern = false;
  let skippedSearchPattern = false;
  let afterDoubleDash = false;

  for (let i = 0; i < args.length; i++) {
    const arg = args[i] ?? "";
    if (!afterDoubleDash && arg === "--") {
      afterDoubleDash = true;
      continue;
    }

    if (!afterDoubleDash && exe === "findstr" && arg.startsWith("/")) {
      const colonIdx = arg.indexOf(":");
      const switchLower = (colonIdx >= 0 ? arg.slice(0, colonIdx) : arg).toLowerCase();
      const inlineVal = colonIdx >= 0 ? arg.slice(colonIdx + 1) : undefined;
      if (switchLower === "/c") {
        hasExplicitPattern = true;
        if (inlineVal === undefined) i += 1;
        continue;
      }
      if (switchLower === "/f" || switchLower === "/g" || switchLower === "/d") {
        const rawVal = inlineVal ?? args[i + 1];
        if (rawVal === undefined) {
          return { paths, blockedReason: `Unsafe command path argument ("${arg}")` };
        }
        if (inlineVal === undefined) i += 1;
        const entries = switchLower === "/d" ? rawVal.split(";").filter((s) => s !== "") : [rawVal];
        for (const entry of entries) {
          if (entry === "/") continue;
          const blocked = checkDangerousPathSyntax(entry);
          if (blocked !== undefined) return { paths, blockedReason: blocked };
          paths.push(entry);
        }
        if (switchLower === "/g") hasExplicitPattern = true;
        continue;
      }
      continue;
    }

    if (!afterDoubleDash && arg.startsWith("-") && arg !== "-") {
      const eqIdx = arg.indexOf("=");
      const colonIdx = isPsCmdlet || exe === "cat" ? arg.indexOf(":") : -1;
      const splitIdx = eqIdx >= 0 && colonIdx >= 0 ? Math.min(eqIdx, colonIdx) : eqIdx >= 0 ? eqIdx : colonIdx;
      const rawFlagName = splitIdx >= 0 ? arg.slice(0, splitIdx) : arg;
      const lowerFlagName = rawFlagName.toLowerCase();
      const inlineVal = splitIdx >= 0 ? arg.slice(splitIdx + 1) : undefined;

      if (isPsCmdlet) {
        const psKind = classifyPsParam(exe, lowerFlagName);
        if (psKind === "ambiguous") {
          return {
            paths,
            blockedReason: `Ambiguous PowerShell parameter abbreviation ("${rawFlagName}") requires confirmation`,
          };
        }
        if (psKind === "pattern") {
          hasExplicitPattern = true;
          if (inlineVal === undefined) i += 1;
          continue;
        }
        if (psKind === "path") {
          const val = inlineVal ?? args[i + 1];
          if (val !== undefined) {
            const blocked = checkDangerousPathSyntax(val);
            if (blocked !== undefined) return { paths, blockedReason: blocked };
            paths.push(val);
            if (inlineVal === undefined) i += 1;
          }
          continue;
        }
        if (psKind === "non_path_value") {
          if (inlineVal === undefined) i += 1;
          continue;
        }
        continue;
      }

      // Attached short pattern/path flags for grep/egrep/fgrep/rg (`-f/etc/passwd`, `-efoo`).
      if (isSearch && (exe === "rg" || exe === "grep" || exe === "egrep" || exe === "fgrep")) {
        if (rawFlagName === "-e" || lowerFlagName === "--regexp") {
          hasExplicitPattern = true;
          if (inlineVal === undefined) i += 1;
          continue;
        }
        if (rawFlagName.startsWith("-e") && !rawFlagName.startsWith("--") && rawFlagName.length > 2) {
          hasExplicitPattern = true;
          continue;
        }
        if (rawFlagName.startsWith("-f") && !rawFlagName.startsWith("--") && rawFlagName.length > 2) {
          const val = arg.slice(2);
          const blocked = checkDangerousPathSyntax(val);
          if (blocked !== undefined) return { paths, blockedReason: blocked };
          paths.push(val);
          hasExplicitPattern = true;
          continue;
        }
      }

      if (pathValueFlags?.has(rawFlagName) || pathValueFlags?.has(lowerFlagName)) {
        const val = inlineVal ?? args[i + 1];
        if (val !== undefined) {
          const blocked = checkDangerousPathSyntax(val);
          if (blocked !== undefined) return { paths, blockedReason: blocked };
          paths.push(val);
          if (inlineVal === undefined) i += 1;
        }
        if (isSearch && (rawFlagName === "-f" || lowerFlagName === "--file")) {
          hasExplicitPattern = true;
        }
        continue;
      }

      if (nonPathValueFlags?.has(rawFlagName) || nonPathValueFlags?.has(lowerFlagName)) {
        if (inlineVal === undefined) i += 1;
        continue;
      }

      // Also catch `cat` using PowerShell `-pa` / `-lit` abbreviations.
      if (exe === "cat" && lowerFlagName.length >= 3 && "-literalpath".startsWith(lowerFlagName)) {
        const val = inlineVal ?? args[i + 1];
        if (val !== undefined) {
          const blocked = checkDangerousPathSyntax(val);
          if (blocked !== undefined) return { paths, blockedReason: blocked };
          paths.push(val);
          if (inlineVal === undefined) i += 1;
        }
        continue;
      }
      if (exe === "cat" && (lowerFlagName === "-pa" || lowerFlagName === "-pat")) {
        const val = inlineVal ?? args[i + 1];
        if (val !== undefined) {
          const blocked = checkDangerousPathSyntax(val);
          if (blocked !== undefined) return { paths, blockedReason: blocked };
          paths.push(val);
          if (inlineVal === undefined) i += 1;
        }
        continue;
      }

      // Unknown flags fail safe: do NOT skip the following token so positional paths are always checked.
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
    re: /(?:^|[;&|\r\n(])\s*(?:(?:sudo|doas|nohup|time|command|env)\s+(?:-[^\s;|&]+\s+)*)?(?:(?:cmd(?:\.exe)?\s+\/[ck]\s+["']?))?(?:["']?(?:[a-z]:)?[^\s;|&"'()]*[\\/])?(?:format(?:\.com|\.exe)?(?=\s|$|["'])|diskpart(?:\.exe)?\b|bcdedit(?:\.exe)?\b)/i,
    reason: "Destructive disk/boot utility",
  },
  {
    re: /(?:^|[;&|\r\n(])\s*(?:(?:sudo|doas|nohup|time|command|env)\s+(?:-[^\s;|&]+\s+)*)?(?:(?:cmd(?:\.exe)?\s+\/[ck]\s+["']?))?(?:["']?(?:[a-z]:)?[^\s;|&"'()]*[\\/])?(?:shutdown(?:\.exe)?\b|restart-computer\b|stop-computer\b)/i,
    reason: "System shutdown/restart command",
  },
  {
    re: /(?:^|[;&|\r\n(])\s*(?:(?:sudo|doas|nohup|time|command|env)\s+(?:-[^\s;|&]+\s+)*)?(?:["']?(?:[a-z]:)?[^\s;|&"'()]*[\\/])?mkfs(?:\.[a-z0-9]+)?\b/i,
    reason: "Filesystem formatting command",
  },
  { re: /\bdd\s+[^\n]*\bof=\/dev\//i, reason: "Raw block-device write via dd" },
  {
    re: /\brm\s+[^\n]*(?:(?<![a-z0-9-])-[a-z]*r[a-z]*f|(?<![a-z0-9-])-[a-z]*f[a-z]*r|(?<![a-z0-9-])-[a-z]*r\b[^\n]*(?<![a-z0-9-])-[a-z]*f\b|(?<![a-z0-9-])-[a-z]*f\b[^\n]*(?<![a-z0-9-])-[a-z]*r\b|--recursive[^\n]*--force|--force[^\n]*--recursive)[^\n]*\s+(?:\/+(?:\.|\*)?(?:\s|$|["';|&])|~(?:[\\/]\*?)?(?:\s|$|["';|&])|\$\{?HOME\}?(?:[\\/]\*?)?(?:\s|$|["';|&])|[a-z]:[\\/](?:\*?(?:\s|$|["';|&])))/i,
    reason: "Recursive forced deletion of root/home path",
  },
  {
    re: /\b(?:remove-item|ri|del|erase|rd|rmdir)\b[^\n]*(?:(?<![a-z0-9-])-(?:r|re|rec\w*)\b[^\n]*(?<![a-z0-9-])-fo\w*|(?<![a-z0-9-])-fo\w*[^\n]*(?<![a-z0-9-])-(?:r|re|rec\w*)\b)[^\n]*(?:[a-z]:[\\/](?:\s|$|\*|["'])|\/+(?:\s|$|\*|["']))/i,
    reason: "Recursive forced deletion of drive root",
  },
  {
    re: /\b(?:curl|wget|irm|iwr|invoke-webrequest|invoke-restmethod)\b[^\n]*\|\s*(?:&\s*)?(?:(?:sudo|doas|env|command)\s+(?:-[^\s;|&]+\s+)*)?(?:[^\n|]*[\\/])?(?:sh|bash|zsh|dash|fish|pwsh|powershell|iex|invoke-expression|python\d*(?:\.\d+)*|node\d*|perl\d*|ruby\d*|php\d*)\b/i,
    reason: "Remote download piped directly into shell execution",
  },
  {
    re: /(?:^|[;&|\r\n(])\s*(?:(?:cmd(?:\.exe)?\s+\/[ck]\s+["']?))?(?:["']?(?:[a-z]:)?[^\s;|&"'()]*[\\/])?(?:mshta|rundll32|regsvr32)(?:\.exe)?\b/i,
    reason: "Windows LOLBin execution",
  },
  { re: /\bcertutil(?:\.exe)?\b[^\n]*[-/]urlcache\b/i, reason: "Windows certutil download abuse" },
  { re: /\breg(?:\.exe)?\s+delete\b/i, reason: "Windows Registry deletion" },
];

const RAW_OPAQUE_HIGH_PATTERNS: Array<{ re: RegExp; reason: string }> = [
  {
    re: /\brm\s+[^\n]*(?:(?<![a-z0-9-])-[a-z]*r[a-z]*f|(?<![a-z0-9-])-[a-z]*f[a-z]*r|(?<![a-z0-9-])-[a-z]*r\b[^\n]*(?<![a-z0-9-])-[a-z]*f\b|(?<![a-z0-9-])-[a-z]*f\b[^\n]*(?<![a-z0-9-])-[a-z]*r\b|--recursive[^\n]*--force|--force[^\n]*--recursive)/i,
    reason: "Recursive forced delete (rm -rf)",
  },
  {
    re: /\b(?:remove-item|ri|del|erase|rd|rmdir)\b[^\n]*(?:(?<![a-z0-9-])-(?:r|re|rec\w*)\b[^\n]*(?<![a-z0-9-])-fo\w*|(?<![a-z0-9-])-fo\w*[^\n]*(?<![a-z0-9-])-(?:r|re|rec\w*)\b)/i,
    reason: "Recursive forced delete (Remove-Item -Recurse -Force)",
  },
  { re: /\b(?:del|erase)\b[^\n]*\/[fq]/i, reason: "Forced delete (del /f)" },
  { re: /\b(?:rd|rmdir)\b[^\n]*\/s/i, reason: "Recursive directory removal (rd /s)" },
  { re: /\bgit\s+(?:[^\n]*\s)?reset\s+--hard\b/i, reason: "Destructive git reset --hard" },
  {
    re: /\bgit\s+(?:[^\n]*\s)?push\b[^\n]*(?:--force(?:-with-lease(?:=[^\s]+)?|-if-includes)?|(?<![a-z0-9-])-[a-z]*f\b|\s\+[^\s]+)/i,
    reason: "Force git push",
  },
  { re: /\bgit\s+(?:[^\n]*\s)?clean\b[^\n]*(?<![a-z0-9-])-[a-z]*f/i, reason: "Destructive git clean -f" },
  {
    re: /\b(?:start-process|saps|invoke-item|ii)\b[^\n]*(?:https?:\/\/|file:\/\/|mailto:)/i,
    reason: "ShellExecute URL launch",
  },
  {
    re: /\b(?:chmod\s+(?:0*777|(?:[ugoa]*a[ugoa]*|ugo)\+rwx|=rwx)\b|takeown\b|icacls\b[^\n]*\/grant)/i,
    reason: "Broad permission/ownership modification",
  },
  {
    re: /\b(?:(?:pwsh|powershell)(?:\.exe)?\b[^\n]*\s-(?:e|en|enc|enco|encod|encode|encoded|encodedc|encodedcommand)\b|(?:iex|invoke-expression)\b)/i,
    reason: "Encoded or nested shell execution",
  },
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
  "python",
  "python3",
  "py",
  "node",
  "perl",
  "ruby",
  "php",
  "deno",
  "bun",
]);
const PS_REMOVE_ITEM_ALIASES = new Set(["remove-item", "ri", "del", "erase", "rd", "rmdir"]);

function isRootOrHomeTarget(arg: string): boolean {
  const t = arg.trim().replace(/^["']|["']$/g, "");
  if (t === "") return false;
  const collapsed = t.replace(/\/+/g, "/");
  if (collapsed === "/" || collapsed === "/*" || collapsed === "/." || collapsed === "/./") return true;
  if (
    collapsed === "~" ||
    collapsed === "~/" ||
    collapsed === "~/*" ||
    collapsed === "~\\" ||
    collapsed === "~\\*" ||
    collapsed === "$HOME" ||
    collapsed === "$HOME/" ||
    collapsed === "$HOME/*" ||
    /^\$\{HOME\}(?:\/\*?)?$/.test(collapsed)
  ) {
    return true;
  }
  return /^[a-z]:[\\/]*(?:\*|\.)?$/i.test(t);
}

function findGitSubcommand(lowerArgs: readonly string[]): { sub: string; rest: string[] } {
  const twoTokenFlags = new Set([
    "-c",
    "--git-dir",
    "--work-tree",
    "--config-env",
    "--namespace",
    "--attr-source",
    "--super-prefix",
    "--exec-path",
  ]);
  let i = 0;
  while (i < lowerArgs.length) {
    const a = lowerArgs[i] ?? "";
    if (!a.startsWith("-")) break;
    if (twoTokenFlags.has(a)) {
      i += 2;
    } else {
      i += 1;
    }
  }
  return { sub: lowerArgs[i] ?? "", rest: lowerArgs.slice(i + 1) };
}

const MAX_NESTED_SHELL_DEPTH = 3;
const OPAQUE_WRAPPERS = new Set(["sudo", "doas", "nohup", "env", "time", "nice", "command", "builtin", "exec"]);

/**
 * Unescapes shell-specific obfuscation strictly according to `shell`:
 * - PowerShell (`powershell` / `pwsh`): strips backtick `` ` `` escapes outside single quotes; NEVER strips `\`.
 * - CMD (`cmd`): strips caret `^` escapes outside double quotes and adjacent empty `""`; NEVER strips `\`.
 * - POSIX/Bash (`bash` / `wsl` / other): strips backslash `\` escapes outside single quotes (and POSIX double-quote escapes).
 */
export function unescapeCommandForShell(raw: string, shell: ShellFlavor): string {
  const isPowerShell = shell === "powershell" || shell === "pwsh";
  const isCmd = shell === "cmd";
  let out = "";
  let inSingle = false;
  let inDouble = false;

  for (let i = 0; i < raw.length; i += 1) {
    const ch = raw[i] ?? "";
    if (isPowerShell) {
      if (ch === "'" && !inDouble) {
        if (inSingle && raw[i + 1] === "'") {
          out += "''";
          i += 1;
        } else {
          inSingle = !inSingle;
          out += ch;
        }
        continue;
      }
      if (ch === '"' && !inSingle) {
        inDouble = !inDouble;
        out += ch;
        continue;
      }
      if (ch === "`" && !inSingle) {
        const next = raw[i + 1];
        if (next === "\r" && raw[i + 2] === "\n") {
          i += 2;
          continue;
        }
        if (next === "\n") {
          i += 1;
          continue;
        }
        if (next !== undefined) {
          out += next;
          i += 1;
          continue;
        }
      }
      out += ch;
      continue;
    }

    if (isCmd) {
      if (ch === '"') {
        inDouble = !inDouble;
        out += ch;
        continue;
      }
      if (ch === "^" && !inDouble) {
        const next = raw[i + 1];
        if (next === "\r" && raw[i + 2] === "\n") {
          i += 2;
          continue;
        }
        if (next === "\n") {
          i += 1;
          continue;
        }
        if (next !== undefined) {
          out += next;
          i += 1;
          continue;
        }
      }
      out += ch;
      continue;
    }

    // POSIX / Bash / WSL
    if (ch === "'" && !inDouble) {
      inSingle = !inSingle;
      out += ch;
      continue;
    }
    if (ch === '"' && !inSingle) {
      inDouble = !inDouble;
      out += ch;
      continue;
    }
    if (ch === "\\" && !inSingle) {
      const next = raw[i + 1];
      if (next === "\r" && raw[i + 2] === "\n") {
        i += 2;
        continue;
      }
      if (next === "\n") {
        i += 1;
        continue;
      }
      if (inDouble) {
        if (next === '"' || next === "\\" || next === "$" || next === "`") {
          out += next;
          i += 1;
          continue;
        }
        out += ch;
        continue;
      }
      if (next !== undefined) {
        out += next;
        i += 1;
        continue;
      }
    }
    out += ch;
  }

  if (isCmd) {
    return out.replace(/(?<=[^\s;|&()])""|""(?=[^\s;|&()])/g, "");
  }
  if (!isPowerShell) {
    return out.replace(/(?<=[^\s;|&()])(?:""|'')|(?:""|'')(?=[^\s;|&()])/g, "");
  }
  return out;
}

function findMatchingDelimiter(
  raw: string,
  openIdx: number,
  openChar: string,
  closeChar: string,
  shell: ShellFlavor,
): number {
  const isPowerShell = shell === "powershell" || shell === "pwsh";
  const isCmd = shell === "cmd";
  let depth = 0;
  let inSingle = false;
  let inDouble = false;

  for (let i = openIdx; i < raw.length; i += 1) {
    const ch = raw[i] ?? "";
    if (isPowerShell) {
      if (ch === "'" && !inDouble) {
        if (inSingle && raw[i + 1] === "'") {
          i += 1;
        } else {
          inSingle = !inSingle;
        }
        continue;
      }
      if (ch === '"' && !inSingle) {
        inDouble = !inDouble;
        continue;
      }
      if (ch === "`" && !inSingle) {
        i += 1;
        continue;
      }
    } else if (isCmd) {
      if (ch === '"') {
        inDouble = !inDouble;
        continue;
      }
      if (ch === "^" && !inDouble) {
        i += 1;
        continue;
      }
    } else {
      if (ch === "'" && !inDouble) {
        inSingle = !inSingle;
        continue;
      }
      if (ch === '"' && !inSingle) {
        inDouble = !inDouble;
        continue;
      }
      if (ch === "\\" && !inSingle) {
        i += 1;
        continue;
      }
    }

    if (inSingle || inDouble) continue;
    if (ch === openChar) {
      depth += 1;
    } else if (ch === closeChar) {
      depth -= 1;
      if (depth === 0) return i;
    }
  }
  return -1;
}

function splitTopLevelCommandParts(raw: string, shell: ShellFlavor): { parts: string[]; embedded: string[] } {
  const isPowerShell = shell === "powershell" || shell === "pwsh";
  const isCmd = shell === "cmd";
  const parts: string[] = [];
  const embedded: string[] = [];
  let current = "";
  let inSingle = false;
  let inDouble = false;

  const flush = (): void => {
    const trimmed = current.trim();
    if (trimmed !== "") parts.push(trimmed);
    current = "";
  };

  for (let i = 0; i < raw.length; i += 1) {
    const ch = raw[i] ?? "";
    const next = raw[i + 1];

    if (isPowerShell) {
      if (ch === "'" && !inDouble) {
        if (inSingle && next === "'") {
          current += "''";
          i += 1;
        } else {
          inSingle = !inSingle;
          current += ch;
        }
        continue;
      }
      if (ch === '"' && !inSingle) {
        inDouble = !inDouble;
        current += ch;
        continue;
      }
      if (ch === "`" && !inSingle) {
        current += ch;
        if (next !== undefined) {
          current += next;
          i += 1;
        }
        continue;
      }
    } else if (isCmd) {
      if (ch === '"') {
        inDouble = !inDouble;
        current += ch;
        continue;
      }
      if (ch === "^" && !inDouble) {
        current += ch;
        if (next !== undefined) {
          current += next;
          i += 1;
        }
        continue;
      }
    } else {
      if (ch === "'" && !inDouble) {
        inSingle = !inSingle;
        current += ch;
        continue;
      }
      if (ch === '"' && !inSingle) {
        inDouble = !inDouble;
        current += ch;
        continue;
      }
      if (ch === "\\" && !inSingle) {
        current += ch;
        if (next !== undefined) {
          current += next;
          i += 1;
        }
        continue;
      }
    }

    // Extract `$(...)` command substitutions outside single quotes (works in Bash & PowerShell, even inside `"..."`).
    if (!inSingle && !isCmd && ch === "$" && next === "(") {
      const closeIdx = findMatchingDelimiter(raw, i + 1, "(", ")", shell);
      if (closeIdx > i + 1) {
        const inner = raw.slice(i + 2, closeIdx).trim();
        if (inner !== "") embedded.push(inner);
        current += raw.slice(i, closeIdx + 1);
        i = closeIdx;
        continue;
      }
    }

    // Extract POSIX backtick command substitutions `` `...` `` outside single quotes (NEVER for PowerShell!).
    if (!inSingle && !isPowerShell && !isCmd && ch === "`") {
      let closeIdx = -1;
      for (let j = i + 1; j < raw.length; j += 1) {
        if (raw[j] === "\\") {
          j += 1;
          continue;
        }
        if (raw[j] === "`") {
          closeIdx = j;
          break;
        }
      }
      if (closeIdx > i + 1) {
        const inner = raw.slice(i + 1, closeIdx).trim();
        if (inner !== "") embedded.push(inner);
        current += raw.slice(i, closeIdx + 1);
        i = closeIdx;
        continue;
      }
    }

    if (inSingle || inDouble) {
      current += ch;
      continue;
    }

    // Extract subshell `(...)` or brace group `{...}` when appearing at command/separator position.
    if (ch === "(" || ch === "{") {
      const closeChar = ch === "(" ? ")" : "}";
      const closeIdx = findMatchingDelimiter(raw, i, ch, closeChar, shell);
      if (closeIdx > i) {
        const inner = raw.slice(i + 1, closeIdx).trim();
        if (inner !== "") embedded.push(inner);
        current += raw.slice(i, closeIdx + 1);
        i = closeIdx;
        continue;
      }
    }

    if ((ch === "&" && next === "&") || (ch === "|" && next === "|")) {
      flush();
      i += 1;
      continue;
    }
    if (ch === "|" || ch === ";" || ch === "\r" || ch === "\n") {
      flush();
      continue;
    }
    if (ch === "&" && raw[i - 1] !== ">" && next !== ">") {
      flush();
      continue;
    }
    current += ch;
  }

  flush();
  return { parts, embedded };
}

function tokenizeShellWords(part: string, shell: ShellFlavor): string[] {
  const isPowerShell = shell === "powershell" || shell === "pwsh";
  const isCmd = shell === "cmd";
  const words: string[] = [];
  let cur = "";
  let hasToken = false;
  let inSingle = false;
  let inDouble = false;

  const push = (): void => {
    if (hasToken) {
      words.push(cur);
      cur = "";
      hasToken = false;
    }
  };

  for (let i = 0; i < part.length; i += 1) {
    const ch = part[i] ?? "";
    const next = part[i + 1];

    if (isPowerShell) {
      if (ch === "'" && !inDouble) {
        if (inSingle && next === "'") {
          cur += "'";
          hasToken = true;
          i += 1;
        } else {
          inSingle = !inSingle;
          hasToken = true;
        }
        continue;
      }
      if (ch === '"' && !inSingle) {
        inDouble = !inDouble;
        hasToken = true;
        continue;
      }
      if (ch === "`" && !inSingle) {
        if (next === "\r" && part[i + 2] === "\n") {
          i += 2;
          continue;
        }
        if (next === "\n") {
          i += 1;
          continue;
        }
        if (next !== undefined) {
          cur += next;
          hasToken = true;
          i += 1;
          continue;
        }
      }
    } else if (isCmd) {
      if (ch === '"') {
        inDouble = !inDouble;
        hasToken = true;
        continue;
      }
      if (ch === "^" && !inDouble) {
        if (next === "\r" && part[i + 2] === "\n") {
          i += 2;
          continue;
        }
        if (next === "\n") {
          i += 1;
          continue;
        }
        if (next !== undefined) {
          cur += next;
          hasToken = true;
          i += 1;
          continue;
        }
      }
    } else {
      if (ch === "'" && !inDouble) {
        inSingle = !inSingle;
        hasToken = true;
        continue;
      }
      if (ch === '"' && !inSingle) {
        inDouble = !inDouble;
        hasToken = true;
        continue;
      }
      if (ch === "\\" && !inSingle) {
        if (next === "\r" && part[i + 2] === "\n") {
          i += 2;
          continue;
        }
        if (next === "\n") {
          i += 1;
          continue;
        }
        if (inDouble) {
          if (next === '"' || next === "\\" || next === "$" || next === "`") {
            cur += next;
            hasToken = true;
            i += 1;
            continue;
          }
          cur += ch;
          hasToken = true;
          continue;
        }
        if (next !== undefined) {
          cur += next;
          hasToken = true;
          i += 1;
          continue;
        }
      }
    }

    if (!inSingle && !inDouble && /\s/.test(ch)) {
      push();
      continue;
    }
    cur += ch;
    hasToken = true;
  }

  push();
  return words;
}

export interface NestedShellPayload {
  encoded: boolean;
  payload: string | undefined;
  childShell: ShellFlavor;
}

export function extractNestedShellPayload(exe: string, tokens: readonly string[]): NestedShellPayload | null {
  const args = tokens.slice(1);
  if (exe === "iex" || exe === "invoke-expression") {
    return { encoded: false, payload: args.join(" "), childShell: "powershell" };
  }
  if (exe === "pwsh" || exe === "powershell") {
    const childShell: ShellFlavor = exe === "pwsh" ? "pwsh" : "powershell";
    for (let i = 0; i < args.length; i++) {
      const lower = (args[i] ?? "").toLowerCase();
      if (lower === "-e" || lower === "-ec" || (lower.length >= 3 && "-encodedcommand".startsWith(lower))) {
        return { encoded: true, payload: args[i + 1], childShell };
      }
      if (lower === "-c" || (lower.length >= 4 && "-command".startsWith(lower))) {
        return { encoded: false, payload: args.slice(i + 1).join(" "), childShell };
      }
    }
    return null;
  }
  if (exe === "cmd") {
    for (let i = 0; i < args.length; i++) {
      const raw = args[i] ?? "";
      const lower = raw.toLowerCase();
      if (lower === "/c" || lower === "/k") {
        return { encoded: false, payload: args.slice(i + 1).join(" "), childShell: "cmd" };
      }
      if ((lower.startsWith("/c") || lower.startsWith("/k")) && raw.length > 2) {
        return { encoded: false, payload: [raw.slice(2), ...args.slice(i + 1)].join(" "), childShell: "cmd" };
      }
    }
    return null;
  }
  if (exe === "sh" || exe === "bash" || exe === "zsh" || exe === "dash" || exe === "fish") {
    for (let i = 0; i < args.length; i++) {
      const raw = args[i] ?? "";
      if (raw === "--") break;
      if (raw === "-c" || (raw.startsWith("-") && !raw.startsWith("--") && raw.includes("c"))) {
        return { encoded: false, payload: args[i + 1], childShell: "bash" };
      }
    }
    return null;
  }
  if (exe === "wsl") {
    for (let i = 0; i < args.length; i++) {
      const raw = args[i] ?? "";
      const lower = raw.toLowerCase();
      if (lower === "-e" || lower === "--exec" || raw === "--") {
        const rest = args.slice(i + 1).join(" ");
        return rest === "" ? null : { encoded: false, payload: rest, childShell: "bash" };
      }
    }
    return null;
  }
  return null;
}

/** Decodes PowerShell UTF-16LE base64 `-EncodedCommand` payload for deny/danger inspection (best-effort, fail-safe). */
export function decodeNestedShellPayload(nested: NestedShellPayload): string | undefined {
  if (nested.payload === undefined) return undefined;
  if (!nested.encoded) return nested.payload;
  const trimmed = nested.payload.trim();
  if (trimmed === "" || !/^[A-Za-z0-9+/=]+$/.test(trimmed)) return nested.payload;
  try {
    const buf = Buffer.from(trimmed, "base64");
    if (buf.length >= 2 && buf.length % 2 === 0) {
      const decoded = buf.toString("utf16le").replace(/\0/g, "").trim();
      if (decoded !== "") return decoded;
    }
  } catch {
    // Fall back to raw string.
  }
  return nested.payload;
}

/**
 * Extracts coarse candidate subcommands from an opaque raw shell command for explicit `deny`-rule matching
 * and danger inspection: handles shell-specific unescaping, quote splicing, `$(...)`/`(...)`/`{...}`/`` `...` ``,
 * leading `ENV=val` assignments, wrappers (`sudo`/`env`/`nohup`...), and nested `bash -c`/`pwsh -Command`/`cmd /c`.
 */
export function extractOpaqueSubcommands(
  rawCommand: string,
  shell: ShellFlavor,
  depth = 0,
): Array<{ executable: string; tokens: string[] }> {
  if (depth > MAX_NESTED_SHELL_DEPTH || rawCommand.trim() === "") return [];
  const { parts, embedded } = splitTopLevelCommandParts(rawCommand, shell);
  const out: Array<{ executable: string; tokens: string[] }> = [];

  for (const part of parts) {
    const words = tokenizeShellWords(part, shell);
    if (words.length === 0) continue;

    // Strip leading invocation operators (`&`, `.`, `!`) and leading `ENV=val` assignments.
    let idx = 0;
    while (idx < words.length) {
      const w = words[idx] ?? "";
      if (w === "&" || w === "." || w === "!" || /^[A-Za-z_][A-Za-z0-9_]*=/.test(w)) {
        idx += 1;
        continue;
      }
      break;
    }
    const slice = words.slice(idx);
    if (slice.length === 0) continue;

    const pushAndRecurse = (tokensSlice: string[]): void => {
      if (tokensSlice.length === 0) return;
      const exe = normalizeCommandToken(tokensSlice[0] ?? "");
      if (exe === "") return;
      const candidate = { executable: exe, tokens: [exe, ...tokensSlice.slice(1)] };
      out.push(candidate);

      if (depth < MAX_NESTED_SHELL_DEPTH) {
        const nested = extractNestedShellPayload(exe, candidate.tokens);
        if (nested !== null) {
          const decoded = decodeNestedShellPayload(nested);
          if (decoded !== undefined && decoded.trim() !== "") {
            out.push(...extractOpaqueSubcommands(decoded, nested.childShell, depth + 1));
          }
        }
      }
    };

    pushAndRecurse(slice);

    // Unwrap stacked wrappers (`sudo`, `doas`, `nohup`, `env`, `time`, `nice`, `command`, `builtin`, `exec`).
    let cursor = slice;
    for (let wrap = 0; wrap < MAX_WRAPPER_DEPTH && cursor.length > 1; wrap += 1) {
      const exe = normalizeCommandToken(cursor[0] ?? "");
      if (!OPAQUE_WRAPPERS.has(exe)) break;
      let innerIdx = 1;
      while (innerIdx < cursor.length) {
        const tok = cursor[innerIdx] ?? "";
        if (tok === "--") {
          innerIdx += 1;
          break;
        }
        if (tok.startsWith("-") || /^[A-Za-z_][A-Za-z0-9_]*=/.test(tok)) {
          innerIdx += 1;
          continue;
        }
        break;
      }
      if (innerIdx >= cursor.length) break;
      cursor = cursor.slice(innerIdx);
      pushAndRecurse(cursor);
    }
  }

  if (depth < MAX_NESTED_SHELL_DEPTH) {
    for (const inner of embedded) {
      out.push(...extractOpaqueSubcommands(inner, shell, depth + 1));
    }
  }

  return out;
}

function scanRawForDanger(
  raw: string,
  shell: ShellFlavor,
  add: (reason: string, sev: "high" | "critical") => void,
  depth = 0,
): void {
  const unescaped = unescapeCommandForShell(raw, shell);
  const candidates = unescaped === raw ? [raw] : [raw, unescaped];
  for (const text of candidates) {
    for (const { re, reason } of RAW_OPAQUE_CRITICAL_PATTERNS) {
      if (re.test(text)) add(reason, "critical");
    }
    for (const { re, reason } of RAW_OPAQUE_HIGH_PATTERNS) {
      if (re.test(text)) add(reason, "high");
    }
  }
  if (depth >= MAX_NESTED_SHELL_DEPTH) return;
  for (const sub of extractOpaqueSubcommands(raw, shell, depth)) {
    const joined = sub.tokens.join(" ");
    for (const { re, reason } of RAW_OPAQUE_CRITICAL_PATTERNS) {
      if (re.test(joined)) add(reason, "critical");
    }
    for (const { re, reason } of RAW_OPAQUE_HIGH_PATTERNS) {
      if (re.test(joined)) add(reason, "high");
    }
    const nested = extractNestedShellPayload(sub.executable, sub.tokens);
    if (nested !== null) {
      add("Encoded or nested shell execution", "high");
      const decoded = decodeNestedShellPayload(nested);
      if (decoded !== undefined && decoded.trim() !== "") {
        scanRawForDanger(decoded, nested.childShell, add, depth + 1);
      }
    }
  }
}

function detectDanger(rawCommand: string, segments: readonly ParsedCommandSegment[], shell: ShellFlavor): DangerReport {
  const reasons: string[] = [];
  let severity: "high" | "critical" = "high";
  const add = (reason: string, sev: "high" | "critical"): void => {
    if (sev === "critical") severity = "critical";
    if (!reasons.includes(reason)) reasons.push(reason);
  };

  if (segments.length === 0) {
    // Opaque / CMD fallback: shell-specific unescaping + recursive nested shell scanning (NEVER strips `\` on PS/CMD!).
    scanRawForDanger(rawCommand, shell, add, 0);
    return { dangerous: reasons.length > 0, severity, reasons };
  }

  // Structural detection on parsed segments (eliminates false positives on `Format-Table`, `git log --format=%H`, `pnpm run format`!).
  let sawDownloader = false;
  for (const seg of segments) {
    const exe = seg.executable;
    const lowerArgs = seg.tokens.slice(1).map((a) => a.toLowerCase());

    if (DOWNLOAD_EXECUTABLES.has(exe)) {
      sawDownloader = true;
    } else if (sawDownloader && (SHELL_EXECUTABLES.has(exe) || VERSIONED_INTERPRETER_RE.test(exe))) {
      add("Remote download piped directly into shell execution", "critical");
    }

    const nested = extractNestedShellPayload(exe, seg.tokens);
    if (nested !== null) {
      add("Encoded or nested shell execution", "high");
      const decoded = decodeNestedShellPayload(nested);
      if (decoded !== undefined && decoded.trim() !== "") {
        scanRawForDanger(decoded, nested.childShell, add, 1);
      }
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
    } else if (exe === "certutil" && lowerArgs.some((a) => a === "-urlcache" || a === "/urlcache")) {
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
    } else if (PS_REMOVE_ITEM_ALIASES.has(exe)) {
      // PowerShell allows `del`/`erase`/`rd`/`rmdir`/`ri` aliases of `Remove-Item` and short prefixes `-r` / `-fo`.
      const hasPsR = lowerArgs.some((a) => a.length >= 2 && "-recurse".startsWith(a));
      const hasPsF = lowerArgs.some((a) => a.length >= 3 && "-force".startsWith(a));
      if (hasPsR && hasPsF) {
        const targets = seg.tokens.slice(1).filter((a) => !a.startsWith("-") && !a.startsWith("/"));
        if (targets.some(isRootOrHomeTarget)) {
          add("Recursive forced deletion of drive root", "critical");
        } else {
          add("Recursive forced delete (Remove-Item -Recurse -Force)", "high");
        }
      } else if (
        (exe === "del" || exe === "erase") &&
        lowerArgs.some((a) => /^\/(?:[fq](?:\/|$)|.*\/[fq](?:\/|$))/i.test(a) || a === "/f" || a === "/q")
      ) {
        add("Forced delete (del /f)", "high");
      } else if (
        (exe === "rd" || exe === "rmdir") &&
        lowerArgs.some((a) => a === "/s" || /^\/(?:s(?:\/|$)|.*\/s(?:\/|$))/i.test(a))
      ) {
        add("Recursive directory removal (rd /s)", "high");
      }
    } else if (exe === "git") {
      const { sub, rest } = findGitSubcommand(lowerArgs);
      if (sub === "reset" && rest.includes("--hard")) {
        add("Destructive git reset --hard", "high");
      } else if (
        sub === "push" &&
        rest.some(
          (a) =>
            a === "--force" ||
            a === "--force-with-lease" ||
            a.startsWith("--force-with-lease=") ||
            a === "--force-if-includes" ||
            (a.startsWith("-") && !a.startsWith("--") && a.includes("f")) ||
            (a.startsWith("+") && a.length > 1),
        )
      ) {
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
      (exe === "chmod" &&
        lowerArgs.some((a) => /^0*777$/.test(a) || /^(?:[ugoa]*a[ugoa]*|ugo)\+rwx$/.test(a) || a === "=rwx")) ||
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
    if (sub === undefined || !/^[a-z0-9]/i.test(sub)) return null;
    if (sub === "run" || sub === "exec" || sub === "dlx") {
      const script = tokens[2];
      if (script === undefined || !/^[a-z0-9]/i.test(script)) return null;
      const candidate = [exe, sub, script];
      return isBannedPrefix(candidate) ? null : candidate;
    }
    const candidate = [exe, sub];
    return isBannedPrefix(candidate) ? null : candidate;
  }

  // Git / cargo / go / dotnet / uv / docker: require subcommand (never suggest read-only git subcommands that failed flag checks!).
  if (exe === "git" || exe === "cargo" || exe === "go" || exe === "dotnet" || exe === "uv" || exe === "docker") {
    const sub = tokens[1];
    if (sub === undefined || !/^[a-z0-9]/i.test(sub)) return null;
    if (exe === "git" && (SAFE_GIT_SUBCOMMANDS.has(sub.toLowerCase()) || sub.toLowerCase() === "cat-file")) {
      return null;
    }
    const candidate = [exe, sub];
    return isBannedPrefix(candidate) ? null : candidate;
  }

  // Single-token tools (e.g. `vitest`, `pytest`, `biome`, `eslint`) if not banned.
  if (!isBannedPrefix([exe])) {
    const sub = tokens[1];
    if (sub !== undefined && /^[a-z0-9][a-z0-9_-]*$/i.test(sub)) {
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
    danger: detectDanger(command, [], shell),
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

  let rawCommands: Array<{ raw: string; rawTokens: string[]; receivesPipeInput?: boolean }>;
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
    const safeReadOnly = isSafeReadOnlySegment(unwrapped.executable, unwrapped.tokens, unwrapped.unwrappedFrom, {
      isPowerShell,
      receivesPipeInput: cmd.receivesPipeInput === true,
    });
    segments.push({
      raw: cmd.raw,
      executable: unwrapped.executable,
      tokens: unwrapped.tokens,
      ...(unwrapped.unwrappedFrom.length > 0 ? { unwrappedFrom: unwrapped.unwrappedFrom } : {}),
      ...(cmd.receivesPipeInput ? { receivesPipeInput: true } : {}),
      safeReadOnly,
    });
  }

  const danger = detectDanger(command, segments, shell);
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
