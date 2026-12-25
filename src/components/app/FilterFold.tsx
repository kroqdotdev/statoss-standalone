import type { ReactNode } from "react";

/**
 * A list's filters on a phone. Under 640px the app picker, the search with
 * its button and one "Filters" control stay on the page; the environment,
 * the range, a sort, a level and Views go behind that control. No script
 * does it: the control is a <details> holding only its summary (FilterBar
 * draws it), and the row around it shows what is folded while that
 * <details> is open. The controls stay where they are in the document, so
 * a form sends a folded field as it sends a shown one. From 640px up none
 * of this does anything.
 */

/** The row the filters are laid out in, which the fold answers to. */
export const FILTER_ROW = "group/filters flex flex-wrap items-center gap-2";

/*
 * The classes are written out whole: Tailwind reads them from this file as
 * text, and would not find one put together from parts.
 */

/** What a phone keeps behind "Filters": shown while the control is open. */
const FOLDED =
  "contents max-sm:hidden max-sm:group-has-[[data-filters-more][open]]/filters:contents";

/**
 * The last of them takes a line of its own, so the search under them
 * starts a line too.
 */
const FOLDED_LAST =
  "contents max-sm:hidden max-sm:group-has-[[data-filters-more][open]]/filters:block max-sm:group-has-[[data-filters-more][open]]/filters:basis-full";

/**
 * Around a filter that goes behind "Filters" on a phone. It has no box of
 * its own: what it holds is laid out by the row, as without it. The last
 * one in a row says so.
 */
export function Folded({
  children,
  last = false,
}: {
  children: ReactNode;
  last?: boolean;
}) {
  return <div className={last ? FOLDED_LAST : FOLDED}>{children}</div>;
}
