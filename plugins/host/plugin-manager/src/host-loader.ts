// Node 24 synchronous `module.registerHooks` loader for external Host plugins with singleton sharing & HMR rollback.

import { realpathSync } from "node:fs";
import { createRequire, registerHooks } from "node:module";
import { dirname, isAbsolute, join, resolve } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import * as acpSdk from "@agentclientprotocol/sdk";
import * as acpSdkV2 from "@agentclientprotocol/sdk/experimental/v2";
import * as acpSdkUnstable from "@agentclientprotocol/sdk/unstable";
import type { Context, Fiber } from "@deepseek-ai/cordis";
import * as cordis from "@deepseek-ai/cordis";
import * as contracts from "@sokami/contracts";
import { SokamiError } from "@sokami/contracts";
import * as pluginSdk from "@sokami/plugin-sdk";
import * as pluginSdkHost from "@sokami/plugin-sdk/host";
import * as processTree from "@sokami/process-tree";
import * as safeNet from "@sokami/safe-net";
import * as textIo from "@sokami/text-io";
import { pathKey } from "@sokami/text-io";
import * as zodMod from "zod";
import { PluginErrorCode } from "./protocol.ts";

const SINGLETON_GLOBAL_KEY = Symbol.for("sokami.host.singletons.v1");
const ANCHOR_MAP_GLOBAL_KEY = Symbol.for("sokami.host.pluginAnchors.v1");
const NODE_MODULES_ROOTS_GLOBAL_KEY = Symbol.for("sokami.host.pluginNodeModulesRoots.v1");
const HOOK_INSTALLED_GLOBAL_KEY = Symbol.for("sokami.host.pluginHooksInstalled.v1");
const SINGLETON_SCHEME = "sokami-singleton:";
const HOST_MOUNT_TIMEOUT_MS = 20_000;

type SingletonTable = Record<string, Record<string, unknown>>;

/** Global compiled-dir-prefix -> `<pluginRealDir>/package.json` map read by the synchronous resolve hook. */
type AnchorMap = Map<string, string>;

/** Ref-counted `<pluginRealDir>/node_modules` prefixes so transitive plugin deps also share Host singletons. */
type NodeModulesRefMap = Map<string, number>;

const g = globalThis as Record<symbol, unknown>;

function getSingletons(): SingletonTable {
  let table = g[SINGLETON_GLOBAL_KEY] as SingletonTable | undefined;
  if (table === undefined) {
    table = {
      "@agentclientprotocol/sdk": acpSdk as unknown as Record<string, unknown>,
      "@agentclientprotocol/sdk/unstable": acpSdkUnstable as unknown as Record<string, unknown>,
      "@agentclientprotocol/sdk/experimental/v2": acpSdkV2 as unknown as Record<string, unknown>,
      "@deepseek-ai/cordis": cordis as unknown as Record<string, unknown>,
      "@sokami/contracts": contracts as unknown as Record<string, unknown>,
      "@sokami/plugin-sdk": pluginSdk as unknown as Record<string, unknown>,
      "@sokami/plugin-sdk/host": pluginSdkHost as unknown as Record<string, unknown>,
      zod: zodMod as unknown as Record<string, unknown>,
      "@sokami/process-tree": processTree as unknown as Record<string, unknown>,
      "@sokami/safe-net": safeNet as unknown as Record<string, unknown>,
      "@sokami/text-io": textIo as unknown as Record<string, unknown>,
    };
    g[SINGLETON_GLOBAL_KEY] = table;
  }
  return table;
}

function getAnchorMap(): AnchorMap {
  let map = g[ANCHOR_MAP_GLOBAL_KEY] as AnchorMap | undefined;
  if (map === undefined) {
    map = new Map<string, string>();
    g[ANCHOR_MAP_GLOBAL_KEY] = map;
  }
  return map;
}

function getNodeModulesRoots(): NodeModulesRefMap {
  let map = g[NODE_MODULES_ROOTS_GLOBAL_KEY] as NodeModulesRefMap | undefined;
  if (map === undefined) {
    map = new Map<string, number>();
    g[NODE_MODULES_ROOTS_GLOBAL_KEY] = map;
  }
  return map;
}

function isInsidePluginNodeModules(parentURL: string | undefined): boolean {
  if (parentURL === undefined || !parentURL.startsWith("file:")) return false;
  const roots = getNodeModulesRoots();
  if (roots.size === 0) return false;
  let parentPath: string;
  try {
    parentPath = fileURLToPath(parentURL);
  } catch {
    return false;
  }
  const key = pathKey(parentPath);
  for (const prefix of roots.keys()) {
    if (key === prefix || key.startsWith(`${prefix}/`)) return true;
  }
  return false;
}

function findAnchorForParent(parentURL: string | undefined): string | undefined {
  if (parentURL === undefined || !parentURL.startsWith("file:")) return undefined;
  let parentPath: string;
  try {
    parentPath = fileURLToPath(parentURL);
  } catch {
    return undefined;
  }
  const key = pathKey(parentPath);
  const anchors = getAnchorMap();
  // Walk exact directory keys first (compiled entries sit directly inside rev-<N>/host.mjs).
  let dir = dirname(parentPath);
  for (let depth = 0; depth < 6; depth += 1) {
    const hit = anchors.get(pathKey(dir));
    if (hit !== undefined) return hit;
    const parent = dirname(dir);
    if (parent === dir) break;
    dir = parent;
  }
  for (const [prefix, pkgPath] of anchors) {
    if (key === prefix || key.startsWith(`${prefix}/`)) return pkgPath;
  }
  return undefined;
}

function isBareSpecifier(specifier: string): boolean {
  if (specifier.startsWith("node:") || specifier.startsWith("file:") || specifier.startsWith("data:")) return false;
  if (specifier.startsWith(SINGLETON_SCHEME)) return false;
  if (specifier.startsWith("./") || specifier.startsWith("../") || specifier === "." || specifier === "..") {
    return false;
  }
  if (specifier.startsWith("/") || isAbsolute(specifier)) return false;
  return true;
}

/**
 * Installs Node 24's public synchronous ESM hooks once per Host process:
 * 1. Redirects Sokami Host singleton imports (`@deepseek-ai/cordis`, `@sokami/contracts`, `zod`, `@sokami/process-tree`,
 *    `@sokami/text-io`) from compiled external plugins into the Host's exact live module instances (`instanceof` holds!).
 * 2. Re-anchors bare third-party npm packages imported from `.compiled/<id>/rev-<N>/` to `<realPluginRoot>/package.json`
 *    so each plugin loads dependencies from its own `node_modules/` (ESM, CJS, and approved `.node` addons).
 */
export function ensureHostPluginHooks(): void {
  getSingletons();
  getAnchorMap();
  getNodeModulesRoots();
  if (g[HOOK_INSTALLED_GLOBAL_KEY] === true) return;
  g[HOOK_INSTALLED_GLOBAL_KEY] = true;

  registerHooks({
    resolve(specifier, context, nextResolve) {
      const singletons = getSingletons();
      const anchorPkg = findAnchorForParent(context.parentURL);
      if (anchorPkg !== undefined) {
        if (Object.hasOwn(singletons, specifier)) {
          return { url: `${SINGLETON_SCHEME}${specifier}`, shortCircuit: true };
        }
        if (isBareSpecifier(specifier)) {
          const anchorUrl = pathToFileURL(anchorPkg).href;
          try {
            return nextResolve(specifier, { ...context, parentURL: anchorUrl });
          } catch {
            // Fallback to CJS `createRequire` resolution for packages without ESM `exports` conditions.
            const req = createRequire(anchorPkg);
            const resolvedPath = req.resolve(specifier);
            return { url: pathToFileURL(resolvedPath).href, shortCircuit: true };
          }
        }
      } else if (Object.hasOwn(singletons, specifier) && isInsidePluginNodeModules(context.parentURL)) {
        // Intercept Host singletons imported transitively by packages inside `<pluginRealDir>/node_modules`.
        return { url: `${SINGLETON_SCHEME}${specifier}`, shortCircuit: true };
      }
      return nextResolve(specifier, context);
    },
    load(url, context, nextLoad) {
      if (url.startsWith(SINGLETON_SCHEME)) {
        const specifier = url.slice(SINGLETON_SCHEME.length);
        const singletons = getSingletons();
        const mod = Object.hasOwn(singletons, specifier) ? singletons[specifier] : undefined;
        if (mod === undefined) {
          throw new Error(`unknown sokami singleton module: ${specifier}`);
        }
        const lines = [
          `const __mod = globalThis[Symbol.for("sokami.host.singletons.v1")][${JSON.stringify(specifier)}];`,
          `export default __mod.default ?? __mod;`,
        ];
        let exportIdx = 0;
        for (const key of Object.keys(mod)) {
          if (key === "default") continue;
          // Use ES2022 string export names so reserved-word exports (e.g. Zod v4's `catch`, `enum`, `function`, `null`, `void`) link cleanly.
          const binding = `__e${exportIdx++}`;
          lines.push(`const ${binding} = __mod[${JSON.stringify(key)}];`);
          lines.push(`export { ${binding} as ${JSON.stringify(key)} };`);
        }
        return { format: "module", source: lines.join("\n"), shortCircuit: true };
      }
      return nextLoad(url, context);
    },
  });
}

/** Registers a compiled revision directory so its imports bind to `pluginRealDir/package.json`. */
export function registerCompiledAnchor(revDir: string, pluginRealDir: string): () => void {
  ensureHostPluginHooks();
  const anchors = getAnchorMap();
  const nmRoots = getNodeModulesRoots();
  const resolvedRev = resolve(revDir);
  const pkgPath = join(pluginRealDir, "package.json");
  const keys = new Set<string>([pathKey(resolvedRev)]);
  try {
    keys.add(pathKey(realpathSync.native(resolvedRev)));
  } catch {
    // Ignore if path vanished.
  }
  const nmDir = resolve(pluginRealDir, "node_modules");
  const nmKeys = new Set<string>([pathKey(nmDir)]);
  try {
    nmKeys.add(pathKey(realpathSync.native(nmDir)));
  } catch {
    // node_modules may not exist for zero-dependency plugins.
  }
  for (const key of keys) anchors.set(key, pkgPath);
  for (const nk of nmKeys) nmRoots.set(nk, (nmRoots.get(nk) ?? 0) + 1);
  let released = false;
  return () => {
    if (released) return;
    released = true;
    for (const key of keys) {
      if (anchors.get(key) === pkgPath) anchors.delete(key);
    }
    for (const nk of nmKeys) {
      const next = (nmRoots.get(nk) ?? 0) - 1;
      if (next <= 0) nmRoots.delete(nk);
      else nmRoots.set(nk, next);
    }
  };
}

/** Normalized Cordis-compatible external plugin module loaded from compiled ESM. */
export interface LoadedExternalPlugin {
  readonly name: string;
  readonly inject?: readonly string[] | Record<string, unknown>;
  readonly apply: (ctx: Context, config?: unknown) => unknown;
  readonly config?: unknown;
}

function parseOptionalPluginConfig(pluginId: string, schemaCandidate: unknown): unknown {
  if (
    schemaCandidate === undefined ||
    schemaCandidate === null ||
    typeof schemaCandidate !== "object" ||
    typeof (schemaCandidate as { safeParse?: unknown }).safeParse !== "function"
  ) {
    return undefined;
  }
  const parsed = (
    schemaCandidate as {
      safeParse(raw: unknown): { success: true; data: unknown } | { success: false; error: unknown };
    }
  ).safeParse({});
  if (!parsed.success) {
    throw new SokamiError(
      PluginErrorCode.loadFailed,
      `host plugin "${pluginId}" Config schema rejected default empty config: ${parsed.error instanceof Error ? parsed.error.message : String(parsed.error)}`,
    );
  }
  return parsed.data;
}

function normalizePluginExport(pluginId: string, raw: Record<string, unknown>): LoadedExternalPlugin {
  const defaultExport = raw.default;
  const target: Record<string, unknown> =
    typeof raw.apply === "function"
      ? raw
      : typeof defaultExport === "function"
        ? { apply: defaultExport }
        : typeof defaultExport === "object" && defaultExport !== null
          ? (defaultExport as Record<string, unknown>)
          : raw;

  if (typeof target.apply !== "function") {
    throw new SokamiError(
      PluginErrorCode.loadFailed,
      `host plugin "${pluginId}" must export an \`apply(ctx)\` function (named or default)`,
    );
  }
  const inject =
    Array.isArray(target.inject) || (typeof target.inject === "object" && target.inject !== null)
      ? (target.inject as readonly string[] | Record<string, unknown>)
      : undefined;
  const config = parseOptionalPluginConfig(pluginId, target.Config ?? raw.Config);
  return {
    // Always namespace the Cordis fiber as `ext.<id>` so rpc/settings/credentials/tools/logger track ownership cleanly.
    name: `ext.${pluginId}`,
    ...(inject !== undefined ? { inject } : {}),
    ...(config !== undefined ? { config } : {}),
    apply: target.apply as (ctx: Context, config?: unknown) => unknown,
  };
}

// Cordis 4.1.0 FiberState numeric values (`declare const enum` has no runtime object).
const FIBER_PENDING = 0;
const FIBER_LOADING = 1;
const FIBER_ACTIVE = 2;
const FIBER_UNLOADING = 5;

function missingServices(ctx: Context, fiber: Fiber): string[] {
  return Object.keys(fiber.inject).filter(
    (key) => (ctx as unknown as { get(k: string): unknown }).get(key) === undefined,
  );
}

/** Handle to one mounted external Host plugin revision. */
export interface MountedExternalHost {
  readonly id: string;
  readonly rev: number;
  readonly entryPath: string;
  readonly pluginRealDir: string;
  readonly hash: string;
  dispose(): Promise<void>;
}

/** Imports `<revDir>/host.mjs` and mounts it onto `ctx`, throwing a descriptive `SokamiError` on failure or missing service. */
export async function importAndMountHostPlugin(
  ctx: Context,
  input: {
    readonly id: string;
    readonly rev: number;
    readonly revDir: string;
    readonly entryPath: string;
    readonly pluginRealDir: string;
    readonly hash: string;
  },
): Promise<MountedExternalHost> {
  const releaseAnchor = registerCompiledAnchor(input.revDir, input.pluginRealDir);
  let normalized: LoadedExternalPlugin;
  try {
    const modUrl = `${pathToFileURL(input.entryPath).href}?rev=${input.rev}`;
    const raw = (await import(modUrl)) as Record<string, unknown>;
    normalized = normalizePluginExport(input.id, raw);
  } catch (error) {
    releaseAnchor();
    if (error instanceof SokamiError) throw error;
    throw new SokamiError(
      PluginErrorCode.loadFailed,
      `failed to import host plugin "${input.id}": ${error instanceof Error ? error.message : String(error)}`,
      { cause: error },
    );
  }

  const mount = ctx.plugin.bind(ctx) as (plugin: LoadedExternalPlugin, config?: unknown) => Fiber & PromiseLike<Fiber>;
  const fiber = mount(normalized, normalized.config);

  const verdict = await new Promise<{ ok: true } | { ok: false; error: unknown; missing?: string[] }>(
    (resolveMount) => {
      let done = false;
      let scheduled = false;
      const finish = (result: { ok: true } | { ok: false; error: unknown; missing?: string[] }): void => {
        if (done) return;
        done = true;
        clearTimeout(timeoutId);
        off();
        resolveMount(result);
      };
      const timeoutId = setTimeout(() => {
        finish({
          ok: false,
          error: new SokamiError(
            PluginErrorCode.loadFailed,
            `host plugin "${input.id}" mount timed out (${HOST_MOUNT_TIMEOUT_MS}ms)`,
          ),
        });
      }, HOST_MOUNT_TIMEOUT_MS);
      const check = (): void => {
        scheduled = false;
        if (done) return;
        if (fiber.state === FIBER_LOADING || fiber.state === FIBER_UNLOADING) return;
        if (fiber.state === FIBER_PENDING && missingServices(ctx, fiber).length === 0) return;
        void Promise.resolve(fiber).then(
          () => {
            if (fiber.state === FIBER_PENDING) {
              finish({ ok: false, error: undefined, missing: missingServices(ctx, fiber) });
            } else if (fiber.state === FIBER_ACTIVE) {
              finish({ ok: true });
            } else {
              finish({
                ok: false,
                error: new Error(`host plugin "${input.id}" disposed itself during activation (state=${fiber.state})`),
              });
            }
          },
          (error: unknown) => finish({ ok: false, error }),
        );
      };
      const schedule = (): void => {
        if (scheduled || done) return;
        scheduled = true;
        queueMicrotask(check);
      };
      const off = ctx.on("internal/status", schedule);
      schedule();
    },
  );

  if (!verdict.ok) {
    try {
      // Cordis `fiber.dispose()` returns `undefined` when already disposed (state === 4).
      await Promise.resolve(fiber.dispose());
    } catch {
      // Preserve the original activation failure.
    } finally {
      releaseAnchor();
    }
    if (verdict.missing !== undefined && verdict.missing.length > 0) {
      throw new SokamiError(
        PluginErrorCode.loadFailed,
        `host plugin "${input.id}" is missing required services: ${verdict.missing.join(", ")}`,
      );
    }
    const err = verdict.error;
    if (err instanceof SokamiError) throw err;
    throw new SokamiError(
      PluginErrorCode.loadFailed,
      `host plugin "${input.id}" failed to start: ${err instanceof Error ? err.message : String(err)}`,
      { cause: err },
    );
  }

  let disposed = false;
  return {
    id: input.id,
    rev: input.rev,
    entryPath: input.entryPath,
    pluginRealDir: input.pluginRealDir,
    hash: input.hash,
    async dispose() {
      if (disposed) return;
      disposed = true;
      try {
        await Promise.resolve(fiber.dispose());
      } finally {
        releaseAnchor();
      }
    },
  };
}
