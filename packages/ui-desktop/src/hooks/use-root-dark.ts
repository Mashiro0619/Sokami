// Tracks whether the root element carries the `.dark` class, the single source of the light/dark choice.

import { useSyncExternalStore } from "react";

/** Returns true while `<html>` has the `dark` class; re-renders when the class changes. */
export function useRootDark(): boolean {
  return useSyncExternalStore(subscribe, getSnapshot, getServerSnapshot);
}

function getServerSnapshot(): boolean {
  return false;
}

function subscribe(onChange: () => void): () => void {
  const observer = new MutationObserver(onChange);
  observer.observe(document.documentElement, { attributes: true, attributeFilter: ["class"] });
  return () => observer.disconnect();
}

function getSnapshot(): boolean {
  return document.documentElement.classList.contains("dark");
}
