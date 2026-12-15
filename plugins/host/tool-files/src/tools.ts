// Built-in file & search tools: `read` (files + session-owned resources + images), `list`, `glob`, `grep`, `write`, `edit`.

import { createHash } from "node:crypto";
import { createReadStream, type Dirent } from "node:fs";
import { open, readdir, readFile, stat } from "node:fs/promises";
import { dirname, join, relative } from "node:path";
import { isId, type JsonObject, type SessionId } from "@sokami/contracts";
import type { ResourceService } from "@sokami/host-resources";
import type { ToolDefinition, ToolExecutionContext, ToolResult, ToolService } from "@sokami/host-tools";
import {
  atomicWriteBytes,
  decodeTextStrict,
  encodeTextBytes,
  isLikelyBinary,
  runWithFileLocks,
  sha256Hex,
  type TextEncoding,
} from "@sokami/text-io";
import { z } from "zod";
import { applyEditsToText } from "./edit-engine.ts";
import { grepCollector, runRipgrep } from "./ripgrep.ts";

const DEFAULT_READ_LIMIT = 800;
const MAX_READ_LIMIT = 2000;
const MAX_READ_LINE_CHARS = 2000;
const MAX_READ_OUTPUT_BYTES = 48 * 1024;
const MAX_TEXT_FILE_BYTES = 10 * 1024 * 1024;
const MAX_IMAGE_FILE_BYTES = 25 * 1024 * 1024;
const MODEL_IMAGE_MAX_DIMENSION = 1568;
const MODEL_IMAGE_MAX_BYTES = 4 * 1024 * 1024;
const DEFAULT_IGNORE_DIRS = new Set([".git", "node_modules", ".next", ".nuxt", "dist", "out", "target", ".turbo"]);

export interface FileToolsDeps {
  tools: Pick<ToolService, "validatePath" | "isWithinRoot" | "classifyProtectedPath">;
  getResources?: () =>
    | Pick<ResourceService, "createFromBuffer" | "ensureImageVariant" | "get" | "isOwnedBySession" | "readBuffer">
    | undefined;
}

function isLikelyImageHeader(buf: Uint8Array): boolean {
  if (buf.byteLength < 12) return false;
  if (buf[0] === 0x89 && buf[1] === 0x50 && buf[2] === 0x4e && buf[3] === 0x47) return true;
  if (buf[0] === 0xff && buf[1] === 0xd8 && buf[2] === 0xff) return true;
  if (buf[0] === 0x47 && buf[1] === 0x49 && buf[2] === 0x46 && buf[3] === 0x38) return true;
  if (
    buf[0] === 0x52 &&
    buf[1] === 0x49 &&
    buf[2] === 0x46 &&
    buf[3] === 0x46 &&
    buf[8] === 0x57 &&
    buf[9] === 0x45 &&
    buf[10] === 0x42 &&
    buf[11] === 0x50
  ) {
    return true;
  }
  return false;
}

async function sniffFileHeader(filePath: string): Promise<Buffer> {
  const handle = await open(filePath, "r");
  try {
    const header = Buffer.alloc(16);
    const { bytesRead } = await handle.read(header, 0, 16, 0);
    return header.subarray(0, bytesRead);
  } finally {
    await handle.close().catch(() => {});
  }
}

function displayRel(absPath: string, cwd: string): string {
  const rel = relative(cwd, absPath);
  if (rel === "") return ".";
  if (!rel.startsWith("..") && !rel.includes(":")) return rel.replaceAll("\\", "/");
  return absPath;
}

function errResult(text: string): ToolResult {
  return { content: [{ type: "text", text }], isError: true, outcome: "error" };
}

function formatPaginatedText(
  label: string,
  text: string,
  offset: number,
  limit: number,
  maxBytes: number = MAX_READ_OUTPUT_BYTES,
):
  | { ok: true; formatted: string; endIndex: number; totalLines: number; byteLimited: boolean }
  | { ok: false; error: string } {
  const allLines = text.split(/\r?\n/);
  const totalLines = allLines.length;
  if (offset > totalLines && totalLines > 0) {
    return { ok: false, error: `Offset ${offset} is past end of "${label}" (${totalLines} lines).` };
  }
  const startIndex = offset - 1;
  const maxEndIndex = Math.min(totalLines, startIndex + limit);
  const formatted: string[] = [];
  let usedBytes = 0;
  let endIndex = startIndex;
  let byteLimited = false;
  for (let i = startIndex; i < maxEndIndex; i++) {
    const rawLine = allLines[i] ?? "";
    const clipped =
      rawLine.length > MAX_READ_LINE_CHARS ? `${rawLine.slice(0, MAX_READ_LINE_CHARS)}… [line truncated]` : rawLine;
    const entry = `L${i + 1}: ${clipped}`;
    const entryBytes = Buffer.byteLength(entry, "utf8") + 1;
    if (formatted.length > 0 && usedBytes + entryBytes > maxBytes) {
      byteLimited = true;
      break;
    }
    formatted.push(entry);
    usedBytes += entryBytes;
    endIndex = i + 1;
  }
  const capKiB = Math.max(1, Math.round(maxBytes / 1024));
  const limitNote = byteLimited ? ` (${capKiB} KiB output cap reached)` : "";
  const header = `[${label}: lines ${offset}-${endIndex} of ${totalLines}${limitNote}]`;
  const more =
    endIndex < totalLines
      ? `\n[${totalLines - endIndex} more lines remaining; pass offset=${endIndex + 1} to continue]`
      : "";
  return { ok: true, formatted: `${header}\n${formatted.join("\n")}${more}`, endIndex, totalLines, byteLimited };
}

const readParamsSchema = z
  .object({
    path: z.string().min(1).optional(),
    resourceId: z.string().min(1).optional(),
    offset: z.number().int().min(1).optional(),
    limit: z.number().int().min(1).max(MAX_READ_LIMIT).optional(),
  })
  .refine((data) => data.path !== undefined || data.resourceId !== undefined, "Provide either `path` or `resourceId`");

const listParamsSchema = z.object({
  path: z.string().min(1).optional(),
  depth: z.number().int().min(1).max(6).optional(),
  limit: z.number().int().min(1).max(1000).optional(),
  includeHidden: z.boolean().optional(),
});

const globParamsSchema = z.object({
  pattern: z.string().min(1),
  path: z.string().min(1).optional(),
  limit: z.number().int().min(1).max(1000).optional(),
});

const grepParamsSchema = z.object({
  pattern: z.string().min(1),
  path: z.string().min(1).optional(),
  glob: z.string().min(1).optional(),
  caseSensitive: z.boolean().optional(),
  fixedStrings: z.boolean().optional(),
  contextLines: z.number().int().min(0).max(10).optional(),
  limit: z.number().int().min(1).max(500).optional(),
});

const writeParamsSchema = z.object({
  path: z.string().min(1),
  content: z.string(),
});

const editParamsSchema = z.object({
  path: z.string().min(1),
  oldText: z.string().min(1),
  newText: z.string(),
  replaceAll: z.boolean().optional(),
});

/** Tracks `(mtimeMs, size, sha256, encoding)` of files read/written per session so `write` & `edit` protect manual modifications. */
interface ReadSnapshot {
  mtimeMs: number;
  size: number;
  sha256: string;
  encoding: TextEncoding;
  hasBom: boolean;
}

/** Creates the 6 built-in file and code-search tool definitions. */
export function createFileTools(deps: FileToolsDeps): ToolDefinition[] {
  const resolveTarget = (rawPath: string, ctx: ToolExecutionContext) => deps.tools.validatePath(rawPath, ctx.cwd);
  const readSnapshots = new Map<SessionId, Map<string, ReadSnapshot>>();

  const snapshotKey = (realPath: string): string => (process.platform === "win32" ? realPath.toLowerCase() : realPath);

  const recordReadSnapshot = (sessionId: SessionId, realPath: string, snap: ReadSnapshot): void => {
    let perSession = readSnapshots.get(sessionId);
    if (perSession === undefined) {
      perSession = new Map();
      readSnapshots.set(sessionId, perSession);
      // Keep bounded in long-running Hosts.
      if (readSnapshots.size > 128) {
        const oldest = readSnapshots.keys().next().value;
        if (oldest !== undefined) readSnapshots.delete(oldest);
      }
    }
    perSession.set(snapshotKey(realPath), snap);
  };

  const getReadSnapshot = (sessionId: SessionId, realPath: string): ReadSnapshot | undefined =>
    readSnapshots.get(sessionId)?.get(snapshotKey(realPath));

  const writeLocked = async (
    path: string,
    ctx: ToolExecutionContext,
    apply: (
      target: Extract<ReturnType<typeof resolveTarget>, { ok: true }>,
      publish: (content: string | Uint8Array, base?: Buffer) => Promise<string | null>,
    ) => Promise<ToolResult>,
  ): Promise<ToolResult> => {
    const before = resolveTarget(path, ctx);
    if (!before.ok) return errResult(before.message);
    return runWithFileLocks([before.realPath], async () => {
      ctx.signal.throwIfAborted();
      const current = resolveTarget(path, ctx);
      if (!current.ok) return errResult(current.message);
      if (current.realPath !== before.realPath)
        return errResult(`Target "${path}" changed while waiting to write. Read it again.`);
      const hashOnDisk = async () => {
        const hash = createHash("sha256");
        for await (const data of createReadStream(current.realPath, { signal: ctx.signal })) hash.update(data);
        return hash.digest("hex");
      };
      const conflict = new Error(`File "${path}" changed during the operation. Read it again before writing.`);
      try {
        return await apply(current, async (content, base) => {
          const expected = current.exists ? (base ? sha256Hex(base) : await hashOnDisk()) : null;
          const bytes = typeof content === "string" ? Buffer.from(content, "utf8") : content;
          await atomicWriteBytes(current.realPath, bytes, {
            createOnly: !current.exists,
            beforePublish: async () => {
              ctx.signal.throwIfAborted();
              const latest = resolveTarget(path, ctx);
              if (!latest.ok || latest.realPath !== current.realPath || latest.exists !== current.exists)
                throw conflict;
              if (latest.exists && (await hashOnDisk()) !== expected) throw conflict;
              ctx.signal.throwIfAborted();
            },
          });
          return expected;
        });
      } catch (error) {
        if (error === conflict) return errResult(conflict.message);
        throw error;
      }
    });
  };

  const isProtectedEntry = (absPath: string, ctx: ToolExecutionContext): boolean =>
    deps.tools.classifyProtectedPath(absPath, absPath, {
      workspaceRoot: ctx.workspaceRoot,
      sokamiDataRoot: ctx.sokamiDataRoot,
      allowedSessionWorkspace: ctx.cwd,
    }).protected;

  const readTool: ToolDefinition = {
    name: "read",
    description:
      "Read a text file with 1-based line numbers (paginated with offset/limit), inspect an image file (PNG/JPEG/GIF/WebP) when the active model supports vision, or inspect a session-owned resource by `resourceId` (e.g. offloaded tool outputs or large pastes).",
    category: "read",
    concurrency: "shared",
    selfManagedOutputBudget: true,
    parameters: {
      type: "object",
      properties: {
        path: { type: "string", description: "File path relative to workspace or absolute path." },
        resourceId: {
          type: "string",
          description: "Session-owned resource ID (`res_...`) to inspect (alternative to `path`).",
        },
        offset: { type: "integer", minimum: 1, description: "1-based starting line number (default 1)." },
        limit: {
          type: "integer",
          minimum: 1,
          maximum: MAX_READ_LIMIT,
          description: "Max lines to read (default 800, max 2000; also capped at 48 KiB on clean line boundaries).",
        },
      },
      additionalProperties: false,
    },
    describeTarget(args) {
      if (typeof args.resourceId === "string" && isId("res", args.resourceId)) {
        return { kind: "read_file", resourceId: args.resourceId, summary: `read resource ${args.resourceId}` };
      }
      // Pass the RAW path so permission guards inspect BOTH `lexicalPath` (e.g. symlink `.env`) and `realPath`!
      const p = typeof args.path === "string" ? args.path : "";
      return { kind: "read_file", ...(p !== "" ? { paths: [p] } : {}), summary: `read ${p}` };
    },
    async execute(args, ctx) {
      const parsed = readParamsSchema.safeParse(args);
      if (!parsed.success)
        return errResult(`Invalid arguments for read: ${parsed.error.issues[0]?.message ?? "invalid"}`);

      const offset = parsed.data.offset ?? 1;
      const limit = parsed.data.limit ?? DEFAULT_READ_LIMIT;

      // Branch A: session-owned resource ID read (offloaded tool output / pasted text / attachment)
      if (parsed.data.resourceId !== undefined) {
        if (!isId("res", parsed.data.resourceId)) {
          return errResult(`Invalid resourceId: "${parsed.data.resourceId}"`);
        }
        const resources = deps.getResources?.();
        if (resources === undefined) {
          return errResult("Resource reading requires the resources service to be active.");
        }
        if (!resources.isOwnedBySession(parsed.data.resourceId, ctx.sessionId)) {
          return errResult(`Resource "${parsed.data.resourceId}" does not belong to this session.`);
        }
        const meta = resources.get(parsed.data.resourceId);
        if (meta === undefined) {
          return errResult(`Resource not found: "${parsed.data.resourceId}"`);
        }
        const label = meta.filename ?? meta.id;
        if (meta.kind === "image") {
          if (!ctx.modelSupportsImages) {
            return errResult(`"${label}" is an image resource, but the current model does not support image inputs.`);
          }
          const variant = await resources.ensureImageVariant(meta.id, {
            maxDimension: MODEL_IMAGE_MAX_DIMENSION,
            maxBytes: MODEL_IMAGE_MAX_BYTES,
          });
          return {
            content: [
              {
                type: "text",
                text: `Image "${label}" (${variant.width}x${variant.height}, ${variant.mimeType}${variant.resized ? ", resized for model" : ""}).`,
              },
              { type: "image", mimeType: variant.mimeType, data: Buffer.from(variant.buffer).toString("base64") },
            ],
            isError: false,
            resourceIds: [meta.id],
            details: {
              resourceId: meta.id,
              path: label,
              isImage: true,
              width: variant.width,
              height: variant.height,
              mimeType: variant.mimeType,
            },
          };
        }
        if (meta.sizeBytes > MAX_TEXT_FILE_BYTES) {
          return errResult(`Resource "${label}" is too large to read as text (${meta.sizeBytes} bytes).`);
        }
        const buf = await resources.readBuffer(meta.id);
        if (isLikelyBinary(buf)) {
          return errResult(`Resource "${label}" appears to be binary and cannot be read as text.`);
        }
        const paged = formatPaginatedText(label, buf.toString("utf8"), offset, limit);
        if (!paged.ok) return errResult(paged.error);
        return {
          content: [{ type: "text", text: paged.formatted }],
          isError: false,
          details: {
            resourceId: meta.id,
            path: label,
            offset,
            endLine: paged.endIndex,
            totalLines: paged.totalLines,
          },
        };
      }

      // Branch B: filesystem path read
      const rawPath = parsed.data.path ?? "";
      const validated = resolveTarget(rawPath, ctx);
      if (!validated.ok) return errResult(validated.message);
      if (!validated.exists) return errResult(`File does not exist: ${rawPath}`);

      const info = await stat(validated.realPath);
      if (info.isDirectory()) {
        return errResult(`"${rawPath}" is a directory; use list instead.`);
      }

      // Sniff first 16 bytes BEFORE enforcing the 10 MiB text limit so 10-25 MiB 4K images can be downscaled!
      const header = await sniffFileHeader(validated.realPath);
      const isImage = isLikelyImageHeader(header);
      const maxAllowedBytes = isImage ? MAX_IMAGE_FILE_BYTES : MAX_TEXT_FILE_BYTES;
      if (info.size > maxAllowedBytes) {
        return errResult(`File "${rawPath}" is too large to read directly (${info.size} bytes).`);
      }

      const rawBuf = await readFile(validated.realPath);
      const rel = displayRel(validated.lexicalPath, ctx.cwd);

      if (isImage) {
        if (!ctx.modelSupportsImages) {
          return errResult(`"${rel}" is an image file, but the current model does not support image inputs.`);
        }
        const resources = deps.getResources?.();
        if (resources !== undefined) {
          const saved = await resources.createFromBuffer({
            data: rawBuf,
            kind: "image",
            mimeType: "image/png",
            filename: rel,
            sessionId: ctx.sessionId,
          });
          const variant = await resources.ensureImageVariant(saved.id, {
            maxDimension: MODEL_IMAGE_MAX_DIMENSION,
            maxBytes: MODEL_IMAGE_MAX_BYTES,
          });
          return {
            content: [
              {
                type: "text",
                text: `Image "${rel}" (${variant.width}x${variant.height}, ${variant.mimeType}${variant.resized ? ", resized for model" : ""}).`,
              },
              { type: "image", mimeType: variant.mimeType, data: Buffer.from(variant.buffer).toString("base64") },
            ],
            isError: false,
            paths: { read: [validated.realPath] },
            resourceIds: [saved.id],
            details: {
              path: rel,
              isImage: true,
              width: variant.width,
              height: variant.height,
              mimeType: variant.mimeType,
            },
          };
        }
        return errResult("Image reading requires the resources service to be active.");
      }

      const decoded = decodeTextStrict(rawBuf);
      if (!decoded.ok) {
        return errResult(
          decoded.reason === "binary"
            ? `"${rel}" appears to be a binary file and cannot be read as text.`
            : `"${rel}" ${decoded.message}`,
        );
      }

      const paged = formatPaginatedText(rel, decoded.text, offset, limit);
      if (!paged.ok) return errResult(paged.error);
      recordReadSnapshot(ctx.sessionId, validated.realPath, {
        mtimeMs: info.mtimeMs,
        size: info.size,
        sha256: sha256Hex(rawBuf),
        encoding: decoded.encoding,
        hasBom: decoded.hasBom,
      });

      return {
        content: [{ type: "text", text: paged.formatted }],
        isError: false,
        paths: { read: [validated.realPath] },
        details: { path: rel, offset, endLine: paged.endIndex, totalLines: paged.totalLines },
      };
    },
  };

  const listTool: ToolDefinition = {
    name: "list",
    description:
      "List files and directories under a directory up to a bounded depth, skipping build/VCS noise and protected files by default.",
    category: "read",
    concurrency: "shared",
    parameters: {
      type: "object",
      properties: {
        path: { type: "string", description: "Directory path (defaults to workspace root)." },
        depth: { type: "integer", minimum: 1, maximum: 6, description: "Traversal depth (default 2)." },
        limit: { type: "integer", minimum: 1, maximum: 1000, description: "Max entries returned (default 200)." },
        includeHidden: { type: "boolean", description: "Include dotfiles/hidden folders (default false)." },
      },
      additionalProperties: false,
    },
    describeTarget(args) {
      const p = typeof args.path === "string" ? args.path : ".";
      return { kind: "list_dir", paths: [p], summary: `list ${p}` };
    },
    async execute(args, ctx) {
      const parsed = listParamsSchema.safeParse(args);
      if (!parsed.success)
        return errResult(`Invalid arguments for list: ${parsed.error.issues[0]?.message ?? "invalid"}`);
      const validated = resolveTarget(parsed.data.path ?? ".", ctx);
      if (!validated.ok) return errResult(validated.message);
      if (!validated.exists) return errResult(`Directory does not exist: ${parsed.data.path ?? "."}`);
      const rootInfo = await stat(validated.realPath);
      if (!rootInfo.isDirectory()) return errResult(`"${parsed.data.path ?? "."}" is not a directory.`);

      const maxDepth = parsed.data.depth ?? 2;
      const maxEntries = parsed.data.limit ?? 200;
      const includeHidden = parsed.data.includeHidden ?? false;
      const lines: string[] = [];
      let truncated = false;
      let skippedProtected = 0;

      async function walk(dir: string, currentDepth: number, prefix: string): Promise<void> {
        if (ctx.signal.aborted || truncated) return;
        let dirents: Dirent[];
        try {
          dirents = await readdir(dir, { withFileTypes: true });
        } catch (error) {
          const code = (error as NodeJS.ErrnoException)?.code;
          if (code === "EACCES" || code === "EPERM" || code === "ENOENT") {
            lines.push(`${prefix}[unreadable: ${code}]`);
            return;
          }
          throw error;
        }
        dirents.sort((a, b) => {
          const ad = a.isDirectory() ? 0 : 1;
          const bd = b.isDirectory() ? 0 : 1;
          if (ad !== bd) return ad - bd;
          return a.name.localeCompare(b.name);
        });
        for (const entry of dirents) {
          if (ctx.signal.aborted) return;
          const name = String(entry.name);
          if (!includeHidden && name.startsWith(".")) continue;
          const ignoreKey = process.platform === "win32" ? name.toLowerCase() : name;
          if (entry.isDirectory() && DEFAULT_IGNORE_DIRS.has(ignoreKey)) continue;
          const childAbs = join(dir, name);
          if (isProtectedEntry(childAbs, ctx)) {
            skippedProtected += 1;
            continue;
          }
          if (lines.length >= maxEntries) {
            truncated = true;
            return;
          }
          const suffix = entry.isDirectory() ? "/" : "";
          lines.push(`${prefix}${name}${suffix}`);
          if (entry.isDirectory() && currentDepth < maxDepth) {
            await walk(childAbs, currentDepth + 1, `${prefix}  `);
          }
        }
      }

      await walk(validated.realPath, 1, "");
      const rel = displayRel(validated.lexicalPath, ctx.cwd);
      const footer = truncated ? `\n[Truncated at ${maxEntries} entries]` : "";
      return {
        content: [
          {
            type: "text",
            text: lines.length === 0 ? `[${rel}: empty directory]` : `[${rel}]\n${lines.join("\n")}${footer}`,
          },
        ],
        isError: false,
        details: { path: rel, entryCount: lines.length, truncated, skippedProtected },
      };
    },
  };

  const globTool: ToolDefinition = {
    name: "glob",
    description:
      "Find files matching a glob pattern using ripgrep (includes benign dotfiles like .gitignore and .github/**, respects .gitignore, and skips .git/.sokami and protected secret files).",
    category: "read",
    concurrency: "shared",
    parameters: {
      type: "object",
      properties: {
        pattern: { type: "string", description: "Glob pattern, e.g. `**/*.ts` or `src/**/*.test.ts`." },
        path: { type: "string", description: "Base directory to search (defaults to workspace root)." },
        limit: { type: "integer", minimum: 1, maximum: 1000, description: "Max files returned (default 200)." },
      },
      required: ["pattern"],
      additionalProperties: false,
    },
    describeTarget(args) {
      const pattern = typeof args.pattern === "string" ? args.pattern : "*";
      const base = typeof args.path === "string" ? args.path : ".";
      return { kind: "search", paths: [base], summary: `glob ${pattern}` };
    },
    async execute(args, ctx) {
      const parsed = globParamsSchema.safeParse(args);
      if (!parsed.success)
        return errResult(`Invalid arguments for glob: ${parsed.error.issues[0]?.message ?? "invalid"}`);
      const validated = resolveTarget(parsed.data.path ?? ".", ctx);
      if (!validated.ok) return errResult(validated.message);
      if (!validated.exists) return errResult(`Search directory does not exist: ${parsed.data.path ?? "."}`);

      const limit = parsed.data.limit ?? 200;
      // Include benign hidden config files (`.gitignore`, `.editorconfig`, `.github/**`) while excluding `.git`/`.sokami`
      // and post-filtering every match via `isProtectedEntry` (blocks `.env`, `*.pem`, `*.key`, `.agents`, etc.).
      // Put exclusion globs AFTER user pattern (ripgrep evaluates globs in order, last matching rule wins).
      const rgArgs = [
        "--files",
        "--null",
        "--hidden",
        "--color",
        "never",
        "--glob",
        parsed.data.pattern,
        "--glob",
        "!.git/**",
        "--glob",
        "!.sokami/**",
      ];
      const files: string[] = [];
      const result = await runRipgrep(rgArgs, validated.realPath, ctx.signal, {
        delimiter: "\0",
        accept: (record) => {
          if (isProtectedEntry(join(validated.realPath, record), ctx)) return "skip";
          if (files.length >= limit) return "stop";
          const name = process.platform === "win32" ? record.replaceAll("\\", "/") : record;
          files.push(/[\r\n]/.test(name) ? JSON.stringify(name) : name);
          return "keep";
        },
      });
      if (result.aborted)
        return { content: [{ type: "text", text: "Search cancelled." }], isError: true, outcome: "interrupted" };
      if (!result.capped && result.exitCode !== 0 && result.exitCode !== 1) {
        return errResult(`glob failed: ${result.stderr.trim() || `exit code ${String(result.exitCode)}`}`);
      }
      const truncated = result.capped;
      const footer = truncated ? "[Output incomplete; narrow your glob pattern or path]" : "";
      return {
        content: [
          {
            type: "text",
            text:
              files.length === 0
                ? footer || "No matching files found."
                : [...files, ...(footer ? [footer] : [])].join("\n"),
          },
        ],
        isError: false,
        details: { pattern: parsed.data.pattern, fileCount: files.length, truncated },
      };
    },
  };

  const grepTool: ToolDefinition = {
    name: "grep",
    description:
      "Search file contents with ripgrep (regex or fixed string). Includes benign dotfiles (e.g. .gitignore, .github/**) while respecting .gitignore and skipping .git/.sokami and protected secret files.",
    category: "read",
    concurrency: "shared",
    parameters: {
      type: "object",
      properties: {
        pattern: { type: "string", description: "Regular expression (or literal string when fixedStrings=true)." },
        path: { type: "string", description: "File or directory to search (defaults to workspace root)." },
        glob: { type: "string", description: "Optional glob filter such as `*.ts` or `!*.test.ts`." },
        caseSensitive: { type: "boolean", description: "Case-sensitive match (default false = smart-case)." },
        fixedStrings: { type: "boolean", description: "Treat pattern as a literal string instead of regex." },
        contextLines: {
          type: "integer",
          minimum: 0,
          maximum: 10,
          description: "Context lines before/after each match.",
        },
        limit: { type: "integer", minimum: 1, maximum: 500, description: "Max match lines returned (default 100)." },
      },
      required: ["pattern"],
      additionalProperties: false,
    },
    describeTarget(args) {
      const pattern = typeof args.pattern === "string" ? args.pattern : "";
      const base = typeof args.path === "string" ? args.path : ".";
      return { kind: "search", paths: [base], summary: `grep "${pattern}"` };
    },
    async execute(args, ctx) {
      const parsed = grepParamsSchema.safeParse(args);
      if (!parsed.success)
        return errResult(`Invalid arguments for grep: ${parsed.error.issues[0]?.message ?? "invalid"}`);
      const validated = resolveTarget(parsed.data.path ?? ".", ctx);
      if (!validated.ok) return errResult(validated.message);
      if (!validated.exists) return errResult(`Search target does not exist: ${parsed.data.path ?? "."}`);

      const limit = parsed.data.limit ?? 100;
      const rgArgs = ["--json", "--hidden", "--max-columns", "500", "--max-columns-preview"];
      if (parsed.data.caseSensitive === true) rgArgs.push("--case-sensitive");
      else if (parsed.data.caseSensitive === false) rgArgs.push("--ignore-case");
      else rgArgs.push("--smart-case");
      if (parsed.data.fixedStrings === true) rgArgs.push("--fixed-strings");
      if (parsed.data.glob !== undefined) rgArgs.push("--glob", parsed.data.glob);
      // Put exclusion globs AFTER user `--glob` so user patterns cannot override `.git` / `.sokami` exclusions.
      rgArgs.push("--glob", "!.git/**", "--glob", "!.sokami/**");
      if (parsed.data.contextLines !== undefined && parsed.data.contextLines > 0) {
        rgArgs.push("-C", String(parsed.data.contextLines));
      }
      rgArgs.push("-e", parsed.data.pattern);

      const targetInfo = await stat(validated.realPath);
      const searchCwd = targetInfo.isDirectory() ? validated.realPath : dirname(validated.realPath);
      // Use `--` before positional file path so filenames starting with `-` are never misinterpreted as flags.
      if (!targetInfo.isDirectory()) {
        rgArgs.push("--", validated.realPath);
      }

      const collector = grepCollector(
        searchCwd,
        limit,
        (file) => !targetInfo.isDirectory() || !isProtectedEntry(join(searchCwd, file), ctx),
      );
      const result = await runRipgrep(rgArgs, searchCwd, ctx.signal, { delimiter: "\n", accept: collector.accept });
      if (result.aborted)
        return { content: [{ type: "text", text: "Search cancelled." }], isError: true, outcome: "interrupted" };
      if (!result.capped && result.exitCode !== 0 && result.exitCode !== 1) {
        return errResult(`grep failed: ${result.stderr.trim() || `exit code ${String(result.exitCode)}`}`);
      }
      const { matches } = collector;
      const truncated = collector.incomplete || result.capped;
      const fileSet = new Set<string>();
      const outLines: string[] = [];
      let matchCount = 0;
      for (const m of matches) {
        fileSet.add(m.file);
        if (!m.isContext) matchCount += 1;
        outLines.push(`${m.file}:${m.line}${m.isContext ? "-" : ":"} ${m.text}`);
      }
      if (truncated) outLines.push(`[Incomplete search; returned ${matchCount} matches. Narrow your pattern or path.]`);
      else if (!matches.length) outLines.push("No matches found.");
      return {
        content: [{ type: "text", text: outLines.join("\n") }],
        isError: false,
        details: { pattern: parsed.data.pattern, matchCount, fileCount: fileSet.size, truncated },
      };
    },
  };

  const writeTool: ToolDefinition = {
    name: "write",
    description:
      "Create a new UTF-8 file or completely overwrite an existing file (creating parent directories as needed).",
    category: "write",
    concurrency: "exclusive",
    parameters: {
      type: "object",
      properties: {
        path: { type: "string", description: "Target file path." },
        content: { type: "string", description: "Full UTF-8 text content to write." },
      },
      required: ["path", "content"],
      additionalProperties: false,
    },
    describeTarget(args) {
      const p = typeof args.path === "string" ? args.path : "";
      return { kind: "write_file", ...(p !== "" ? { paths: [p] } : {}), summary: `write ${p}` };
    },
    async execute(args, ctx) {
      const parsed = writeParamsSchema.safeParse(args);
      if (!parsed.success)
        return errResult(`Invalid arguments for write: ${parsed.error.issues[0]?.message ?? "invalid"}`);
      return writeLocked(parsed.data.path, ctx, async (validated, publish) => {
        let baseBuf: Buffer | undefined;
        let outEncoding: TextEncoding = "utf8";
        let outHasBom = parsed.data.content.startsWith("\uFEFF");
        if (validated.exists) {
          const info = await stat(validated.realPath);
          if (info.isDirectory()) return errResult(`Cannot overwrite directory "${parsed.data.path}".`);
          if (!info.isFile()) return errResult(`Cannot overwrite non-regular file "${parsed.data.path}".`);

          const prevSnap = getReadSnapshot(ctx.sessionId, validated.realPath);
          if (prevSnap === undefined) {
            return errResult(
              `Refusing to overwrite existing file "${parsed.data.path}" before reading it in this session. Call read first to inspect its current contents and avoid overwriting manual changes.`,
            );
          }
          baseBuf = await readFile(validated.realPath);
          if (sha256Hex(baseBuf) !== prevSnap.sha256) {
            return errResult(
              `File "${parsed.data.path}" was modified on disk since it was last read in this session. Call read first to inspect the latest contents before overwriting.`,
            );
          }
          outEncoding = prevSnap.encoding;
          outHasBom = prevSnap.hasBom;
        }

        const outBytes = encodeTextBytes(parsed.data.content, outEncoding, outHasBom);
        const beforeWriteHash = await publish(outBytes, baseBuf);
        const writtenHash = sha256Hex(outBytes);
        const afterInfo = await stat(validated.realPath).catch(() => undefined);
        if (afterInfo !== undefined) {
          recordReadSnapshot(ctx.sessionId, validated.realPath, {
            mtimeMs: afterInfo.mtimeMs,
            size: afterInfo.size,
            sha256: writtenHash,
            encoding: outEncoding,
            hasBom: outHasBom,
          });
        }

        const rel = displayRel(validated.lexicalPath, ctx.cwd);
        const lineCount = parsed.data.content === "" ? 0 : parsed.data.content.split(/\r?\n/).length;
        const byteCount = outBytes.byteLength;
        const action = validated.exists ? "Overwrote" : "Created";
        return {
          content: [{ type: "text", text: `${action} "${rel}" (${lineCount} lines, ${byteCount} bytes).` }],
          isError: false,
          paths: { modified: [validated.realPath] },
          details: {
            path: rel,
            created: !validated.exists,
            lines: lineCount,
            bytes: byteCount,
            beforeWriteHash,
            writtenHash,
          },
        };
      });
    },
  };

  const editTool: ToolDefinition = {
    name: "edit",
    description:
      "Make a targeted atomic text replacement in an existing file. Preserves BOM and CRLF/LF line endings and returns a unified diff.",
    category: "write",
    concurrency: "exclusive",
    parameters: {
      type: "object",
      properties: {
        path: { type: "string", description: "Target file path." },
        oldText: { type: "string", description: "Exact text snippet to find and replace." },
        newText: { type: "string", description: "Replacement text (must differ from oldText)." },
        replaceAll: {
          type: "boolean",
          description: "Replace all occurrences of oldText (default false; when false, oldText must match once).",
        },
      },
      required: ["path", "oldText", "newText"],
      additionalProperties: false,
    },
    describeTarget(args) {
      const p = typeof args.path === "string" ? args.path : "";
      return { kind: "write_file", ...(p !== "" ? { paths: [p] } : {}), summary: `edit ${p}` };
    },
    async execute(args, ctx) {
      const parsed = editParamsSchema.safeParse(args);
      if (!parsed.success)
        return errResult(`Invalid arguments for edit: ${parsed.error.issues[0]?.message ?? "invalid"}`);
      return writeLocked(parsed.data.path, ctx, async (validated, publish) => {
        if (!validated.exists) return errResult(`File does not exist: ${parsed.data.path}`);

        const info = await stat(validated.realPath);
        if (info.isDirectory()) return errResult(`Cannot edit directory "${parsed.data.path}".`);
        if (info.size > MAX_TEXT_FILE_BYTES)
          return errResult(`File "${parsed.data.path}" is too large to edit (${info.size} bytes).`);

        // Require reading the file first and reject stale edits if disk content changed externally!
        const prevSnap = getReadSnapshot(ctx.sessionId, validated.realPath);
        if (prevSnap === undefined) {
          return errResult(
            `Refusing to edit "${parsed.data.path}" before reading it in this session. Call read first to inspect its current contents.`,
          );
        }

        const rawBuf = await readFile(validated.realPath);
        const diskHash = sha256Hex(rawBuf);
        if (diskHash !== prevSnap.sha256) {
          return errResult(
            `File "${parsed.data.path}" was modified on disk since it was last read in this session. Call read first to inspect the latest contents before editing.`,
          );
        }

        const decoded = decodeTextStrict(rawBuf);
        if (!decoded.ok) {
          return errResult(
            decoded.reason === "binary"
              ? `"${parsed.data.path}" appears to be a binary file.`
              : `"${parsed.data.path}" ${decoded.message}`,
          );
        }
        const originalRaw = decoded.text;
        const rel = displayRel(validated.lexicalPath, ctx.cwd);

        const hunks = [
          {
            oldText: parsed.data.oldText,
            newText: parsed.data.newText,
            ...(parsed.data.replaceAll === undefined ? {} : { replaceAll: parsed.data.replaceAll }),
          },
        ];

        const applied = applyEditsToText(originalRaw, hunks, rel);
        if (!applied.ok) return errResult(applied.error);

        const outBytes = encodeTextBytes(applied.updated, decoded.encoding, decoded.hasBom);
        const beforeWriteHash = await publish(outBytes, rawBuf);
        const writtenHash = sha256Hex(outBytes);
        const afterInfo = await stat(validated.realPath).catch(() => undefined);
        if (afterInfo !== undefined) {
          recordReadSnapshot(ctx.sessionId, validated.realPath, {
            mtimeMs: afterInfo.mtimeMs,
            size: afterInfo.size,
            sha256: writtenHash,
            encoding: decoded.encoding,
            hasBom: decoded.hasBom,
          });
        }

        const details: JsonObject = {
          path: rel,
          replacements: applied.replacements,
          fuzzyUsed: applied.fuzzyUsed,
          beforeWriteHash,
          writtenHash,
          addedLines: applied.addedLines,
          removedLines: applied.removedLines,
          diff: applied.diff,
        };
        return {
          content: [
            {
              type: "text",
              text: `Edited "${rel}" (${applied.replacements} replacement(s), +${applied.addedLines} -${applied.removedLines}).\n\n${applied.diff}`,
            },
          ],
          isError: false,
          paths: { modified: [validated.realPath] },
          details,
        };
      });
    },
  };

  return [readTool, listTool, globTool, grepTool, writeTool, editTool];
}
