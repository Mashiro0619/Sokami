// Windows external IDE detection and safe launching (locale-safe registry parsing, vswhere, JetBrains, Electron env stripping).

import { execFile, spawn } from "node:child_process";
import { existsSync, readdirSync, statSync } from "node:fs";
import { basename, dirname, join, resolve, win32 } from "node:path";
import { promisify } from "node:util";
import type { ExternalIde, ExternalIdeKind, OpenInIdeRequest } from "../shared/ipc.ts";
import type { MainLog } from "./log.ts";

const execFileAsync = promisify(execFile);

const REG_TIMEOUT_MS = 4000;
const VSWHERE_TIMEOUT_MS = 3000;

interface KnownIdeSpec {
  readonly id: string;
  readonly name: string;
  readonly kind: ExternalIdeKind;
  readonly priority: number;
  readonly exeNames: readonly string[];
  /** CLI shims in `<installDir>/bin/` whose parent directory contains the GUI executable. */
  readonly binShims?: readonly string[];
  readonly displayNamePattern?: RegExp;
  readonly commonPaths: (env: NodeJS.ProcessEnv) => readonly string[];
}

const standardInstallPaths =
  (folder: string, exe: string) =>
  (env: NodeJS.ProcessEnv): readonly string[] => [
    ...(env.LOCALAPPDATA ? [join(env.LOCALAPPDATA, "Programs", folder, exe)] : []),
    ...(env.ProgramFiles ? [join(env.ProgramFiles, folder, exe)] : []),
  ];

const KNOWN_IDES: readonly KnownIdeSpec[] = [
  {
    id: "antigravity",
    name: "Antigravity",
    kind: "antigravity",
    priority: 10,
    exeNames: ["Antigravity.exe"],
    binShims: ["antigravity.cmd", "antigravity"],
    displayNamePattern: /^antigravity\b/i,
    commonPaths: standardInstallPaths("Antigravity", "Antigravity.exe"),
  },
  {
    id: "vscode",
    name: "VS Code",
    kind: "vscode",
    priority: 20,
    exeNames: ["Code.exe"],
    binShims: ["code.cmd", "code"],
    displayNamePattern: /^microsoft visual studio code(?!.*insiders)/i,
    commonPaths: standardInstallPaths("Microsoft VS Code", "Code.exe"),
  },
  {
    id: "vscode-insiders",
    name: "VS Code Insiders",
    kind: "vscode-insiders",
    priority: 25,
    exeNames: ["Code - Insiders.exe"],
    binShims: ["code-insiders.cmd", "code-insiders"],
    displayNamePattern: /^microsoft visual studio code insiders/i,
    commonPaths: standardInstallPaths("Microsoft VS Code Insiders", "Code - Insiders.exe"),
  },
  {
    id: "cursor",
    name: "Cursor",
    kind: "cursor",
    priority: 30,
    exeNames: ["Cursor.exe"],
    binShims: ["cursor.cmd", "cursor"],
    displayNamePattern: /^cursor\b/i,
    commonPaths: standardInstallPaths("cursor", "Cursor.exe"),
  },
  {
    id: "windsurf",
    name: "Windsurf",
    kind: "windsurf",
    priority: 35,
    exeNames: ["Windsurf.exe"],
    binShims: ["windsurf.cmd", "windsurf"],
    displayNamePattern: /^windsurf\b/i,
    commonPaths: standardInstallPaths("Windsurf", "Windsurf.exe"),
  },
  {
    id: "windows-terminal",
    name: "Windows Terminal",
    kind: "windows-terminal",
    priority: 90,
    exeNames: ["wt.exe"],
    commonPaths: (env) => [...(env.LOCALAPPDATA ? [join(env.LOCALAPPDATA, "Microsoft", "WindowsApps", "wt.exe")] : [])],
  },
];

interface JetBrainsSpec {
  readonly id: string;
  readonly name: string;
  readonly exeName: string;
  readonly scriptNames: readonly string[];
  readonly dirPrefix: string;
  readonly priority: number;
}

const JETBRAINS_IDES: readonly JetBrainsSpec[] = [
  {
    id: "jetbrains:webstorm",
    name: "WebStorm",
    exeName: "webstorm64.exe",
    scriptNames: ["webstorm.cmd", "webstorm.bat"],
    dirPrefix: "webstorm",
    priority: 40,
  },
  {
    id: "jetbrains:idea",
    name: "IntelliJ IDEA",
    exeName: "idea64.exe",
    scriptNames: ["idea.cmd", "idea.bat"],
    dirPrefix: "intellij idea",
    priority: 41,
  },
  {
    id: "jetbrains:pycharm",
    name: "PyCharm",
    exeName: "pycharm64.exe",
    scriptNames: ["pycharm.cmd", "pycharm.bat"],
    dirPrefix: "pycharm",
    priority: 42,
  },
  {
    id: "jetbrains:goland",
    name: "GoLand",
    exeName: "goland64.exe",
    scriptNames: ["goland.cmd", "goland.bat"],
    dirPrefix: "goland",
    priority: 43,
  },
  {
    id: "jetbrains:rustrover",
    name: "RustRover",
    exeName: "rustrover64.exe",
    scriptNames: ["rustrover.cmd", "rustrover.bat"],
    dirPrefix: "rustrover",
    priority: 44,
  },
  {
    id: "jetbrains:clion",
    name: "CLion",
    exeName: "clion64.exe",
    scriptNames: ["clion.cmd", "clion.bat"],
    dirPrefix: "clion",
    priority: 45,
  },
  {
    id: "jetbrains:rider",
    name: "Rider",
    exeName: "rider64.exe",
    scriptNames: ["rider.cmd", "rider.bat"],
    dirPrefix: "rider",
    priority: 46,
  },
  {
    id: "jetbrains:phpstorm",
    name: "PhpStorm",
    exeName: "phpstorm64.exe",
    scriptNames: ["phpstorm.cmd", "phpstorm.bat"],
    dirPrefix: "phpstorm",
    priority: 47,
  },
];

/** Returns a shallow clone of `env` without `ELECTRON_RUN_AS_NODE` (case-insensitive) so Electron IDEs launch normally. */
export function stripElectronRunAsNode(env: NodeJS.ProcessEnv): NodeJS.ProcessEnv {
  const clean: NodeJS.ProcessEnv = {};
  for (const [key, value] of Object.entries(env)) {
    if (key.toLowerCase() === "electron_run_as_node") continue;
    if (value !== undefined) clean[key] = value;
  }
  return clean;
}

/** Expands Windows `%VAR%` environment placeholders case-insensitively. */
function expandWindowsEnv(raw: string, env: NodeJS.ProcessEnv): string {
  const lowerMap = new Map<string, string>();
  for (const [key, value] of Object.entries(env)) {
    if (value !== undefined) lowerMap.set(key.toLowerCase(), value);
  }
  return raw.replace(/%([^%]+)%/g, (full, name: string) => lowerMap.get(name.toLowerCase()) ?? full);
}

/** Extracts an executable path from a Windows registry command, DisplayIcon, or App Paths value. */
export function extractExecutableFromRegValue(raw: string, env: NodeJS.ProcessEnv = process.env): string | null {
  const expanded = expandWindowsEnv(raw.trim(), env);
  if (expanded === "") return null;
  let candidate: string;
  if (expanded.startsWith('"')) {
    const endQuote = expanded.indexOf('"', 1);
    candidate = endQuote > 1 ? expanded.slice(1, endQuote) : expanded.slice(1);
  } else {
    const exeMatch = /^(.+?\.(?:exe|cmd|bat))(?:\s|,|$)/i.exec(expanded);
    candidate = exeMatch?.[1] ?? expanded;
  }
  // Strip trailing icon index `,0` or `,-101`
  candidate = candidate.replace(/,-?\d+$/, "").trim();
  return /\.(?:exe|cmd|bat)$/i.test(candidate) ? candidate : null;
}

/** One parsed Windows registry key block from `reg.exe query`. */
export interface RegKeyValues {
  readonly key: string;
  /** Locale-independent `(Default)` / `(默认)` value when present. */
  readonly defaultValue?: string;
  readonly values: Readonly<Record<string, string>>;
}

/** Parses `reg.exe query` stdout across any OS locale (handles both `(Default)` and zh-CN `(默认)`). */
export function parseRegQueryOutput(stdout: string): readonly RegKeyValues[] {
  const results: RegKeyValues[] = [];
  let currentKey: string | null = null;
  let currentDefault: string | undefined;
  let currentValues: Record<string, string> = {};

  const flush = (): void => {
    if (currentKey === null) return;
    results.push({
      key: currentKey,
      ...(currentDefault === undefined ? {} : { defaultValue: currentDefault }),
      values: currentValues,
    });
    currentKey = null;
    currentDefault = undefined;
    currentValues = {};
  };

  for (const rawLine of stdout.split(/\r?\n/)) {
    const line = rawLine.trimEnd();
    if (line.trim() === "") continue;
    if (/^HKEY_/i.test(line)) {
      flush();
      currentKey = line.trim();
      continue;
    }
    if (currentKey === null) continue;
    // Value lines look like: `    (默认)    REG_SZ    D:\Soft\Code.exe` or `    DisplayIcon    REG_EXPAND_SZ    "..."`
    const match = /^\s+(.+?)\s{2,}REG_(?:SZ|EXPAND_SZ)\s{2,}(.+)$/.exec(line);
    if (match === null) continue;
    const rawName = (match[1] ?? "").trim();
    const value = (match[2] ?? "").trim();
    if (/^\(.+\)$/.test(rawName)) {
      currentDefault = value;
    } else {
      currentValues[rawName.toLowerCase()] = value;
    }
  }
  flush();
  return results;
}

/** Quotes a single argument for `cmd.exe /d /s /c`, doubling trailing backslashes so `F:\` does not escape `"`. */
export function quoteBatchArg(value: string): string {
  return `"${value.replace(/\\+$/, (slashes) => `${slashes}${slashes}`)}"`;
}

/** Rejects cmd.exe metacharacters, quotes, control chars, and `%` expansion characters. */
export const UNSAFE_BATCH_ARG_RE = /[&|<>^!"%\r\n\0]/;

const PLACEHOLDER_RE = /\{(?:dir|file|line|col)\}/;

/** Splits a user-configured command template into argv tokens without invoking a shell, substituting `{dir}`/`{file}`/`{line}`/`{col}`. */
export function parseCustomCommandTemplate(
  template: string,
  vars: {
    readonly dir: string;
    readonly file: string;
    readonly line: string;
    readonly col: string;
    readonly isDirectory?: boolean;
  },
): { readonly executable: string; readonly args: readonly string[] } | null {
  const trimmed = template.trim();
  if (trimmed === "") return null;
  const tokens: string[] = [];
  let current = "";
  let quote: '"' | "'" | null = null;
  let hasToken = false;

  for (let i = 0; i < trimmed.length; i++) {
    const ch = trimmed[i];
    if (ch === undefined) break;
    if (quote !== null) {
      if (ch === "\\" && trimmed[i + 1] === quote) {
        current += quote;
        i += 1;
      } else if (ch === quote) {
        quote = null;
      } else {
        current += ch;
      }
      hasToken = true;
      continue;
    }
    if (ch === '"' || ch === "'") {
      quote = ch;
      hasToken = true;
      continue;
    }
    if (/\s/.test(ch)) {
      if (hasToken) {
        tokens.push(current);
        current = "";
        hasToken = false;
      }
      continue;
    }
    current += ch;
    hasToken = true;
  }
  if (quote !== null) return null;
  if (hasToken) tokens.push(current);
  if (tokens.length === 0) return null;

  const hasAnyPlaceholder = tokens.some((token) => PLACEHOLDER_RE.test(token));
  const hasDirPlaceholder = tokens.some((token) => token.includes("{dir}"));
  const rawArgs = tokens.slice(1);
  const filteredRawArgs: string[] = [];
  if (vars.isDirectory === true) {
    let insertedDir = hasDirPlaceholder;
    const pushDirOnce = (): void => {
      if (!insertedDir) {
        insertedDir = true;
        filteredRawArgs.push("{dir}");
      }
    };
    for (let i = 0; i < rawArgs.length; i++) {
      const tok = rawArgs[i] ?? "";
      const next = rawArgs[i + 1];
      // Drop file-jump flags such as `--goto {file}:{line}:{col}`, `--goto={file}`, or `--line {line}` / `--line={line}` when opening a directory.
      if ((tok === "--goto" || tok === "-g") && next !== undefined && next.includes("{file}")) {
        i += 1;
        pushDirOnce();
        continue;
      }
      if (/^--(goto|file)=/.test(tok) && tok.includes("{file}")) {
        pushDirOnce();
        continue;
      }
      if (
        (tok === "--line" || tok === "--column") &&
        next !== undefined &&
        (next.includes("{line}") || next.includes("{col}"))
      ) {
        i += 1;
        continue;
      }
      if (/^--(line|column)=/.test(tok) && (tok.includes("{line}") || tok.includes("{col}"))) {
        continue;
      }
      if (tok.includes("{file}") && (tok.includes("{line}") || tok.includes("{col}"))) {
        pushDirOnce();
        continue;
      }
      if (tok === "{file}") {
        pushDirOnce();
        continue;
      }
      filteredRawArgs.push(tok);
    }
  } else {
    filteredRawArgs.push(...rawArgs);
  }

  if (PLACEHOLDER_RE.test(tokens[0] ?? "")) return null;

  const replaceVars = (token: string): string =>
    token.replace(/\{(dir|file|line|col)\}/g, (match, key: string) => {
      switch (key) {
        case "dir":
          return vars.dir;
        case "file":
          return vars.file;
        case "line":
          return vars.line;
        case "col":
          return vars.col;
        default:
          return match;
      }
    });

  const executable = (tokens[0] ?? "").trim();
  if (executable === "" || /[\r\n\0]/.test(executable)) return null;
  const args = filteredRawArgs.map(replaceVars);
  if (!hasAnyPlaceholder) {
    const fallbackTarget = vars.isDirectory === true ? vars.dir : vars.file !== "" ? vars.file : vars.dir;
    if (fallbackTarget !== "") args.push(fallbackTarget);
  }
  return { executable, args };
}

/** Computes safe launch arguments for a detected external IDE and target directory/file. */
export function buildIdeLaunchArgs(
  ide: Pick<ExternalIde, "kind">,
  req: Pick<OpenInIdeRequest, "path" | "file" | "line" | "column">,
  targetIsDirectory = true,
): readonly string[] {
  const { path, line, column } = req;
  const workspaceDir = targetIsDirectory ? path : /^[a-zA-Z]:[\\/]/.test(path) ? win32.dirname(path) : dirname(path);
  const targetFile = req.file ?? (!targetIsDirectory ? path : undefined);
  switch (ide.kind) {
    case "vscode":
    case "vscode-insiders":
    case "cursor":
    case "windsurf":
    case "antigravity": {
      if (targetFile !== undefined) {
        const location =
          line !== undefined ? `${targetFile}:${line}${column !== undefined ? `:${column}` : ""}` : targetFile;
        return [workspaceDir, "--goto", location];
      }
      return [path];
    }
    case "jetbrains": {
      if (targetFile !== undefined && line !== undefined) {
        return [
          workspaceDir,
          "--line",
          String(line),
          ...(column !== undefined ? ["--column", String(column)] : []),
          targetFile,
        ];
      }
      return targetFile !== undefined ? [workspaceDir, targetFile] : [path];
    }
    case "visual-studio": {
      if (targetFile !== undefined && line !== undefined) {
        return ["/Edit", targetFile, "/Command", `Edit.GoTo ${line}`];
      }
      return targetFile !== undefined ? ["/Edit", targetFile] : [path];
    }
    case "windows-terminal": {
      // `wt.exe` splits argv on unescaped `;` as a subcommand delimiter; use `-d .` with `cwd: workspaceDir`
      // whenever the path contains `;` so neither `a;new-tab ...` nor `dir\;sub` can inject subcommands.
      return workspaceDir.includes(";") ? ["-d", "."] : ["-d", workspaceDir];
    }
    case "custom":
      return [path];
  }
}

function system32Executable(filename: string, env: NodeJS.ProcessEnv = process.env): string {
  const systemRoot = env.SystemRoot ?? env.SYSTEMROOT ?? env.windir ?? "C:\\Windows";
  return join(systemRoot, "System32", filename);
}

async function runRegQuery(args: readonly string[]): Promise<string | null> {
  try {
    const { stdout } = await execFileAsync(system32Executable("reg.exe"), args, {
      timeout: REG_TIMEOUT_MS,
      maxBuffer: 8 * 1024 * 1024,
      windowsHide: true,
    });
    return stdout;
  } catch {
    return null;
  }
}

async function detectVisualStudio(env: NodeJS.ProcessEnv): Promise<ExternalIde | null> {
  const pf86 = env["ProgramFiles(x86)"] ?? "C:\\Program Files (x86)";
  const vswhere = join(pf86, "Microsoft Visual Studio", "Installer", "vswhere.exe");
  if (!existsSync(vswhere)) return null;
  try {
    // Deliberately omit `-products *` so SQL Server Management Studio (SSMS.exe) is never falsely returned.
    // Pass `-utf8` so Chinese/CJK Windows locales (CP936) decode non-ASCII install paths cleanly.
    const { stdout } = await execFileAsync(vswhere, ["-latest", "-utf8", "-property", "productPath"], {
      timeout: VSWHERE_TIMEOUT_MS,
      windowsHide: true,
    });
    const productPath = stdout.trim().split(/\r?\n/)[0]?.trim() ?? "";
    if (productPath === "" || basename(productPath).toLowerCase() !== "devenv.exe" || !existsSync(productPath)) {
      return null;
    }
    return {
      id: "visual-studio",
      name: "Visual Studio",
      kind: "visual-studio",
      executable: productPath,
    };
  } catch {
    return null;
  }
}

function scanPathDirs(env: NodeJS.ProcessEnv): readonly string[] {
  const raw = env.PATH ?? env.Path ?? "";
  return raw
    .split(";")
    .map((entry) => entry.trim().replace(/^"|"$/g, ""))
    .filter((entry) => entry !== "");
}

function addCandidate(
  found: Map<string, { ide: ExternalIde; priority: number }>,
  ide: ExternalIde,
  priority: number,
): void {
  if (found.has(ide.id)) return;
  if (!existsSync(ide.executable)) return;
  found.set(ide.id, { ide, priority });
}

function scanFastLocalPaths(found: Map<string, { ide: ExternalIde; priority: number }>, env: NodeJS.ProcessEnv): void {
  const pathDirs = scanPathDirs(env);

  // 1. Common paths and PATH lookup for known Electron/Terminal IDEs.
  for (const spec of KNOWN_IDES) {
    for (const candidate of spec.commonPaths(env)) {
      addCandidate(found, { id: spec.id, name: spec.name, kind: spec.kind, executable: candidate }, spec.priority);
    }
    if (found.has(spec.id)) continue;
    for (const dir of pathDirs) {
      for (const exe of spec.exeNames) {
        const direct = join(dir, exe);
        if (existsSync(direct)) {
          addCandidate(found, { id: spec.id, name: spec.name, kind: spec.kind, executable: direct }, spec.priority);
          break;
        }
      }
      if (found.has(spec.id)) break;
      if (spec.binShims !== undefined) {
        for (const shim of spec.binShims) {
          if (!existsSync(join(dir, shim))) continue;
          for (const exe of spec.exeNames) {
            const parentExe = resolve(dir, "..", exe);
            if (existsSync(parentExe)) {
              addCandidate(
                found,
                { id: spec.id, name: spec.name, kind: spec.kind, executable: parentExe },
                spec.priority,
              );
              break;
            }
          }
          if (found.has(spec.id)) break;
        }
      }
      if (found.has(spec.id)) break;
    }
  }

  // 2. JetBrains IDEs in Program Files, Toolbox 2.x (`%LOCALAPPDATA%\Programs`), legacy Toolbox 1.x apps, and scripts.
  const jetbrainsRoots = [
    ...[env.ProgramFiles, env["ProgramFiles(x86)"]]
      .filter((root): root is string => typeof root === "string" && root !== "")
      .map((root) => join(root, "JetBrains")),
    ...(env.LOCALAPPDATA ? [join(env.LOCALAPPDATA, "Programs")] : []),
  ];

  for (const jbRoot of jetbrainsRoots) {
    if (!existsSync(jbRoot)) continue;
    let entries: string[];
    try {
      entries = readdirSync(jbRoot);
    } catch {
      continue;
    }
    // Sort reverse so newer versions (e.g. 2026.2 vs 2025.1) win first.
    entries.sort((a, b) => b.localeCompare(a));
    for (const dirName of entries) {
      const lower = dirName.toLowerCase();
      for (const jb of JETBRAINS_IDES) {
        if (found.has(jb.id) || !lower.startsWith(jb.dirPrefix)) continue;
        const exePath = join(jbRoot, dirName, "bin", jb.exeName);
        addCandidate(found, { id: jb.id, name: jb.name, kind: "jetbrains", executable: exePath }, jb.priority);
      }
    }
  }

  const toolboxApps = env.LOCALAPPDATA ? join(env.LOCALAPPDATA, "JetBrains", "Toolbox", "apps") : null;
  if (toolboxApps !== null && existsSync(toolboxApps)) {
    let appDirs: string[];
    try {
      appDirs = readdirSync(toolboxApps);
    } catch {
      appDirs = [];
    }
    for (const appDir of appDirs) {
      const channelsDir = join(toolboxApps, appDir);
      let channels: string[];
      try {
        channels = readdirSync(channelsDir).filter((name) => name.startsWith("ch-"));
      } catch {
        continue;
      }
      for (const ch of channels) {
        const chDir = join(channelsDir, ch);
        let versions: string[];
        try {
          versions = readdirSync(chDir).sort((a, b) => b.localeCompare(a, undefined, { numeric: true }));
        } catch {
          continue;
        }
        for (const ver of versions) {
          for (const jb of JETBRAINS_IDES) {
            if (found.has(jb.id)) continue;
            const exePath = join(chDir, ver, "bin", jb.exeName);
            addCandidate(found, { id: jb.id, name: jb.name, kind: "jetbrains", executable: exePath }, jb.priority);
          }
        }
      }
    }
  }

  const toolboxScripts = env.LOCALAPPDATA ? join(env.LOCALAPPDATA, "JetBrains", "Toolbox", "scripts") : null;
  if (toolboxScripts !== null && existsSync(toolboxScripts)) {
    for (const jb of JETBRAINS_IDES) {
      if (found.has(jb.id)) continue;
      for (const script of jb.scriptNames) {
        const scriptPath = join(toolboxScripts, script);
        addCandidate(found, { id: jb.id, name: jb.name, kind: "jetbrains", executable: scriptPath }, jb.priority);
      }
    }
  }
}

async function scanWindowsRegistry(
  found: Map<string, { ide: ExternalIde; priority: number }>,
  env: NodeJS.ProcessEnv,
): Promise<void> {
  // Fast App Paths queries first.
  const appPathTargets = KNOWN_IDES.filter((spec) => !found.has(spec.id));
  if (appPathTargets.length > 0) {
    const appPathQueries = appPathTargets.flatMap((spec) =>
      spec.exeNames.flatMap((exe) => [
        { spec, key: `HKCU\\Software\\Microsoft\\Windows\\CurrentVersion\\App Paths\\${exe}` },
        { spec, key: `HKLM\\Software\\Microsoft\\Windows\\CurrentVersion\\App Paths\\${exe}` },
      ]),
    );
    const outputs = await Promise.all(appPathQueries.map((item) => runRegQuery(["query", item.key, "/ve"])));
    for (let i = 0; i < appPathQueries.length; i++) {
      const query = appPathQueries[i];
      const out = outputs[i];
      if (query === undefined || out === null || out === undefined) continue;
      for (const block of parseRegQueryOutput(out)) {
        if (block.defaultValue === undefined) continue;
        const exe = extractExecutableFromRegValue(block.defaultValue, env);
        if (exe !== null) {
          addCandidate(
            found,
            { id: query.spec.id, name: query.spec.name, kind: query.spec.kind, executable: exe },
            query.spec.priority,
          );
        }
      }
    }
  }

  // Uninstall hives catch custom-drive installs (e.g. D:\Soft\...) not registered under App Paths or PATH.
  const remaining = KNOWN_IDES.filter((spec) => !found.has(spec.id) && spec.displayNamePattern !== undefined);
  if (remaining.length === 0) return;

  const hives = [
    "HKCU\\Software\\Microsoft\\Windows\\CurrentVersion\\Uninstall",
    "HKLM\\Software\\Microsoft\\Windows\\CurrentVersion\\Uninstall",
    "HKLM\\Software\\WOW6432Node\\Microsoft\\Windows\\CurrentVersion\\Uninstall",
  ];
  const hiveOutputs = await Promise.all(hives.map((hive) => runRegQuery(["query", hive, "/s"])));
  for (const out of hiveOutputs) {
    if (out === null) continue;
    for (const block of parseRegQueryOutput(out)) {
      const displayName = block.values.displayname;
      if (displayName === undefined) continue;
      for (const spec of remaining) {
        if (found.has(spec.id) || !spec.displayNamePattern?.test(displayName)) continue;
        const iconExe = block.values.displayicon ? extractExecutableFromRegValue(block.values.displayicon, env) : null;
        if (iconExe !== null) {
          addCandidate(found, { id: spec.id, name: spec.name, kind: spec.kind, executable: iconExe }, spec.priority);
          continue;
        }
        const installLoc = block.values.installlocation;
        if (installLoc !== undefined) {
          for (const exeName of spec.exeNames) {
            addCandidate(
              found,
              { id: spec.id, name: spec.name, kind: spec.kind, executable: join(installLoc, exeName) },
              spec.priority,
            );
          }
        }
      }
    }
  }
}

export interface ExternalIdeController {
  detect(options?: { readonly refresh?: boolean }): Promise<readonly ExternalIde[]>;
  open(request: OpenInIdeRequest): Promise<void>;
}

/** Creates the main-process External IDE detector and launcher with in-memory caching. */
export function createExternalIdeController(log: MainLog): ExternalIdeController {
  let cache: readonly ExternalIde[] | null = null;
  let inflight: Promise<readonly ExternalIde[]> | null = null;

  const runDetect = async (): Promise<readonly ExternalIde[]> => {
    const found = new Map<string, { ide: ExternalIde; priority: number }>();
    if (process.platform === "win32") {
      const env = process.env;
      scanFastLocalPaths(found, env);
      const [, vs] = await Promise.all([scanWindowsRegistry(found, env), detectVisualStudio(env)]);
      if (vs !== null) addCandidate(found, vs, 60);
    }
    const sorted = [...found.values()].sort((a, b) => a.priority - b.priority).map((entry) => entry.ide);
    cache = sorted;
    return sorted;
  };

  const detect = async (options?: { readonly refresh?: boolean }): Promise<readonly ExternalIde[]> => {
    if (options?.refresh !== true && cache !== null) return cache;
    if (inflight !== null) return inflight;
    inflight = runDetect().finally(() => {
      inflight = null;
    });
    return inflight;
  };

  const open = async (request: OpenInIdeRequest): Promise<void> => {
    if (!existsSync(request.path)) {
      throw new Error("sokami.ide.target_missing");
    }
    if (request.file !== undefined && !existsSync(request.file)) {
      throw new Error("sokami.ide.target_missing");
    }
    let targetIsDirectory = true;
    try {
      targetIsDirectory = statSync(request.path).isDirectory();
    } catch {
      throw new Error("sokami.ide.target_missing");
    }

    let executable: string;
    let args: readonly string[];
    let launchCwd: string | undefined;

    if (request.ideId === "custom") {
      const template = request.customCommand ?? "";
      const openingDirectory = targetIsDirectory && request.file === undefined;
      const parsed = parseCustomCommandTemplate(template, {
        dir: targetIsDirectory ? request.path : dirname(request.path),
        file: request.file ?? (targetIsDirectory ? "" : request.path),
        line: String(request.line ?? 1),
        col: String(request.column ?? 1),
        isDirectory: openingDirectory,
      });
      if (parsed === null) {
        throw new Error("sokami.ide.invalid_custom_command");
      }
      executable = parsed.executable;
      args = parsed.args;
    } else {
      const ides = await detect();
      const ide = ides.find((entry) => entry.id === request.ideId);
      if (ide === undefined) {
        throw new Error("sokami.ide.not_found");
      }
      const workspaceDir = targetIsDirectory ? request.path : dirname(request.path);
      if (ide.kind === "windows-terminal") {
        if (/[\r\n\0]/.test(workspaceDir)) {
          throw new Error("sokami.ide.invalid_custom_command");
        }
        launchCwd = workspaceDir;
      }
      executable = ide.executable;
      args = buildIdeLaunchArgs(ide, request, targetIsDirectory);
    }

    const env = stripElectronRunAsNode(process.env);
    const isBatch = /\.(?:cmd|bat)$/i.test(executable);
    let spawnExe = executable;
    let spawnArgs: readonly string[] = [...args];
    let windowsVerbatimArguments = false;

    if (isBatch && process.platform === "win32") {
      // Strictly reject cmd.exe metacharacters / paired `%VAR%` expansion that cannot be quoted inside `/c`.
      for (const part of [executable, ...args]) {
        if (UNSAFE_BATCH_ARG_RE.test(part)) {
          throw new Error("sokami.ide.invalid_custom_command");
        }
      }
      spawnExe = system32Executable("cmd.exe", env);
      const line = [quoteBatchArg(executable), ...args.map(quoteBatchArg)].join(" ");
      spawnArgs = ["/d", "/v:off", "/s", "/c", `"${line}"`];
      windowsVerbatimArguments = true;
    }

    await new Promise<void>((resolveSpawn, rejectSpawn) => {
      const child = spawn(spawnExe, [...spawnArgs], {
        detached: true,
        stdio: "ignore",
        windowsHide: isBatch,
        env,
        ...(launchCwd !== undefined ? { cwd: launchCwd } : {}),
        ...(windowsVerbatimArguments ? { windowsVerbatimArguments: true } : {}),
      });
      let settled = false;
      child.once("error", (error) => {
        if (settled) return;
        settled = true;
        log.warn("ide", "external ide launch failed", { ideId: request.ideId, error });
        rejectSpawn(error);
      });
      child.once("spawn", () => {
        if (settled) return;
        settled = true;
        child.unref();
        resolveSpawn();
      });
    });
  };

  return { detect, open };
}
