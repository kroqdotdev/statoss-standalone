/**
 * The size of the docs sidebar on a desktop with a mouse, so the sidebar can
 * be sticky exactly while it fits the window. Every row, a group's title
 * included, is one row high and groups are one gap apart, so the height is
 * a sum (DocsNav.tsx sets both measures from here).
 */

/** One row of the list: a group's title or a page. */
export const NAV_ROW_REM = 1.5;
/** The space between one group and the next. */
export const NAV_GAP_REM = 0.75;
/** How far from the top of the window the sidebar sticks (lg:top-8). */
const STICK_TOP_REM = 2;
/** Space kept under the sidebar when it sticks. */
const AIR_REM = 1;
/** The widths from which the page has the sidebar beside the article (lg). */
const BESIDE = "(min-width: 64rem) and (pointer: fine)";

/** The height of the list, in rem. */
export function navHeightRem(
  groups: readonly { sections: readonly unknown[] }[],
): number {
  const rows = groups.reduce((n, g) => n + 1 + g.sections.length, 0);
  return rows * NAV_ROW_REM + Math.max(0, groups.length - 1) * NAV_GAP_REM;
}

/**
 * The rule that makes the sidebar (the element marked data-docs-aside)
 * stick: only in a window tall enough to show all of it, so it never needs a
 * scroll of its own. In a shorter window, and on a touch screen where the
 * rows are taller, it stays in the page and scrolls away with it. Plain
 * CSS, with the height worked out here because a media query cannot read
 * the element.
 */
export function stickyAsideCss(
  groups: readonly { sections: readonly unknown[] }[],
): string {
  const tall = navHeightRem(groups) + STICK_TOP_REM + AIR_REM;
  return `@media ${BESIDE} and (min-height: ${tall}rem) { [data-docs-aside] { position: sticky; top: ${STICK_TOP_REM}rem; } }`;
}
