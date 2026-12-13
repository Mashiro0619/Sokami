import type { ReplyObservation } from "@sokami/desktop-sessions";

/** Streamdown may commit its text later than the assistant item. Ignore the trace, caret and code controls. */
function firstTextElement(root: HTMLElement) {
  for (const body of root.querySelectorAll(".sokami-reply-text")) {
    const walker = document.createTreeWalker(body, NodeFilter.SHOW_TEXT);
    for (let node = walker.nextNode(); node; node = walker.nextNode()) {
      const element = node.parentElement;
      if (!element || !node.nodeValue?.trim()) continue;
      if (element.closest('button, [hidden], [aria-hidden="true"], .sr-only, [data-slot="code-block-header"]'))
        continue;
      return element;
    }
  }
  return null;
}

/** Only armed for a local submission. Intersection also accounts for the scroll viewport and virtualized rows. */
export function watchVisibleReply(root: HTMLElement, observation: ReplyObservation) {
  let element: HTMLElement | null = null;
  let frame = 0;
  const intersection = new IntersectionObserver((entries) => {
    const entry = entries.at(-1);
    if (!entry || entry.target !== element) return;
    cancelAnimationFrame(frame);
    if (!entry.isIntersecting) return;
    if (!entry.intersectionRect.width || !entry.intersectionRect.height) return;
    const deadline = performance.now() + 500;
    const check = () => {
      if (document.hidden || !element?.isConnected || element !== entry.target) return;
      if (!element.checkVisibility({ opacityProperty: true, visibilityProperty: true })) {
        // The enter animation starts transparent. Opacity changes alone do not trigger another intersection.
        if (performance.now() < deadline && element.closest("[data-message-enter]"))
          frame = requestAnimationFrame(check);
        return;
      }
      cleanup();
      observation.visible();
    };
    frame = requestAnimationFrame(check);
  });
  const refresh = () => {
    const next = firstTextElement(root);
    if (next === element) return;
    intersection.disconnect();
    element = next;
    if (element) intersection.observe(element);
  };
  const mutations = new MutationObserver(refresh);
  function cleanup() {
    cancelAnimationFrame(frame);
    mutations.disconnect();
    intersection.disconnect();
    observation.signal.removeEventListener("abort", cleanup);
  }
  observation.signal.addEventListener("abort", cleanup, { once: true });
  mutations.observe(root, { subtree: true, characterData: true, childList: true });
  refresh();
  return cleanup;
}
