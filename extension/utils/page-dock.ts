// Docked mode: GitHub's page gives up a strip on its right for the panel.
// A margin on <html> is enough: GitHub's layouts size themselves on the room
// they get, not on the window, so no page layout needs code of its own.
// The rule using these is in `presentation/page-styles.ts`.

const ATTR = "data-libre-cr-dock";
const WIDTH_VAR = "--libre-cr-dock-width";

/** Reserve `width` pixels on the right of the page; 0 gives them back. */
export function reservePageSpace(width: number): void {
  const html = document.documentElement;
  const before = Number.parseFloat(html.style.getPropertyValue(WIDTH_VAR)) || 0;
  if (before === width) return;
  keepPlace(() => {
    if (width > 0) {
      html.style.setProperty(WIDTH_VAR, `${width}px`);
      html.setAttribute(ATTR, "");
      // A GitHub dialog stops the page scrolling and pads it by "window width
      // minus page width" to make up for the scrollbar, which would count our
      // strip too. `scrollbar-gutter` already keeps the scrollbar's room.
      // Inline, because GitHub's rule is `!important` in a CSS layer, and that
      // beats every stylesheet rule of ours.
      document.body.style.setProperty("padding-right", "0", "important");
    } else {
      html.style.removeProperty(WIDTH_VAR);
      html.removeAttribute(ATTR);
      document.body.style.removeProperty("padding-right");
    }
  });
}

/** Run a change that rewraps the page, and keep what is halfway down the
 *  window where it was. Lines above it wrap differently, so it would move. */
function keepPlace(change: () => void): void {
  const anchor = document
    .elementsFromPoint?.(window.innerWidth / 3, window.innerHeight / 2)
    .find((el) => el.id !== "libre-cr-root");
  const top = anchor?.getBoundingClientRect().top;
  change();
  if (!anchor || top === undefined) return;
  const moved = anchor.getBoundingClientRect().top - top;
  if (moved) window.scrollBy({ top: moved, behavior: "instant" });
}
