// Profile mechanics shared by both entries: typed manifest entries, the user patch, and assembly with its verdict.

import type { Context, Fiber } from "@deepseek-ai/cordis";
import { SokamiError } from "@sokami/contracts";
import { z } from "zod";

/** `code` of the `SokamiError` thrown for anything wrong in `profile.patch.json`. */
export const PROFILE_INVALID = "profile.invalid";

/** A plugin as `import * as x from "@sokami/host-x"` yields it. */
export interface PluginModule {
  name?: string;
  inject?: readonly string[];
  Config?: z.ZodType;
  apply(ctx: Context, config: never): unknown;
}

/** The `config` an entry accepts: the input type of the plugin's `Config`, or nothing when it has none. */
export type ConfigInput<P> = P extends { Config: z.ZodType<unknown, infer Input> } ? Input : undefined;

/** One line of a profile manifest. */
export interface ProfileEntry<P extends PluginModule = PluginModule> {
  id: string;
  plugin: P;
  config?: ConfigInput<P>;
  disabled?: boolean;
}

/** Types an entry's `config` from its plugin's `Config`, then widens it so entries of different plugins fit one list. */
export function entry<P extends PluginModule>(entry: ProfileEntry<P>): ProfileEntry {
  const { id, plugin, config, disabled } = entry;
  const widened: ProfileEntry = { id, plugin };
  if (config !== undefined) widened.config = config;
  if (disabled !== undefined) widened.disabled = disabled;
  return widened;
}

/** Checks that entry ids are unique and equal their plugins' exported names, and returns the manifest read-only. */
export function defineProfile(entries: ProfileEntry[]): readonly ProfileEntry[] {
  const seen = new Set<string>();
  for (const { id, plugin } of entries) {
    if (seen.has(id)) throw new Error(`defineProfile: duplicate entry id "${id}"`);
    if (plugin.name !== id) {
      throw new Error(`defineProfile: entry id "${id}" is not its plugin's name ${JSON.stringify(plugin.name)}`);
    }
    seen.add(id);
  }
  return Object.freeze([...entries]);
}

const entryPatchSchema = z.strictObject({
  disabled: z.boolean().optional(),
  config: z.record(z.string(), z.unknown()).optional(),
});
/** Schema of one section of the user patch, for the process boundary that hands a section on. */
export const profilePatchSectionSchema = z.record(z.string(), entryPatchSchema);
const patchSchema = z.strictObject({
  host: profilePatchSectionSchema.optional(),
  desktop: profilePatchSectionSchema.optional(),
});

/** One section of the user patch: entry id to what the user changed about it. */
export type ProfilePatchSection = Record<
  string,
  { disabled?: boolean | undefined; config?: Record<string, unknown> | undefined }
>;

/** The parsed content of `profile.patch.json`. */
export interface ProfilePatch {
  host?: ProfilePatchSection | undefined;
  desktop?: ProfilePatchSection | undefined;
}

function invalid(path: string, reason: string): SokamiError {
  return new SokamiError(PROFILE_INVALID, `profile.patch.json: ${path}: ${reason}`, { details: { path } });
}

function firstIssue(error: z.ZodError, prefix: readonly string[], empty: string): SokamiError {
  const issue = error.issues[0];
  const path = [...prefix, ...(issue?.path ?? []).map(String)].join(".");
  return invalid(path === "" ? empty : path, issue?.message ?? "invalid");
}

/** Parses the file content and checks its shape. It does not look at any manifest. */
export function parseProfilePatch(text: string): ProfilePatch {
  let json: unknown;
  try {
    json = JSON.parse(text);
  } catch (error) {
    throw invalid("(file)", `not valid JSON: ${error instanceof Error ? error.message : String(error)}`);
  }
  const parsed = patchSchema.safeParse(json);
  if (!parsed.success) throw firstIssue(parsed.error, [], "(root)");
  return parsed.data;
}

/** An entry ready to mount: enabled, with the patch already merged into its config. */
export interface ResolvedEntry {
  id: string;
  plugin: PluginModule;
  config: unknown;
}

/** Lays one section of the patch over a manifest and returns the entries to mount. */
export function resolveProfile(
  entries: readonly ProfileEntry[],
  patch: ProfilePatchSection | undefined,
  section: "host" | "desktop",
): ResolvedEntry[] {
  const ids = new Set(entries.map((item) => item.id));
  for (const id of Object.keys(patch ?? {})) {
    if (!ids.has(id)) throw invalid(`${section}.${id}`, "no entry with this id in the profile");
  }
  const resolved: ResolvedEntry[] = [];
  for (const item of entries) {
    const change = patch?.[item.id];
    const schema = item.plugin.Config;
    if (change?.config !== undefined && schema === undefined) {
      throw invalid(`${section}.${item.id}.config`, "this plugin takes no config");
    }
    if (change?.disabled ?? item.disabled ?? false) continue;
    if (schema === undefined) {
      resolved.push({ id: item.id, plugin: item.plugin, config: undefined });
      continue;
    }
    const base: Record<string, unknown> = item.config ?? {};
    const merged = { ...base, ...change?.config };
    const checked = schema.safeParse(merged);
    if (!checked.success) throw firstIssue(checked.error, [section, item.id, "config"], "");
    // Defaults are filled in by Cordis before apply(), not here.
    resolved.push({ id: item.id, plugin: item.plugin, config: merged });
  }
  return resolved;
}

/** Whether every mounted entry started, and if not, which failed and which are still waiting for a service. */
export type AssemblyResult =
  | { ok: true }
  | { ok: false; failed: { id: string; error: unknown }[]; waiting: { id: string; missing: string[] }[] };

/** The unload handle of one mounted entry. */
export interface MountedEntry {
  readonly id: string;
  /** Unloads the entry and settles once all of its cleanup has finished. */
  dispose(): Promise<void>;
}

/** What `assemble` returns: the verdict and every entry's unload handle, in the order of `entries`. */
export interface Assembly {
  readonly result: AssemblyResult;
  readonly mounted: readonly MountedEntry[];
}

// FiberState is a `declare const enum` in Cordis 4.1.0: no runtime export, so compare against the numeric values.
const PENDING = 0;
const LOADING = 1;
const FAILED = 3;
const UNLOADING = 5;

type Mount = (plugin: PluginModule, config: unknown) => Fiber & PromiseLike<Fiber>;

function missingServices(ctx: Context, fiber: Fiber): string[] {
  return Object.keys(fiber.inject).filter((key) => ctx.get(key) === undefined);
}

/**
 * Mounts the entries on `ctx` and settles once assembly has a verdict. It never rejects and sets no time limit:
 * an `apply` that never finishes means it never settles.
 */
export function assemble(ctx: Context, entries: readonly ResolvedEntry[]): Promise<Assembly> {
  // Entries hold plugins of unrelated config types; Cordis validates each config against the plugin's own schema.
  const mount = ctx.plugin.bind(ctx) as Mount;
  const fibers = entries.map((item) => ({ id: item.id, fiber: mount(item.plugin, item.config) }));
  const mounted: MountedEntry[] = fibers.map(({ id, fiber }) => ({ id, dispose: () => fiber.dispose() }));

  return new Promise((resolve) => {
    let scheduled = false;
    let done = false;
    const check = (): void => {
      scheduled = false;
      if (done) return;
      // A failing plugin passes through LOADING, UNLOADING, FAILED, so UNLOADING counts as in progress too.
      if (fibers.some(({ fiber }) => fiber.state === LOADING || fiber.state === UNLOADING)) return;
      // A PENDING fiber whose services all exist is about to start.
      if (fibers.some(({ fiber }) => fiber.state === PENDING && missingServices(ctx, fiber).length === 0)) return;
      done = true;
      off();
      // Awaiting a FAILED fiber rejects with the plugin's error; awaiting any other fiber fulfils.
      void Promise.allSettled(fibers.map(({ fiber }) => Promise.resolve(fiber))).then((settled) => {
        const failed: { id: string; error: unknown }[] = [];
        const waiting: { id: string; missing: string[] }[] = [];
        fibers.forEach(({ id, fiber }, index) => {
          const outcome = settled[index];
          if (fiber.state === FAILED) {
            failed.push({ id, error: outcome?.status === "rejected" ? outcome.reason : undefined });
          } else if (fiber.state === PENDING) {
            waiting.push({ id, missing: missingServices(ctx, fiber) });
          }
        });
        const result: AssemblyResult =
          failed.length + waiting.length === 0 ? { ok: true } : { ok: false, failed, waiting };
        resolve({ result, mounted });
      });
    };
    const schedule = (): void => {
      if (scheduled || done) return;
      scheduled = true;
      queueMicrotask(check);
    };
    const off = ctx.on("internal/status", schedule);
    schedule();
  });
}
