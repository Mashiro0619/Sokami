// The decision of what one keydown event does: nothing, only prevent the default, or run a command.

import { isPlainKey } from "./keys.ts";

/** What is known about one keydown event. */
export interface DispatchInput {
  defaultPrevented: boolean;
  /** An input method is composing. */
  composing: boolean;
  /** A modal dialog is open. */
  modalOpen: boolean;
  /** A blocking confirmation dialog (`AlertDialog`) is open — suppresses even `allowInModal` shortcuts. */
  blockingModalOpen?: boolean;
  /** The canonical binding of the event, or `null`. */
  key: string | null;
  /** The event's target is an editable control. */
  editable: boolean;
  repeat: boolean;
  /** The commands bound to the key, in the order they were registered. Only called once the earlier steps passed. */
  candidates(key: string): readonly { id: string; enabled: boolean; allowInModal?: boolean }[];
}

/** `pass`: the event is left alone. `prevent`: its default is prevented. `run`: prevented, and `command` runs. */
export type DispatchDecision =
  | { action: "pass" }
  | { action: "prevent" }
  | { action: "run"; key: string; command: string; enabled: readonly string[] };

const PASS: DispatchDecision = { action: "pass" };

/** Controls first, commands second. `enabled` has more than one id when the commands' conditions overlap. */
export function decideDispatch(input: DispatchInput): DispatchDecision {
  if (input.defaultPrevented || input.composing) return PASS;
  const { key } = input;
  if (key === null) return PASS;
  if (input.editable && isPlainKey(key)) return PASS;
  if (input.blockingModalOpen === true) return PASS;
  const enabled = input
    .candidates(key)
    .filter((candidate) => candidate.enabled && (!input.modalOpen || candidate.allowInModal === true))
    .map((candidate) => candidate.id);
  const [first] = enabled;
  if (first === undefined) return PASS;
  // Holding a key down runs its command once.
  if (input.repeat) return { action: "prevent" };
  return { action: "run", key, command: first, enabled };
}
