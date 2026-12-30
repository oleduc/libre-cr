// Stylesheets for GitHub's own page. As constructed sheets where possible:
// CSSOM insertion is not subject to the page's `style-src` CSP, unlike an
// inline <style>.

/** Put `css` on the page once per `name`. */
export function addPageStyles(name: string, css: string, doc: Document = document): void {
  const w = doc.defaultView as (Window & { CSSStyleSheet?: typeof CSSStyleSheet }) | null;
  const marked = doc as Document & { __libreCrStyles?: Set<string> };
  const installed = (marked.__libreCrStyles ??= new Set());
  if (installed.has(name)) return;
  installed.add(name);
  try {
    if (w?.CSSStyleSheet && "adoptedStyleSheets" in doc) {
      const sheet = new w.CSSStyleSheet();
      sheet.replaceSync(css);
      doc.adoptedStyleSheets = [...doc.adoptedStyleSheets, sheet];
      return;
    }
  } catch {
    // fall through to a <style> element (older engines / jsdom)
  }
  const el = doc.createElement("style");
  el.setAttribute("data-libre-cr", name);
  el.textContent = css;
  doc.head.appendChild(el);
}
