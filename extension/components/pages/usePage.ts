import { useLayoutEffect } from "react";

import { useTheme } from "../../utils/use-theme";

/** Put the panel's look on a page of ours. On <html>, so that pop-ups, which
 *  render into <body>, have it too. */
export function usePage(): void {
  const { dark } = useTheme();
  useLayoutEffect(() => {
    const html = document.documentElement;
    html.classList.add("libre-cr");
    html.classList.toggle("dark", dark);
    html.dataset.theme = dark ? "dark" : "light";
  }, [dark]);
}
