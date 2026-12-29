import { createContext, useContext } from "react";

/** Where pop-ups render. The default, `document.body`, is GitHub's page: no
 *  styles of ours there, and GitHub's own apply. */
export const PortalContainer = createContext<HTMLElement | null>(null);

export const usePortalContainer = () => useContext(PortalContainer) ?? undefined;
