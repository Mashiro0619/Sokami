// The client model behind ctx.settings: a mirror of the Host's key-value table. No React, no Cordis.

import type { JsonValue } from "@sokami/contracts";
import { businessCode, CONNECTION_CLOSED } from "@sokami/rpc";
import { createStore, type Source, type Store } from "@sokami/store";
import type { z } from "zod";

/** Whether the initial values have arrived. `failed`: never arrived, and the latest read failed. */
export type SettingsStatus = "loading" | "ready" | "failed";

/** The schema and default of a `view.` key, as its owner declares them. */
export interface StoredDefinition {
  schema: z.ZodType;
  default: unknown;
}

export interface ModelOptions {
  /** One `settings/get`: every value the Host has. */
  read(): Promise<Record<string, JsonValue>>;
  /** One `settings/set`. */
  write(key: string, value: JsonValue): Promise<void>;
  logWarn(message: string, fields: Record<string, unknown>): void;
  logError(message: string, fields: Record<string, unknown>): void;
}

export interface SettingsCore {
  readonly status: Source<SettingsStatus>;
  /** The raw text of the error the latest read failed with; `null` otherwise. Only the settings view reads it. */
  readonly loadError: Source<string | null>;
  /** Declares a `view.` key for `plugin` and returns the undo. Throws when the declaration is a programming error. */
  define(plugin: string, key: string, definition: StoredDefinition): () => void;
  get(key: string): unknown;
  /** Throws synchronously for an undeclared `view.` key; rejects with the request's error. */
  set(key: string, value: JsonValue): Promise<void>;
  /** The same object for the same key. */
  source(key: string): Source<unknown>;
  /** A `settings/changed` notification. */
  applyChanges(values: Record<string, JsonValue>): void;
  /** Reads everything again. Never rejects. */
  load(): Promise<void>;
}

const VIEW_KEY = /^view\.((?:ext\.)?[a-z][a-z0-9-]*)\.[a-z][a-zA-Z0-9]*$/;
const MAX_KEY_LENGTH = 128;

function isViewKey(key: string): boolean {
  return key.startsWith("view.");
}

/** Creates an empty mirror in the `loading` state. */
export function createSettingsModel(options: ModelOptions): SettingsCore {
  const status = createStore<SettingsStatus>("loading");
  const loadError = createStore<string | null>(null);
  /** The values as the Host gave them, with their JSON text for comparison. */
  const raw = new Map<string, { value: JsonValue; text: string }>();
  let loaded = false;
  /** Counts reads: only the result of the latest one is used. */
  let reads = 0;
  const definitions = new Map<string, StoredDefinition>();
  /** The result of validating a `view.` key's raw value, kept until the raw text changes. */
  const parsed = new Map<string, { text: string; value: unknown }>();
  const sources = new Map<string, Store<unknown>>();

  const viewValue = (key: string, definition: StoredDefinition): unknown => {
    const stored = raw.get(key);
    if (stored === undefined) return definition.default;
    const cached = parsed.get(key);
    if (cached?.text === stored.text) return cached.value;
    const result = definition.schema.safeParse(stored.value);
    if (!result.success) {
      // The row in the Host stays as it is; the owner's next write replaces it.
      options.logWarn("stored view setting is invalid", {
        key,
        reason: result.error.issues.map((issue) => issue.message).join("; "),
      });
    }
    const value = result.success ? result.data : definition.default;
    parsed.set(key, { text: stored.text, value });
    return value;
  };

  const current = (key: string): unknown => {
    if (!loaded) return undefined;
    if (!isViewKey(key)) return raw.get(key)?.value;
    const definition = definitions.get(key);
    // A source handed out before its key was undone reads `undefined`.
    return definition === undefined ? undefined : viewValue(key, definition);
  };

  const refresh = (key: string): void => {
    sources.get(key)?.set(current(key));
  };

  const requireDefined = (key: string): void => {
    if (isViewKey(key) && !definitions.has(key)) throw new Error(`setting "${key}" is not defined`);
  };

  /** Stores one raw value; returns whether it differs from what was there. */
  const store = (key: string, value: JsonValue): boolean => {
    const text = JSON.stringify(value);
    if (raw.get(key)?.text === text) return false;
    raw.set(key, { value, text });
    return true;
  };

  return {
    status,
    loadError,

    define(plugin, key, definition) {
      const owner = VIEW_KEY.exec(key)?.[1];
      if (owner === undefined || key.length > MAX_KEY_LENGTH || owner !== plugin) {
        throw new Error(`setting "${key}" must be defined by plugin "${owner ?? key.split(".")[1] ?? ""}"`);
      }
      if (definitions.has(key)) throw new Error(`setting "${key}" is already defined`);
      if (!definition.schema.safeParse(definition.default).success) {
        throw new Error(`default of setting "${key}" does not match its schema`);
      }
      definitions.set(key, definition);
      refresh(key);
      return () => {
        if (definitions.get(key) !== definition) return;
        definitions.delete(key);
        parsed.delete(key);
        refresh(key);
      };
    },

    get(key) {
      requireDefined(key);
      return current(key);
    },

    set(key, value) {
      requireDefined(key);
      // The mirror is not touched here: it changes when `settings/changed` arrives, before the response.
      return options.write(key, value);
    },

    source(key) {
      requireDefined(key);
      let source = sources.get(key);
      if (source === undefined) {
        source = createStore(current(key), { notify: "microtask" });
        sources.set(key, source);
      }
      return source;
    },

    applyChanges(values) {
      const changed = [];
      for (const [key, value] of Object.entries(values)) {
        if (store(key, value)) changed.push(key);
      }
      for (const key of changed) refresh(key);
    },

    async load() {
      reads += 1;
      const read = reads;
      if (!loaded) status.set("loading");
      loadError.set(null);
      let values: Record<string, JsonValue>;
      try {
        values = await options.read();
      } catch (error) {
        if (read !== reads) return;
        // The connection ended: the next handshake reads again.
        if (businessCode(error) === CONNECTION_CLOSED) return;
        options.logError("settings load failed", { error });
        if (!loaded) {
          loadError.set(error instanceof Error ? error.message : String(error));
          status.set("failed");
        }
        return;
      }
      // An earlier read that arrives late is dropped.
      if (read !== reads) return;
      const changed = new Set<string>();
      for (const key of raw.keys()) {
        if (!Object.hasOwn(values, key)) {
          raw.delete(key);
          changed.add(key);
        }
      }
      for (const [key, value] of Object.entries(values)) {
        if (store(key, value)) changed.add(key);
      }
      if (loaded) {
        for (const key of changed) refresh(key);
        return;
      }
      loaded = true;
      // Every key goes from "not known yet" to its value.
      for (const key of sources.keys()) refresh(key);
      status.set("ready");
    },
  };
}
