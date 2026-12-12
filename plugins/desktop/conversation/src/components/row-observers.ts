// One observer of each kind per transcript viewport. Observers are lazy and
// release their last target when the corresponding virtual row unmounts.
interface Pool<T> {
  callbacks: Map<Element, () => void>;
  observer: T;
}
const sizes = new WeakMap<Element, Pool<ResizeObserver>>();
const previews = new WeakMap<Element, Pool<IntersectionObserver>>();
const viewportOf = (target: Element) =>
  target.closest('[data-slot="message-scroller-viewport"]') ?? target.ownerDocument.documentElement;

export function observeTextSize(target: Element, callback: () => void) {
  const viewport = viewportOf(target);
  let pool = sizes.get(viewport);
  if (!pool) {
    const callbacks = new Map<Element, () => void>();
    const observer = new ResizeObserver((entries) => {
      for (const entry of entries) callbacks.get(entry.target)?.();
    });
    pool = { callbacks, observer };
    sizes.set(viewport, pool);
  }
  const { observer, callbacks } = pool;
  callbacks.set(target, callback);
  observer.observe(target);
  return () => {
    observer.unobserve(target);
    callbacks.delete(target);
    if (callbacks.size === 0) sizes.delete(viewport);
  };
}

export function whenNearViewport(target: Element, callback: () => void) {
  const viewport = viewportOf(target);
  let pool = previews.get(viewport);
  if (!pool) {
    const callbacks = new Map<Element, () => void>();
    const observer = new IntersectionObserver(
      (entries) => {
        for (const entry of entries) if (entry.isIntersecting) callbacks.get(entry.target)?.();
      },
      { root: viewport, rootMargin: "128px 0px" },
    );
    pool = { callbacks, observer };
    previews.set(viewport, pool);
  }
  const { observer, callbacks } = pool;
  const release = () => {
    observer.unobserve(target);
    callbacks.delete(target);
    if (callbacks.size === 0 && previews.get(viewport) === pool) previews.delete(viewport);
  };
  callbacks.set(target, () => {
    release();
    callback();
  });
  observer.observe(target);
  return release;
}
