// The settings state: saved rows mirrored in memory, declared keys, listeners, and the two ways a value is written.

import { type JsonObject, type JsonValue, SokamiError } from "@sokami/contracts";
import type { StorageService } from "@sokami/host-storage";
import type { z } from "zod";
import { SettingsErrorCode } from "./protocol.ts";

/** The longest setting key. */
export const MAX_KEY_LENGTH = 128;

/** The longest serialized value. */
export const MAX_VALUE_LENGTH = 65536;

const HOST_KEY = /^(?:ext\.[a-z][a-z0-9-]{2,31}|[a-z][a-z0-9-]*)\.[a-z][a-zA-Z0-9]*$/;
const EXT_SETTING_PREFIX = /^(?:view\.)?ext\.[a-z][a-z0-9-]{2,31}\.$/;
const VIEW_PREFIX = "view.";

/** A declaration with the value types erased; the typed surface is `SettingsService`. */
export interface Definition {
  serviceOnly?: boolean;
  schema: z.ZodType<unknown>;
  default: unknown;
}

type Listener = (value: unknown) => void;

interface Declared {
  serviceOnly: boolean;
  schema: z.ZodType<unknown>;
  /** The current value: the saved one when it passed the schema, the default otherwise. */
  value: unknown;
  listeners: Set<Listener>;
}

export interface StoreOptions {
  storage: StorageService;
  /** Sends `settings/changed` to every connection. */
  notify(values: Record<string, JsonValue>): void;
  warn(message: string, fields: JsonObject): void;
  error(message: string, fields: { [key: string]: unknown }): void;
  now(): number;
}

/** The state behind `ctx.settings` and the two RPC methods. */
export interface SettingsStore {
  /** Declares a Host key for the plugin named `owner`. Returns the function that withdraws it. */
  declare(owner: string, key: string, definition: Definition): () => void;
  get(key: string): unknown;
  set(key: string, value: unknown): void;
  setMany(values: Readonly<Record<string, unknown>>): void;
  /** Returns the function that removes the listener. */
  watch(key: string, listener: Listener): () => void;
  /** What `settings/get` returns: declared Host keys with their current values, and saved `view.` keys. */
  values(): { [key: string]: JsonValue };
  /** What `settings/set` does: `view.` keys are saved as they are, Host keys are checked against their schema. */
  setFromConnection(key: string, value: JsonValue): void;
  /** Internal cleanup for uninstalled external plugins: deletes persisted rows matching `ext.<id>.` or `view.ext.<id>.`. */
  deleteByPrefix(prefix: string): number;
}

/** Runs the migration, reads the whole table into memory and returns the store. */
export function createStore(options: StoreOptions): SettingsStore {
  const { storage, notify, warn, error, now } = options;
  const upsert = storage.prepare(
    "INSERT INTO settings_entry (key, value_json, updated_at) VALUES (?, ?, ?) " +
      "ON CONFLICT (key) DO UPDATE SET value_json = excluded.value_json, updated_at = excluded.updated_at",
  );
  /** Every row whose text is JSON, by key: the text as saved and what it parses to. */
  const saved = new Map<string, { text: string; value: JsonValue }>();
  for (const row of storage.prepare("SELECT key, value_json FROM settings_entry").all()) {
    const key = String(row.key);
    const text = String(row.value_json);
    try {
      saved.set(key, { text, value: JSON.parse(text) });
    } catch {
      // The row stays; the next write of the key replaces it.
      warn("saved setting is not JSON, ignored", { key });
    }
  }
  const declared = new Map<string, Declared>();
  /** FIFO queue ensuring reentrant `set()` calls inside watch listeners still emit `settings/changed` in DB write order. */
  const notifyQueue: Record<string, JsonValue>[] = [];
  let notifyDepth = 0;

  function flushNotifications(): void {
    if (notifyDepth > 0) return;
    while (notifyQueue.length > 0) {
      const next = notifyQueue.shift();
      if (next !== undefined) notify(next);
    }
  }

  function entryOf(key: string): Declared {
    const entry = declared.get(key);
    if (entry === undefined) throw new Error(`setting "${key}" is not declared`);
    return entry;
  }

  function write(key: string, text: string): JsonValue {
    upsert.run(key, text, now());
    // What the other side of the connection will see is what the text says, so that is what is kept.
    const value: JsonValue = JSON.parse(text);
    saved.set(key, { text, value });
    return value;
  }

  return {
    declare(owner, key, definition) {
      // `view.` belongs to the desktop plugins: a Host key there would be saved without its schema.
      const lastDot = key.lastIndexOf(".");
      const keyOwner = lastDot > 0 ? key.slice(0, lastDot) : "";
      const own = HOST_KEY.test(key) && !key.startsWith(VIEW_PREFIX) && keyOwner === owner;
      if (key.length > MAX_KEY_LENGTH || !own) {
        const expected = keyOwner !== "" ? keyOwner : key;
        throw new Error(`setting "${key}" must be declared by plugin "${expected}"`);
      }
      if (declared.has(key)) throw new Error(`setting "${key}" is already declared`);
      if (!definition.schema.safeParse(definition.default).success) {
        throw new Error(`default of setting "${key}" does not match its schema`);
      }
      let value = definition.default;
      const row = saved.get(key);
      if (row !== undefined) {
        const parsed = definition.schema.safeParse(row.value);
        if (parsed.success) value = parsed.data;
        else {
          warn("saved setting does not match its schema, using the default", {
            key,
            issues: parsed.error.issues.map((issue) => issue.message),
          });
        }
      }
      const entry: Declared = {
        serviceOnly: definition.serviceOnly === true,
        schema: definition.schema,
        value,
        listeners: new Set(),
      };
      declared.set(key, entry);
      return () => {
        if (declared.get(key) === entry) declared.delete(key);
      };
    },

    get(key) {
      return entryOf(key).value;
    },

    set(key, value) {
      this.setMany({ [key]: value });
    },

    setMany(values) {
      const updates: Array<{ key: string; entry: Declared; value: unknown; text: string; stored: JsonValue }> = [];
      for (const [key, value] of Object.entries(values)) {
        const entry = entryOf(key);
        const text = JSON.stringify(value);
        if (text === JSON.stringify(entry.value)) continue;
        const stored: JsonValue = JSON.parse(text);
        updates.push({ entry, key, value, text, stored });
      }
      if (!updates.length) return;
      const timestamp = now();
      storage.transaction(() => {
        for (const { key, text } of updates) upsert.run(key, text, timestamp);
      });
      const changes: Record<string, JsonValue> = {};
      for (const { key, entry, value, text, stored } of updates) {
        saved.set(key, { text, value: stored });
        entry.value = value;
        changes[key] = stored;
      }
      notifyQueue.push(changes);
      notifyDepth++;
      try {
        for (const { key, entry, value } of updates) {
          if (entry.value !== value) continue;
          for (const listener of [...entry.listeners]) {
            try {
              listener(value);
            } catch (thrown) {
              error("setting listener failed", { key, error: thrown });
            }
          }
        }
      } finally {
        notifyDepth--;
        flushNotifications();
      }
    },

    watch(key, listener) {
      const entry = entryOf(key);
      // A wrapper, so that registering the same function twice gives two registrations.
      const own: Listener = (value) => listener(value);
      entry.listeners.add(own);
      return () => void entry.listeners.delete(own);
    },

    values() {
      const values: { [key: string]: JsonValue } = {};
      for (const [key, entry] of declared) values[key] = JSON.parse(JSON.stringify(entry.value));
      for (const [key, row] of saved) if (key.startsWith(VIEW_PREFIX)) values[key] = row.value;
      return values;
    },

    setFromConnection(key, value) {
      if (key.startsWith(VIEW_PREFIX)) {
        const text = JSON.stringify(value);
        if (saved.get(key)?.text === text) return;
        notify({ [key]: write(key, text) });
        return;
      }
      const entry = declared.get(key);
      if (entry === undefined) {
        throw new SokamiError(SettingsErrorCode.unknownKey, `setting "${key}" is not declared`, { details: { key } });
      }
      if (entry.serviceOnly)
        throw new SokamiError(SettingsErrorCode.invalidValue, `setting "${key}" requires an update through its owner`, {
          details: { key },
        });
      const parsed = entry.schema.safeParse(value);
      if (!parsed.success) {
        const issues = parsed.error.issues.map((issue) => ({
          path: issue.path.map((part) => (typeof part === "number" ? part : String(part))),
          message: issue.message,
        }));
        throw new SokamiError(SettingsErrorCode.invalidValue, `value of setting "${key}" is not valid`, {
          details: { key, issues },
        });
      }
      this.set(key, parsed.data);
    },

    deleteByPrefix(prefix) {
      if (!EXT_SETTING_PREFIX.test(prefix)) {
        throw new Error(`settings: deleteByPrefix only permits "ext.<id>." or "view.ext.<id>.", got "${prefix}"`);
      }
      const keysToDelete: string[] = [];
      for (const key of saved.keys()) {
        if (key.startsWith(prefix)) keysToDelete.push(key);
      }
      // Escape SQL LIKE wildcards so prefix matching also deletes any rows whose JSON failed to parse on boot.
      const escapedPrefix = prefix.replaceAll("\\", "\\\\").replaceAll("%", "\\%").replaceAll("_", "\\_");
      const removeStmt = storage.prepare("DELETE FROM settings_entry WHERE key LIKE ? ESCAPE '\\'");
      let deletedChanges = 0;
      storage.transaction(() => {
        const res = removeStmt.run(`${escapedPrefix}%`);
        deletedChanges = Number(res.changes);
      });
      // Mutate in-memory maps only after SQLite commits successfully.
      const removed: Record<string, JsonValue> = {};
      for (const key of keysToDelete) {
        saved.delete(key);
        removed[key] = null;
      }
      for (const key of [...declared.keys()]) {
        if (key.startsWith(prefix)) {
          declared.delete(key);
          removed[key] = null;
        }
      }
      if (Object.keys(removed).length > 0) {
        notifyQueue.push(removed);
        flushNotifications();
      }
      return Math.max(keysToDelete.length, deletedChanges);
    },
  };
}
