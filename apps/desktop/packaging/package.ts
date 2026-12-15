// Unified cross-platform desktop packager (`--target win|mac|linux [--arch x64|arm64]`).
// Builds `@sokami/app-web`, builds `@sokami/app-desktop`, generates & validates `out/renderer/licenses.json`
// AFTER `electron-vite build` (never wiped by a second build), and invokes `electron-builder` without pnpm's
// `npm_execpath` so `pnpm package:{win,mac,linux}` never hangs in electron-builder's pnpm collector.

import { spawn } from "node:child_process";
import { createHash, createPrivateKey, createPublicKey, sign, verify } from "node:crypto";
import {
  closeSync,
  createReadStream,
  existsSync,
  mkdirSync,
  openSync,
  readdirSync,
  readFileSync,
  rmSync,
  statSync,
  writeFileSync,
} from "node:fs";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";

export type PackageTarget = "win" | "mac" | "linux";
export type PackageArch = "x64" | "arm64";

const desktopDir = resolve(dirname(fileURLToPath(import.meta.url)), "..");
const repoRoot = resolve(desktopDir, "..", "..");

export function defaultArchForTarget(target: PackageTarget, hostArch: string = process.arch): PackageArch {
  if (target === "win") return "x64";
  return hostArch === "arm64" ? "arm64" : "x64";
}

export function parsePackageArgs(
  argv: readonly string[],
  hostArch: string = process.arch,
): { readonly target: PackageTarget; readonly arch: PackageArch } {
  let target: PackageTarget = "win";
  let arch: PackageArch | undefined;
  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i];
    if (arg === "--target") {
      const next = argv[i + 1];
      if (next !== "win" && next !== "mac" && next !== "linux") {
        throw new Error(`Unsupported --target "${next ?? ""}". Expected win, mac, or linux.`);
      }
      target = next;
      i += 1;
    } else if (arg === "--arch") {
      const next = argv[i + 1];
      if (next !== "x64" && next !== "arm64") {
        throw new Error(`Unsupported --arch "${next ?? ""}". Expected x64 or arm64.`);
      }
      arch = next;
      i += 1;
    } else if (arg?.startsWith("--target=")) {
      const val = arg.slice("--target=".length);
      if (val !== "win" && val !== "mac" && val !== "linux") {
        throw new Error(`Unsupported --target "${val}". Expected win, mac, or linux.`);
      }
      target = val;
    } else if (arg?.startsWith("--arch=")) {
      const val = arg.slice("--arch=".length);
      if (val !== "x64" && val !== "arm64") {
        throw new Error(`Unsupported --arch "${val}". Expected x64 or arm64.`);
      }
      arch = val;
    } else if (arg === "--win" || arg === "--mac" || arg === "--linux") {
      target = arg.slice(2) as PackageTarget;
    } else {
      throw new Error(`Unknown packaging argument "${arg ?? ""}".`);
    }
  }
  const resolvedArch = arch ?? defaultArchForTarget(target, hostArch);
  if (target === "win" && resolvedArch === "arm64") {
    throw new Error(
      'Unsupported target/arch combination "--target win --arch arm64": apps/desktop/package.json currently bundles Windows x64 native dependencies only.',
    );
  }
  return { target, arch: resolvedArch };
}

export function electronBinaryPath(root: string, target: PackageTarget): string {
  const distDir = join(root, "node_modules", "electron", "dist");
  if (target === "win") return join(distDir, "electron.exe");
  if (target === "mac") return join(distDir, "Electron.app", "Contents", "MacOS", "Electron");
  return join(distDir, "electron");
}

export function buildElectronBuilderArgs(target: PackageTarget, arch: PackageArch): string[] {
  if (target === "win") return ["--win", "nsis", "portable", "zip", `--${arch}`, "--publish", "never"];
  if (target === "mac") return ["--mac", "dmg", "zip", `--${arch}`, "--publish", "never"];
  return ["--linux", "AppImage", "deb", `--${arch}`, "--publish", "never"];
}

const BLANK_SIGNING_ENV_KEYS = [
  "CSC_LINK",
  "CSC_KEY_PASSWORD",
  "CSC_INSTALLER_LINK",
  "CSC_INSTALLER_KEY_PASSWORD",
  "WIN_CSC_LINK",
  "WIN_CSC_KEY_PASSWORD",
] as const;

const BUILD_STRIPPED_SIGNING_ENV_KEYS = [
  ...BLANK_SIGNING_ENV_KEYS,
  "CSC_NAME",
  "APPLE_API_KEY",
  "APPLE_API_KEY_ID",
  "APPLE_API_ISSUER",
  "APPLE_ID",
  "APPLE_APP_SPECIFIC_PASSWORD",
  "APPLE_TEAM_ID",
] as const;

/**
 * Environment passed ONLY to the final `electron-builder` invocation:
 * preserves real code-signing secrets (`CSC_*` / `WIN_CSC_*` / `APPLE_*`) while stripping blank secret
 * placeholders (GitHub Actions unset secrets expand to `""`, which makes macOS `app-builder-lib` throw
 * `InvalidConfigurationError`) and always isolating `SOKAMI_UPDATE_ED25519_PRIVATE_KEY`.
 */
export function signingBuilderEnv(baseEnv: NodeJS.ProcessEnv = process.env): NodeJS.ProcessEnv {
  const env: NodeJS.ProcessEnv = { ...baseEnv };
  delete env.ELECTRON_RUN_AS_NODE;
  // The detached manifest key belongs only to the final in-process `writeLatestYml()` step.
  delete env.SOKAMI_UPDATE_ED25519_PRIVATE_KEY;
  delete env.npm_execpath;
  delete env.npm_config_user_agent;
  // GitHub Actions expands unset secrets to `""`. On macOS, app-builder-lib checks `cscLink == null` rather than
  // `cscLink === ""`, turning an empty `CSC_LINK` into `projectDir` and throwing `InvalidConfigurationError`.
  for (const key of BLANK_SIGNING_ENV_KEYS) {
    if (env[key] !== undefined && env[key].trim() === "") {
      delete env[key];
    }
  }
  return env;
}

/**
 * Environment passed to build/compile/probe child processes (`vite`, `electron-vite`, `csc.exe`,
 * `sokami-win-sandbox.exe --probe`, `generate-licenses.ts`): strips ALL code-signing secrets and
 * `SOKAMI_UPDATE_ED25519_PRIVATE_KEY` while preserving public `SOKAMI_UPDATE_*` / `SOKAMI_RELEASE_PAGE_URL`
 * build-time defines consumed by `apps/desktop/electron.vite.config.ts`.
 */
export function cleanBuildEnv(baseEnv: NodeJS.ProcessEnv = process.env): NodeJS.ProcessEnv {
  const env = signingBuilderEnv(baseEnv);
  for (const key of BUILD_STRIPPED_SIGNING_ENV_KEYS) {
    delete env[key];
  }
  return env;
}

/** @deprecated Use `signingBuilderEnv` (for `electron-builder`) or `cleanBuildEnv` (for build/probe children). */
export const cleanPackagingEnv = signingBuilderEnv;

function assertElectronDistReady(target: PackageTarget): void {
  const electronBin = electronBinaryPath(repoRoot, target);
  if (!existsSync(electronBin)) {
    throw new Error(
      `Missing Electron binary at "${electronBin}". Run "node node_modules/electron/install.js" first before packaging.`,
    );
  }
}

/** Fails fast before `electron-builder` wipes `release/win-unpacked` if packaged files are currently running or locked. */
function assertReleaseNotInUse(): void {
  const releaseDir = join(desktopDir, "release");
  const candidates = [
    join(releaseDir, "win-unpacked", "Sokami.exe"),
    join(releaseDir, "win-unpacked", "resources", "app.asar"),
    join(
      releaseDir,
      "win-unpacked",
      "resources",
      "app.asar.unpacked",
      "node_modules",
      "@vscode",
      "ripgrep-win32-x64",
      "bin",
      "rg.exe",
    ),
    join(
      releaseDir,
      "win-unpacked",
      "resources",
      "app.asar.unpacked",
      "node_modules",
      "node-pty",
      "prebuilds",
      "win32-x64",
      "conpty",
      "OpenConsole.exe",
    ),
    join(
      releaseDir,
      "win-unpacked",
      "resources",
      "app.asar.unpacked",
      "node_modules",
      "node-pty",
      "prebuilds",
      "win32-x64",
      "winpty-agent.exe",
    ),
  ];
  if (existsSync(releaseDir)) {
    for (const name of readdirSync(releaseDir)) {
      const lower = name.toLowerCase();
      if (lower.endsWith(".exe") || lower.endsWith(".zip")) {
        candidates.push(join(releaseDir, name));
      }
    }
  }
  for (const filePath of candidates) {
    if (!existsSync(filePath)) continue;
    try {
      if (!statSync(filePath).isFile()) continue;
    } catch {
      continue;
    }
    let fd: number | undefined;
    try {
      fd = openSync(filePath, "r+");
    } catch (error) {
      const code = (error as NodeJS.ErrnoException | null)?.code;
      if (code === "EBUSY" || code === "EPERM" || code === "EACCES") {
        throw new Error(
          `Cannot package Windows artifacts because "${filePath}" is currently running or locked (${code}). Close Sokami first so electron-builder does not partially wipe release/win-unpacked.`,
        );
      }
      throw error;
    } finally {
      if (fd !== undefined) closeSync(fd);
    }
  }
}

/** Hash the actual stream written by the packager. Peak memory is independent of installer size. */
export async function hashArtifact(path: string): Promise<{ size: number; sha512: string }> {
  const hash = createHash("sha512");
  let size = 0;
  for await (const chunk of createReadStream(path)) {
    hash.update(chunk);
    size += chunk.byteLength;
  }
  if (!size) throw new Error("Cannot publish an empty installer");
  return { size, sha512: hash.digest("base64") };
}

/** Writes `release/latest.yml` matching the exact hyphenated NSIS setup executable produced by electron-builder. */
async function writeLatestYml(): Promise<void> {
  const pkg = JSON.parse(readFileSync(join(desktopDir, "package.json"), "utf8")) as {
    version?: string;
    build?: { productName?: string };
  };
  const version = pkg.version?.trim();
  const productName = pkg.build?.productName?.trim() || "Sokami";
  if (version === undefined || version === "") {
    throw new Error("apps/desktop/package.json is missing a valid version.");
  }
  const setupName = `${productName}-Setup-${version}.exe`;
  const setupPath = join(desktopDir, "release", setupName);
  if (!existsSync(setupPath)) {
    throw new Error(`Expected NSIS installer at "${setupPath}" to generate latest.yml.`);
  }
  const { size, sha512 } = await hashArtifact(setupPath);
  const releaseDate = new Date().toISOString();
  const yaml = [
    `version: ${version}`,
    "files:",
    `  - url: ${setupName}`,
    `    sha512: ${sha512}`,
    `    size: ${size}`,
    `path: ${setupName}`,
    `sha512: ${sha512}`,
    `releaseDate: '${releaseDate}'`,
    "",
  ].join("\n");
  const outPath = join(desktopDir, "release", "latest.yml");
  writeFileSync(outPath, yaml, "utf8");
  console.log(`Generated latest.yml for ${setupName} (${size} bytes) -> ${outPath}`);

  const ed25519KeyPem = process.env.SOKAMI_UPDATE_ED25519_PRIVATE_KEY?.trim();
  const ed25519PubPem = process.env.SOKAMI_UPDATE_PUBLIC_KEY?.trim();
  if ((ed25519KeyPem === undefined || ed25519KeyPem === "") && ed25519PubPem !== undefined && ed25519PubPem !== "") {
    throw new Error(
      "SOKAMI_UPDATE_PUBLIC_KEY is configured, but SOKAMI_UPDATE_ED25519_PRIVATE_KEY is missing. Refusing to ship unsigned latest.yml.",
    );
  }
  const sigPath = `${outPath}.sig`;
  if (ed25519KeyPem !== undefined && ed25519KeyPem !== "") {
    const key = createPrivateKey(ed25519KeyPem.replaceAll("\\n", "\n"));
    if (key.asymmetricKeyType !== "ed25519")
      throw new Error("SOKAMI_UPDATE_ED25519_PRIVATE_KEY must be an Ed25519 private key.");
    const payloadBuf = Buffer.from(yaml, "utf8");
    const sigBuf = sign(null, payloadBuf, key);
    if (ed25519PubPem !== undefined && ed25519PubPem !== "") {
      const pubKey = createPublicKey(ed25519PubPem.replaceAll("\\n", "\n"));
      if (pubKey.asymmetricKeyType !== "ed25519" || !verify(null, payloadBuf, pubKey, sigBuf)) {
        throw new Error(
          "Generated latest.yml.sig failed verification against SOKAMI_UPDATE_PUBLIC_KEY (mismatched keypair).",
        );
      }
    }
    writeFileSync(sigPath, `${sigBuf.toString("base64")}\n`, "utf8");
    console.log(`Signed latest.yml with Ed25519 -> ${sigPath}`);
  } else {
    // Never leave a stale signature from an earlier signed build beside an unsigned latest.yml.
    rmSync(sigPath, { force: true });
  }
}

function runStep(
  binName: string,
  args: readonly string[],
  env: NodeJS.ProcessEnv,
  cwd: string = desktopDir,
): Promise<void> {
  const rel =
    binName === "electron-vite"
      ? "electron-vite/bin/electron-vite.js"
      : binName === "vite"
        ? "vite/bin/vite.js"
        : "electron-builder/cli.js";
  const entry = [
    join(cwd, "node_modules", rel),
    join(desktopDir, "node_modules", rel),
    join(repoRoot, "node_modules", rel),
  ].find((p) => existsSync(p));
  if (entry === undefined) throw new Error(`Missing ${binName} entry (${rel})`);

  return new Promise((resolvePromise, reject) => {
    const child = spawn(process.execPath, [entry, ...args], {
      cwd,
      env,
      stdio: "inherit",
    });
    child.once("error", reject);
    child.once("exit", (code) => {
      if (code === 0) resolvePromise();
      else reject(new Error(`${binName} exited with code ${code ?? "null"}`));
    });
  });
}

/** Compiles the standalone Windows zero-UAC restricted-token launcher (`sokami-win-sandbox.exe`) via built-in `csc.exe`. */
async function prepareSandboxResources(target: PackageTarget, env: NodeJS.ProcessEnv): Promise<void> {
  const outSandboxDir = join(desktopDir, "out", "sandbox");
  if (target !== "win") {
    // Clean any leftover Windows sandbox executable before non-Windows packaging so it is never bundled into macOS/Linux.
    rmSync(outSandboxDir, { recursive: true, force: true });
    mkdirSync(outSandboxDir, { recursive: true });
    return;
  }
  mkdirSync(outSandboxDir, { recursive: true });

  const srcCs = join(repoRoot, "plugins", "host", "sandbox", "src", "win-acl-runner.cs");
  if (!existsSync(srcCs)) {
    throw new Error(`Missing Windows sandbox runner source: ${srcCs}`);
  }
  const winDir = process.env.WINDIR ?? process.env.SystemRoot ?? "C:\\Windows";
  const cscCandidates = [
    join(winDir, "Microsoft.NET", "Framework64", "v4.0.30319", "csc.exe"),
    join(winDir, "Microsoft.NET", "Framework", "v4.0.30319", "csc.exe"),
  ];
  const cscExe = cscCandidates.find((p) => existsSync(p));
  if (cscExe === undefined) {
    throw new Error(
      `Cannot build sokami-win-sandbox.exe: .NET Framework csc.exe not found at ${cscCandidates.join(" or ")}`,
    );
  }
  const outExe = join(outSandboxDir, "sokami-win-sandbox.exe");
  await new Promise<void>((resolvePromise, reject) => {
    const child = spawn(cscExe, ["/nologo", "/optimize+", "/platform:anycpu", "/target:exe", `/out:${outExe}`, srcCs], {
      cwd: repoRoot,
      env,
      stdio: "inherit",
    });
    child.once("error", reject);
    child.once("exit", (code) => {
      if (code === 0) resolvePromise();
      else reject(new Error(`csc.exe failed with exit code ${code ?? "null"} while building sokami-win-sandbox.exe`));
    });
  });
  // Smoke-verify the compiled runner immediately (`--probe`).
  await new Promise<void>((resolvePromise, reject) => {
    const probe = spawn(outExe, ["--probe"], { cwd: outSandboxDir, env, stdio: "inherit" });
    probe.once("error", reject);
    probe.once("exit", (code) => {
      if (code === 0) resolvePromise();
      else reject(new Error(`Compiled sokami-win-sandbox.exe --probe failed with exit code ${code ?? "null"}`));
    });
  });
}

export async function packageDesktop(target: PackageTarget, arch?: PackageArch): Promise<void> {
  const resolvedArch = arch ?? defaultArchForTarget(target, process.arch);
  if (target === "win" && resolvedArch === "arm64") {
    throw new Error("Windows ARM64 packaging is not supported yet (package.json win targets are x64-only).");
  }
  if (target === "win") {
    const requireSignature = process.env.SOKAMI_UPDATE_REQUIRE_AUTHENTICODE?.trim() ?? "";
    if (!/^(?:|0|1|true|false)$/i.test(requireSignature)) throw new Error("Invalid SOKAMI_UPDATE_REQUIRE_AUTHENTICODE");
    const pins = process.env.SOKAMI_UPDATE_PUBLISHER_THUMBPRINTS?.split(",")
      .map((s) => s.trim().replaceAll(":", ""))
      .filter(Boolean);
    if (pins?.some((pin) => !/^[\da-f]{64}$/i.test(pin)))
      throw new Error("Invalid Authenticode publisher certificate SHA-256");
    if (
      Boolean(process.env.SOKAMI_UPDATE_PUBLIC_KEY?.trim()) !==
      Boolean(process.env.SOKAMI_UPDATE_ED25519_PRIVATE_KEY?.trim())
    ) {
      throw new Error("SOKAMI_UPDATE_PUBLIC_KEY and SOKAMI_UPDATE_ED25519_PRIVATE_KEY must be configured together");
    }
  }
  const buildEnv = cleanBuildEnv(process.env);
  const builderEnv = signingBuilderEnv(process.env);

  assertElectronDistReady(target);
  if (target === "win") assertReleaseNotInUse();

  await runStep("vite", ["build"], buildEnv, join(repoRoot, "apps", "web"));
  await runStep("electron-vite", ["build"], buildEnv);
  await prepareSandboxResources(target, buildEnv);

  // Generate and strictly validate third-party open-source license manifest into out/renderer/licenses.json
  // right after `electron-vite build` and before `electron-builder` packs app.asar.
  const targetNodePlatform = target === "win" ? "win32" : target === "mac" ? "darwin" : "linux";
  await new Promise<void>((resolvePromise, reject) => {
    const gen = spawn(
      process.execPath,
      [
        join(repoRoot, "scripts", "generate-licenses.ts"),
        join(desktopDir, "out", "renderer", "licenses.json"),
        "--strict",
        "--platform",
        targetNodePlatform,
        "--arch",
        resolvedArch,
      ],
      { cwd: repoRoot, env: buildEnv, stdio: "inherit" },
    );
    gen.once("error", reject);
    gen.once("exit", (code) => {
      if (code === 0) resolvePromise();
      else reject(new Error(`generate-licenses.ts exited with code ${code ?? "null"}`));
    });
  });

  if (target === "win") assertReleaseNotInUse();
  await runStep("electron-builder", buildElectronBuilderArgs(target, resolvedArch), builderEnv);
  if (target === "win") await writeLatestYml();
}

const isMain = process.argv[1] !== undefined && resolve(process.argv[1]) === resolve(import.meta.filename);
if (isMain) {
  const parsed = parsePackageArgs(process.argv.slice(2));
  await packageDesktop(parsed.target, parsed.arch);
}
