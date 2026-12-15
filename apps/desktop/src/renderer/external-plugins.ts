// Phase-2 external desktop plugin loader with strict-CSP same-origin ESM factories and zero-flicker CSS/Cordis HMR.

import type { Context, Fiber } from "@deepseek-ai/cordis";
import { KeyedMutex } from "@sokami/contracts";
import type {} from "@sokami/desktop-connection";
import type { PluginDesktopBundle, PluginDesktopSyncPayload } from "@sokami/host-plugin-manager/protocol";
import { ensureExternalSharedModules, requireSharedModule } from "./shared-modules.ts";

// Cordis 4.x FiberState numeric values (`declare const enum` has no runtime export).
const FIBER_PENDING = 0;
const FIBER_LOADING = 1;
const FIBER_ACTIVE = 2;
const FIBER_UNLOADING = 5;

const PLUGIN_URL_PREFIX = "sokami://app/plugins/";
const MOUNT_TIMEOUT_MS = 15_000;

type PluginFactory = (
  require: (id: string) => unknown,
  module: { exports: Record<string, unknown> },
  exports: Record<string, unknown>,
) => void;

interface NormalizedDesktopPlugin {
  readonly name: string;
  readonly inject?: readonly string[] | Record<string, unknown>;
  readonly apply: (ctx: Context, config?: unknown) => unknown;
}

interface MountedDesktopPlugin {
  readonly id: string;
  readonly rev: number;
  readonly hash: string;
  readonly normalized: NormalizedDesktopPlugin;
  readonly cssLink?: HTMLLinkElement;
  readonly fiber: Fiber;
  disposeFiber(): Promise<void>;
  disposeAll(): Promise<void>;
}

function assertPluginUrl(url: string, label: string): void {
  if (!url.startsWith(PLUGIN_URL_PREFIX)) {
    throw new Error(`invalid ${label} URL "${url}": must begin with ${PLUGIN_URL_PREFIX}`);
  }
}

function cacheBustedUrl(baseUrl: string, rev: number, hash: string): string {
  return `${baseUrl}?rev=${rev}&h=${encodeURIComponent(hash)}`;
}

function normalizeDesktopExport(id: string, raw: Record<string, unknown>): NormalizedDesktopPlugin {
  const def = raw.default;
  const target: Record<string, unknown> =
    typeof raw.apply === "function"
      ? raw
      : typeof def === "function"
        ? { apply: def }
        : typeof def === "object" && def !== null
          ? (def as Record<string, unknown>)
          : raw;

  if (typeof target.apply !== "function") {
    throw new Error(`desktop plugin "${id}" must export an \`apply(ctx)\` function`);
  }
  const inject =
    Array.isArray(target.inject) || (typeof target.inject === "object" && target.inject !== null)
      ? (target.inject as readonly string[] | Record<string, unknown>)
      : undefined;
  return {
    name: `ext.${id}`,
    ...(inject !== undefined ? { inject } : {}),
    apply: target.apply as (ctx: Context, config?: unknown) => unknown,
  };
}

function missingServices(ctx: Context, fiber: Fiber): string[] {
  return Object.keys(fiber.inject).filter(
    (key) => (ctx as unknown as { get(k: string): unknown }).get(key) === undefined,
  );
}

async function mountDesktopFiber(ctx: Context, plugin: NormalizedDesktopPlugin): Promise<Fiber> {
  const mount = ctx.plugin.bind(ctx) as (p: NormalizedDesktopPlugin, config?: unknown) => Fiber & PromiseLike<Fiber>;
  const fiber = mount(plugin, undefined);

  const verdict = await new Promise<{ ok: true } | { ok: false; error: unknown; missing?: string[] }>((resolve) => {
    let done = false;
    let scheduled = false;
    const finish = (result: { ok: true } | { ok: false; error: unknown; missing?: string[] }): void => {
      if (done) return;
      done = true;
      clearTimeout(timeoutId);
      off();
      resolve(result);
    };
    const timeoutId = setTimeout(() => {
      finish({
        ok: false,
        error: new Error(`desktop plugin "${plugin.name}" mount timed out (${MOUNT_TIMEOUT_MS}ms)`),
      });
    }, MOUNT_TIMEOUT_MS);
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
              error: new Error(`desktop plugin "${plugin.name}" ended in non-active fiber state (${fiber.state})`),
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
  });

  if (!verdict.ok) {
    await Promise.resolve(fiber.dispose()).catch(() => {});
    if (verdict.missing !== undefined && verdict.missing.length > 0) {
      throw new Error(`missing required desktop services: ${verdict.missing.join(", ")}`);
    }
    throw verdict.error instanceof Error ? verdict.error : new Error(String(verdict.error));
  }
  return fiber;
}

/** Inserts a stylesheet link and waits for load (timeout/error resolves softly so HMR never deadlocks). */
function loadStylesheet(pluginId: string, rev: number, hash: string, cssUrl: string): Promise<HTMLLinkElement> {
  return new Promise((resolve) => {
    const link = document.createElement("link");
    link.rel = "stylesheet";
    link.href = cacheBustedUrl(cssUrl, rev, hash);
    link.dataset.sokamiPlugin = pluginId;
    link.dataset.sokamiRev = String(rev);
    let settled = false;
    const finish = (): void => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      resolve(link);
    };
    const timer = setTimeout(finish, 4_000);
    link.addEventListener("load", finish, { once: true });
    link.addEventListener("error", finish, { once: true });
    document.head.appendChild(link);
  });
}

function escapeAttrValue(value: string): string {
  if (typeof CSS !== "undefined" && typeof CSS.escape === "function") {
    return CSS.escape(value);
  }
  return value.replace(/[^a-zA-Z0-9_-]/g, "\\$&");
}

function removeStaleStylesheets(pluginId: string, keepLink?: HTMLLinkElement): void {
  const selector = `link[data-sokami-plugin="${escapeAttrValue(pluginId)}"]`;
  for (const node of document.head.querySelectorAll(selector)) {
    const link = node as HTMLLinkElement;
    if (keepLink !== undefined && link === keepLink) continue;
    link.remove();
  }
}

/**
 * Attaches the external desktop plugin runtime to `ctx` after phase-1 built-in handover succeeds.
 * Subscribes to `plugin/desktopSync` for live zero-flicker HMR (with rollback, mount timeout, and epoch guards)
 * and fetches `plugin/desktopManifest` on every connect.
 */
export function attachExternalDesktopPlugins(ctx: Context): () => void {
  const host = ctx.get("host");
  if (host === undefined) return () => {};
  const logger = ctx.logger("external-plugins");
  const mutex = new KeyedMutex();
  const mounted = new Map<string, MountedDesktopPlugin>();
  const desired = new Map<string, PluginDesktopBundle | null>();
  const touchedEpoch = new Map<string, number>();
  const deployments = new Map<string, number>();
  let safeModeActive = false;
  let syncEpoch = 0;
  let lastSyncAllEpoch = 0;
  let disposed = false;

  const isStaleBundle = (bundle: PluginDesktopBundle): boolean => {
    if (disposed || safeModeActive) return true;
    const want = desired.get(bundle.id);
    return want !== bundle;
  };

  const report = (id: string, rev: number, deployment: number, ok: boolean, error?: unknown): void => {
    if (disposed || deployments.get(id) !== deployment) return;
    const msg = error instanceof Error ? error.message : error === undefined ? undefined : String(error);
    const details = error instanceof Error ? error.stack : undefined;
    void host
      .request("plugin/reportDesktop", {
        id,
        rev,
        deployment,
        ok,
        ...(msg !== undefined ? { error: msg.slice(0, 4096) } : {}),
        ...(details !== undefined ? { details: details.slice(0, 65536) } : {}),
      })
      .catch((error: unknown) => logger.warn("could not report desktop mount", { id, deployment, error }));
  };

  const makeMountedRecord = (
    id: string,
    rev: number,
    hash: string,
    normalized: NormalizedDesktopPlugin,
    fiber: Fiber,
    cssLink?: HTMLLinkElement,
  ): MountedDesktopPlugin => ({
    id,
    rev,
    hash,
    normalized,
    fiber,
    ...(cssLink !== undefined ? { cssLink } : {}),
    disposeFiber: async () => {
      await Promise.resolve(fiber.dispose());
    },
    disposeAll: async () => {
      try {
        await Promise.resolve(fiber.dispose());
      } finally {
        cssLink?.remove();
      }
    },
  });

  const unloadOne = (id: string): Promise<void> =>
    mutex.run(id, async () => {
      const prev = mounted.get(id);
      if (prev !== undefined) {
        mounted.delete(id);
        await prev.disposeAll();
      }
      removeStaleStylesheets(id);
    });

  const loadOne = (bundle: PluginDesktopBundle): Promise<void> =>
    mutex.run(bundle.id, async () => {
      if (isStaleBundle(bundle)) return;
      const prev = mounted.get(bundle.id);
      if (prev !== undefined) {
        if (prev.rev === bundle.rev && prev.hash === bundle.hash) {
          report(bundle.id, bundle.rev, bundle.deployment, true);
          return;
        }
      }

      let newLink: HTMLLinkElement | undefined;
      let disposedPrev = false;
      try {
        assertPluginUrl(bundle.entryUrl, "desktop entry");
        if (bundle.cssUrl !== undefined) {
          assertPluginUrl(bundle.cssUrl, "desktop stylesheet");
          // 1. Pre-load new CSS BEFORE disposing the old fiber so updated styles swap with zero flicker.
          newLink = await loadStylesheet(bundle.id, bundle.rev, bundle.hash, bundle.cssUrl);
          if (isStaleBundle(bundle)) {
            newLink.remove();
            return;
          }
        }

        // 2. Import the same-origin ESM factory module (complies with strict `script-src 'self'` CSP).
        const moduleUrl = cacheBustedUrl(bundle.entryUrl, bundle.rev, bundle.hash);
        const wrapper = (await import(/* @vite-ignore */ moduleUrl)) as { default?: unknown };
        if (isStaleBundle(bundle)) {
          newLink?.remove();
          return;
        }
        if (typeof wrapper.default !== "function") {
          throw new Error(`compiled desktop module for "${bundle.id}" has no default factory function`);
        }
        const factory = wrapper.default as PluginFactory;

        // 3. Ensure deferred external shared modules (`lucide-react`, `@sokami/ui-desktop/*`) are loaded,
        //    then execute the CJS factory against the frozen shared-module table.
        await ensureExternalSharedModules();
        if (isStaleBundle(bundle)) {
          newLink?.remove();
          return;
        }
        const cjsModule: { exports: Record<string, unknown> } = { exports: {} };
        factory(requireSharedModule, cjsModule, cjsModule.exports);
        const normalized = normalizeDesktopExport(bundle.id, cjsModule.exports);

        // 4. Dispose ONLY the previous Cordis fiber (keep `prev.cssLink` until mount succeeds for rollback).
        if (prev !== undefined) {
          mounted.delete(bundle.id);
          disposedPrev = true;
          await prev.disposeFiber();
          if (isStaleBundle(bundle)) {
            prev.cssLink?.remove();
            newLink?.remove();
            removeStaleStylesheets(bundle.id);
            return;
          }
        }

        // 5. Mount the new desktop Cordis fiber with bounded timeout.
        const fiber = await mountDesktopFiber(ctx, normalized);
        if (isStaleBundle(bundle)) {
          await Promise.resolve(fiber.dispose()).catch(() => {});
          prev?.cssLink?.remove();
          newLink?.remove();
          removeStaleStylesheets(bundle.id);
          return;
        }

        removeStaleStylesheets(bundle.id, newLink);
        mounted.set(bundle.id, makeMountedRecord(bundle.id, bundle.rev, bundle.hash, normalized, fiber, newLink));
        logger.info("mounted external desktop plugin", { id: bundle.id, rev: bundle.rev });
        report(bundle.id, bundle.rev, bundle.deployment, true);
      } catch (error) {
        newLink?.remove();
        // Transactional rollback: if the previous revision was disposed, restore its fiber & stylesheet.
        if (disposedPrev && prev !== undefined && !disposed && !safeModeActive && !isStaleBundle(bundle)) {
          try {
            const restoredFiber = await mountDesktopFiber(ctx, prev.normalized);
            if (disposed || safeModeActive || isStaleBundle(bundle)) {
              await Promise.resolve(restoredFiber.dispose()).catch(() => {});
              prev.cssLink?.remove();
            } else {
              mounted.set(
                prev.id,
                makeMountedRecord(prev.id, prev.rev, prev.hash, prev.normalized, restoredFiber, prev.cssLink),
              );
              removeStaleStylesheets(prev.id, prev.cssLink);
              logger.warn("rolled back external desktop plugin to previous revision", {
                id: prev.id,
                failedRev: bundle.rev,
                restoredRev: prev.rev,
              });
            }
          } catch (rollbackError) {
            prev.cssLink?.remove();
            removeStaleStylesheets(prev.id);
            logger.error("failed to roll back external desktop plugin", {
              id: prev.id,
              restoredRev: prev.rev,
              error: rollbackError,
            });
          }
        }
        logger.error("failed to load external desktop plugin", { id: bundle.id, rev: bundle.rev, error });
        if (!isStaleBundle(bundle)) report(bundle.id, bundle.rev, bundle.deployment, false, error);
      }
    });

  const syncAll = async (
    safeMode: boolean,
    bundles: readonly PluginDesktopBundle[],
    epoch?: number,
    preserveNewerPerPlugin = false,
  ): Promise<void> => {
    if (disposed) return;
    if (epoch !== undefined && epoch < lastSyncAllEpoch) return;
    if (!preserveNewerPerPlugin && epoch !== undefined && epoch !== syncEpoch) return;
    safeModeActive = safeMode;
    const knownIds = new Set<string>([...mounted.keys(), ...desired.keys()]);
    if (safeMode) {
      for (const id of knownIds) {
        if (preserveNewerPerPlugin && epoch !== undefined && (touchedEpoch.get(id) ?? 0) > epoch) continue;
        desired.set(id, null);
      }
      await Promise.allSettled([...knownIds].filter((id) => desired.get(id) === null).map((id) => unloadOne(id)));
      return;
    }
    const desiredIds = new Set<string>();
    const toLoad: PluginDesktopBundle[] = [];
    for (const bundle of bundles) {
      desiredIds.add(bundle.id);
      if (preserveNewerPerPlugin && epoch !== undefined && (touchedEpoch.get(bundle.id) ?? 0) > epoch) continue;
      if ((deployments.get(bundle.id) ?? 0) > bundle.deployment) continue;
      deployments.set(bundle.id, bundle.deployment);
      desired.set(bundle.id, bundle);
      toLoad.push(bundle);
    }
    const toUnload: string[] = [];
    for (const id of knownIds) {
      if (preserveNewerPerPlugin && epoch !== undefined && (touchedEpoch.get(id) ?? 0) > epoch) continue;
      if (!desiredIds.has(id)) {
        desired.set(id, null);
        toUnload.push(id);
      }
    }
    if (toUnload.length > 0) {
      await Promise.allSettled(toUnload.map((id) => unloadOne(id)));
    }
    if (disposed || (epoch !== undefined && epoch < lastSyncAllEpoch)) return;
    await Promise.allSettled(toLoad.map((bundle) => loadOne(bundle)));
  };

  const handleSync = (payload: PluginDesktopSyncPayload): void => {
    if (disposed) return;
    syncEpoch += 1;
    const epoch = syncEpoch;
    if (payload.action === "sync_all") {
      lastSyncAllEpoch = epoch;
      void syncAll(payload.safeMode, payload.bundles, epoch);
    } else if (payload.action === "load") {
      if ((deployments.get(payload.bundle.id) ?? 0) > payload.bundle.deployment) return;
      deployments.set(payload.bundle.id, payload.bundle.deployment);
      safeModeActive = false;
      touchedEpoch.set(payload.bundle.id, epoch);
      desired.set(payload.bundle.id, payload.bundle);
      void loadOne(payload.bundle);
    } else if (payload.action === "unload") {
      const { pluginId, rev, deployment } = payload;
      if ((deployments.get(pluginId) ?? 0) > deployment) return;
      deployments.set(pluginId, deployment);
      touchedEpoch.set(pluginId, epoch);
      desired.set(pluginId, null);
      void unloadOne(pluginId).then(
        () => report(pluginId, rev, deployment, true),
        (error: unknown) => report(pluginId, rev, deployment, false, error),
      );
    }
  };

  // Subscribe first so no live notification arriving during `plugin/desktopManifest` is missed.
  const offNotify = host.onNotification("plugin/desktopSync", handleSync);
  const offConnected = host.onConnected(async () => {
    const startEpoch = ++syncEpoch;
    lastSyncAllEpoch = startEpoch;
    deployments.clear();
    desired.clear();
    try {
      const manifest = await host.request("plugin/desktopManifest", {});
      if (disposed || lastSyncAllEpoch > startEpoch) return;
      await syncAll(manifest.safeMode, manifest.bundles, startEpoch, true);
    } catch (error) {
      logger.warn("failed to fetch desktop plugin manifest", { error });
    }
  });

  return () => {
    disposed = true;
    syncEpoch += 1;
    offNotify();
    offConnected();
    const allIds = new Set<string>([...mounted.keys(), ...desired.keys()]);
    desired.clear();
    for (const id of allIds) {
      void unloadOne(id).catch((error: unknown) => logger.warn("failed to unload desktop plugin", { id, error }));
    }
  };
}
