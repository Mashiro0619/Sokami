/** Keep the persisted Ctrl+ form stable when one profile is opened on a different desktop. */
export const macKeyboard = typeof window !== "undefined" && /^mac/i.test(navigator.platform);

type Modifiers = { ctrlKey: boolean; metaKey: boolean };

export function primaryModifier(event: Modifiers, mac = macKeyboard): boolean {
  return mac ? event.metaKey && !event.ctrlKey : event.ctrlKey && !event.metaKey;
}

/** For shortcut labels and translated shortcut hints only. */
export function shortcutLabel(value: string, mac = macKeyboard): string {
  return mac ? value.replaceAll("Ctrl+", "Cmd+").replaceAll("Alt+", "Option+") : value;
}

export function primaryEnter(
  event: Modifiers & { key: string; altKey: boolean; shiftKey: boolean },
  mac = macKeyboard,
): boolean {
  return event.key === "Enter" && primaryModifier(event, mac) && !event.shiftKey && !event.altKey;
}
