// Key bindings: the canonical form, the reserved ones, and how a keydown event becomes one.

import { macKeyboard, primaryModifier } from "@sokami/ui-desktop/lib/keyboard";

const NAMED_KEYS = [
  "Esc",
  "Enter",
  "Tab",
  "Space",
  "Backspace",
  "Delete",
  "Insert",
  "Home",
  "End",
  "PageUp",
  "PageDown",
  "Up",
  "Down",
  "Left",
  "Right",
];
const SYMBOL_KEYS = [",", ".", "/", ";", "'", "[", "]", "\\", "-", "=", "`"];

function range(from: string, count: number): string[] {
  return Array.from({ length: count }, (_, index) => String.fromCharCode(from.charCodeAt(0) + index));
}

const FUNCTION_KEYS = Array.from({ length: 12 }, (_, index) => `F${index + 1}`);
const NUMPAD_KEYS = [
  ...range("0", 10).map((digit) => `Numpad${digit}`),
  "NumpadAdd",
  "NumpadSubtract",
  "NumpadMultiply",
  "NumpadDivide",
  "NumpadDecimal",
];
const KEY_NAMES: ReadonlySet<string> = new Set([
  ...range("A", 26),
  ...range("0", 10),
  ...FUNCTION_KEYS,
  ...NAMED_KEYS,
  ...SYMBOL_KEYS,
  ...NUMPAD_KEYS,
]);

/** A key binding taken apart. */
export interface ParsedKey {
  ctrl: boolean;
  alt: boolean;
  shift: boolean;
  name: string;
}

/** Parses a binding in canonical form: `Ctrl+`, `Alt+`, `Shift+` in this order, then a key name. Anything else is `null`. */
export function parseKey(key: string): ParsedKey | null {
  let rest = key;
  const take = (prefix: string): boolean => {
    if (!rest.startsWith(prefix)) return false;
    rest = rest.slice(prefix.length);
    return true;
  };
  const ctrl = take("Ctrl+");
  const alt = take("Alt+");
  const shift = take("Shift+");
  return KEY_NAMES.has(rest) ? { ctrl, alt, shift, name: rest } : null;
}

const CONTROL_KEYS: ReadonlySet<string> = new Set(["Tab", "Enter", "Space", "Up", "Down", "Left", "Right"]);
const RESERVED: ReadonlySet<string> = new Set([
  "Ctrl+Z",
  "Ctrl+Y",
  "Ctrl+Shift+Z",
  "Ctrl+X",
  "Ctrl+C",
  "Ctrl+V",
  "Ctrl+A",
  "Alt+F4",
  "Ctrl+R",
  "Ctrl+Shift+R",
  "Ctrl+Shift+I",
  "F12",
]);

/** Whether a canonical binding belongs to the browser, the controls, the system or the application menu. */
export function isReservedKey(key: string): boolean {
  if (RESERVED.has(key)) return true;
  const parsed = parseKey(key);
  return parsed !== null && !parsed.ctrl && !parsed.alt && CONTROL_KEYS.has(parsed.name);
}

/** Whether a canonical binding is left to an editable control: no `Ctrl`, no `Alt`, and neither `Esc` nor a function key. */
export function isPlainKey(key: string): boolean {
  const parsed = parseKey(key);
  if (parsed === null || parsed.ctrl || parsed.alt) return false;
  return parsed.name !== "Esc" && !FUNCTION_KEYS.includes(parsed.name);
}

/** The part of a `KeyboardEvent` that `keyFromEvent` reads. */
export interface KeyEventLike {
  readonly key: string;
  readonly code: string;
  readonly ctrlKey: boolean;
  readonly altKey: boolean;
  readonly shiftKey: boolean;
  readonly metaKey: boolean;
  getModifierState(name: string): boolean;
}

/** Named keys by `event.key`: independent of the layout, and right for the numeric keypad. */
const BY_KEY: ReadonlyMap<string, string> = new Map([
  ["Escape", "Esc"],
  ["ArrowUp", "Up"],
  ["ArrowDown", "Down"],
  ["ArrowLeft", "Left"],
  ["ArrowRight", "Right"],
  ...["Enter", "Tab", "Backspace", "Delete", "Insert", "Home", "End", "PageUp", "PageDown", ...FUNCTION_KEYS].map(
    (name): [string, string] => [name, name],
  ),
]);

/** Character keys by `event.code`: the physical key, whatever Shift and the layout make of it. */
const BY_CODE: ReadonlyMap<string, string> = new Map([
  ...range("A", 26).map((letter): [string, string] => [`Key${letter}`, letter]),
  ...range("0", 10).map((digit): [string, string] => [`Digit${digit}`, digit]),
  ["Space", "Space"],
  ["Comma", ","],
  ["Period", "."],
  ["Slash", "/"],
  ["Semicolon", ";"],
  ["Quote", "'"],
  ["BracketLeft", "["],
  ["BracketRight", "]"],
  ["Backslash", "\\"],
  ["Minus", "-"],
  ["Equal", "="],
  ["Backquote", "`"],
  ...NUMPAD_KEYS.map((name): [string, string] => [name, name]),
]);

/** The canonical binding of a keydown event, or `null` when it has none. */
export function keyFromEvent(event: KeyEventLike, mac = macKeyboard): string | null {
  // AltGr shows up as Ctrl plus Alt on Windows; it types characters.
  if ((mac ? event.ctrlKey : event.metaKey) || event.getModifierState("AltGraph")) return null;
  const name = BY_KEY.get(event.key) ?? BY_CODE.get(event.code);
  if (name === undefined) return null;
  return `${primaryModifier(event, mac) ? "Ctrl+" : ""}${event.altKey ? "Alt+" : ""}${event.shiftKey ? "Shift+" : ""}${name}`;
}
