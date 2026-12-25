"use client";

import { useEffect, useSyncExternalStore, type RefObject } from "react";

/**
 * The Logs area's layers over the page (an open line, the facets on a
 * phone): below Tailwind's lg they cover the page and are modal, so the
 * page behind is made inert while they are open.
 */

const NARROW = "(max-width: 1023.98px)";

function subscribe(changed: () => void): () => void {
  const m = window.matchMedia(NARROW);
  m.addEventListener("change", changed);
  return () => m.removeEventListener("change", changed);
}

/** Below lg, where a layer covers the whole page. False on the server. */
export function useNarrow(): boolean {
  return useSyncExternalStore(
    subscribe,
    () => window.matchMedia(NARROW).matches,
    () => false,
  );
}

const KEEP = new Set(["SCRIPT", "STYLE", "LINK", "TEMPLATE", "NOSCRIPT"]);

/** What inertBehind reads of an element; a DOM element is one. */
export interface LayerNode {
  parentElement: LayerNode | null;
  children: ArrayLike<LayerNode>;
  tagName: string;
  inert?: boolean;
}

/**
 * Everything but `layer` and the elements holding it made inert, from the
 * layer up to `root` (the body); what was inert already is left as it
 * was, and the rest is let go again on return.
 */
export function inertBehind(layer: LayerNode, root: LayerNode): () => void {
  const changed: LayerNode[] = [];
  let node = layer;
  while (node !== root && node.parentElement) {
    const parent: LayerNode = node.parentElement;
    for (const sibling of Array.from(parent.children)) {
      if (sibling === node || sibling.inert || KEEP.has(sibling.tagName))
        continue;
      sibling.inert = true;
      changed.push(sibling);
    }
    node = parent;
  }
  return () => {
    for (const el of changed) el.inert = false;
  };
}

/** While `modal`, the page behind `layer` is inert. */
export function useInertBehind(
  layer: RefObject<HTMLElement | null>,
  modal: boolean,
): void {
  useEffect(() => {
    const el = layer.current;
    if (!modal || !el) return;
    return inertBehind(el, document.body);
  }, [layer, modal]);
}
