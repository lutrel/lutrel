import { useCallback, useEffect, useRef } from "react";
import { MIN_VISIBLE_MS } from "./protocol";

/** What the click gate reads: a clock, and the browser's word on whether the page is seen. */
export type VisibilityDeps = {
  now(): number;
  /**
   * Calls `onChange` with whether `target` is visible and unobscured on screen, until the returned
   * stop; undefined where the browser can't tell (no IntersectionObserver v2: Firefox).
   */
  observe(target: Element, onChange: (visible: boolean) => void): (() => void) | undefined;
};

/** IntersectionObserver v2's options and entry field, missing from the DOM types. */
type VisibilityInit = IntersectionObserverInit & { trackVisibility: boolean; delay: number };
type VisibilityEntry = IntersectionObserverEntry & { isVisible?: boolean };

function observeVisibility(target: Element, onChange: (visible: boolean) => void) {
  if (typeof IntersectionObserverEntry === "undefined") return undefined;
  if (!("isVisible" in IntersectionObserverEntry.prototype)) return undefined;
  // Chrome checks occlusion, opacity, filters and transforms across the whole page; 100 ms is its least delay.
  const init: VisibilityInit = { trackVisibility: true, delay: 100 };
  const observer = new IntersectionObserver((entries) => {
    const last: VisibilityEntry | undefined = entries.at(-1);
    if (last) onChange(last.isVisible === true);
  }, init);
  observer.observe(target);
  return () => observer.disconnect();
}

export const browserVisibility: VisibilityDeps = {
  now: () => performance.now(),
  observe: observeVisibility,
};

/**
 * Whether a click in this framed page counts: what it acts on (`shownKey`, a new one restarts the
 * wait) was on screen for `MIN_VISIBLE_MS`, and where the browser can tell (IntersectionObserver
 * v2) the page was visible and unobscured all that time. See docs/security/threat-model-inputs.md.
 */
export function useVisibleClick(shownKey: unknown, deps: VisibilityDeps = browserVisibility) {
  const shownAt = useRef(deps.now());
  const visibleSince = useRef<number | undefined>(undefined);
  const tracked = useRef(false);

  useEffect(() => {
    const stop = deps.observe(document.documentElement, (visible) => {
      if (!visible) visibleSince.current = undefined;
      else visibleSince.current ??= deps.now();
    });
    tracked.current = stop !== undefined;
    return () => {
      stop?.();
      tracked.current = false;
      visibleSince.current = undefined;
    };
  }, [deps]);

  useEffect(() => {
    shownAt.current = deps.now();
  }, [shownKey, deps]);

  return useCallback(() => {
    const now = deps.now();
    if (now - shownAt.current < MIN_VISIBLE_MS) return false;
    if (!tracked.current) return true;
    return visibleSince.current !== undefined && now - visibleSince.current >= MIN_VISIBLE_MS;
  }, [deps]);
}
