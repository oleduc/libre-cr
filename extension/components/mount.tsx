// Puts the panel on a GitHub page.

import { createRoot } from "react-dom/client";

import { addPageStyles } from "../utils/page-styles";
import { installEffectStyles } from "../utils/presentation/page-styles";
import { ContentApp, type ContentAppProps } from "./ContentApp";
import styles from "./panel.css?inline";

/** Mount the panel. Returns how to remove it. */
export function mountPanel(props: ContentAppProps): () => void {
  // Highlights/annotations land on GitHub's rows, outside the shadow root.
  installEffectStyles(document);
  // `@property` only counts in the document's own stylesheets, and Tailwind
  // relies on it for the default of each of its variables.
  addPageStyles("panel-properties", (styles.match(/@property[^{]+\{[^}]*\}/g) ?? []).join("\n"));

  const host = document.createElement("div");
  host.id = "libre-cr-root";
  // Avoid being affected by GitHub's CSS. Its own layer above the page: what is
  // inside only has to be ordered among itself.
  host.style.cssText = "all: initial; position: fixed; top: 0; left: 0; z-index: 2147483646;";
  // Keystrokes inside the panel bubble to `document` retargeted to this
  // host <div>, so GitHub's hotkey handler sees a non-editable target and
  // fires shortcuts ("t" → search, "s", "/", …). Stop them at the boundary;
  // React's own listeners live inside the shadow and still fire.
  for (const type of ["keydown", "keypress", "keyup"]) {
    host.addEventListener(type, (e) => e.stopPropagation());
  }
  const shadow = host.attachShadow({ mode: "open" });
  const styleEl = document.createElement("style");
  styleEl.textContent = styles;
  const mount = document.createElement("div");
  shadow.append(styleEl, mount);
  document.documentElement.appendChild(host);

  const root = createRoot(mount);
  root.render(<ContentApp {...props} />);
  return () => {
    try {
      root.unmount();
    } catch {
      // ignore
    }
    host.remove();
  };
}
