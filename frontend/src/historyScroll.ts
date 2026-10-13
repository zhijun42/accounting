import { useLayoutEffect, useRef } from "react";
import { useLocation } from "react-router";

type ScrollSnapshot = {
  window: number;
  regions: Record<string, number>;
  selected?: string | null;
};
const storageKey = "accounting.navigation-scroll.v1";
const snapshots = new Map<string, ScrollSnapshot>();

function remembered(key: string): ScrollSnapshot | undefined {
  if (snapshots.has(key)) return snapshots.get(key);
  try {
    const entries = JSON.parse(
      sessionStorage.getItem(storageKey) ?? "{}",
    ) as Record<string, ScrollSnapshot>;
    const value = entries[key];
    if (
      value &&
      Number.isFinite(value.window) &&
      typeof value.regions === "object" &&
      value.regions !== null
    )
      return value;
  } catch {
    /* Scroll restoration must not prevent navigation when storage is unavailable. */
  }
  return undefined;
}
export function saveScroll(key: string, selected?: string | null) {
  const regions: Record<string, number> = {};
  document
    .querySelectorAll<HTMLElement>("[data-scroll-key]")
    .forEach((element) => {
      regions[element.dataset.scrollKey!] = element.scrollTop;
    });
  snapshots.set(key, {
    window: window.scrollY,
    regions,
    selected: selected ?? null,
  });
  while (snapshots.size > 100) snapshots.delete(snapshots.keys().next().value!);
  try {
    sessionStorage.setItem(
      storageKey,
      JSON.stringify(Object.fromEntries(snapshots)),
    );
  } catch {
    /* Memory still supports in-session back/forward. */
  }
}
export function rememberedSelection(key: string) {
  return remembered(key)?.selected ?? null;
}

export function useHistoryScroll(ready: boolean) {
  const location = useLocation();
  const currentKey = useRef(location.key);
  const restoring = useRef(true);
  const target = useRef<ScrollSnapshot | undefined>(undefined);
  useLayoutEffect(() => {
    currentKey.current = location.key;
    restoring.current = true;
    const source = (location.state as { scrollFrom?: string } | null)
      ?.scrollFrom;
    const saved = remembered(location.key);
    target.current = saved ?? (source ? remembered(source) : undefined);
    const resets =
      (location.state as { resetScroll?: string[] } | null)?.resetScroll ?? [];
    if (!saved && target.current && resets.length)
      target.current = {
        ...target.current,
        regions: {
          ...target.current.regions,
          ...Object.fromEntries(resets.map((key) => [key, 0])),
        },
      };
  }, [location.key, location.state]);
  useLayoutEffect(() => {
    if (!ready || !restoring.current) return;
    const snapshot = target.current;
    document
      .querySelectorAll<HTMLElement>("[data-scroll-key]")
      .forEach((element) => {
        const value = snapshot?.regions[element.dataset.scrollKey!];
        element.scrollTop =
          typeof value === "number" && Number.isFinite(value) ? value : 0;
      });
    if (window.scrollY !== (snapshot?.window ?? 0))
      window.scrollTo(0, snapshot?.window ?? 0);
    restoring.current = false;
  });
  useLayoutEffect(() => {
    const previous = window.history.scrollRestoration;
    if ("scrollRestoration" in window.history)
      window.history.scrollRestoration = "manual";
    const capture = () => {
      if (restoring.current && target.current) return;
      saveScroll(currentKey.current, rememberedSelection(currentKey.current));
      // An early scroll must survive the first asynchronous view becoming ready.
      if (restoring.current) target.current = remembered(currentKey.current);
    };
    document.addEventListener("scroll", capture, true);
    window.addEventListener("scroll", capture);
    const unload = () => {
      if (!restoring.current) capture();
    };
    window.addEventListener("pagehide", unload);
    return () => {
      if ("scrollRestoration" in window.history)
        window.history.scrollRestoration = previous;
      document.removeEventListener("scroll", capture, true);
      window.removeEventListener("scroll", capture);
      window.removeEventListener("pagehide", unload);
    };
  }, []);
}
