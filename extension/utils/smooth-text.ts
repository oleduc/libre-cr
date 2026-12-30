import { useEffect, useRef, useState } from "react";

/** Text arrives in bursts. This reveals it at an even pace instead: each frame
 *  shows a part of what is left, so it never falls far behind. `live` is
 *  whether the text is being written; one that was there already is not
 *  replayed. */
export function useSmoothText(text: string, live: boolean): string {
  const [shown, setShown] = useState(live ? 0 : text.length);
  const smooth = useRef(live && !window.matchMedia?.("(prefers-reduced-motion: reduce)").matches);
  const behind = smooth.current && shown < text.length;
  useEffect(() => {
    if (!behind) return;
    const frame = requestAnimationFrame(() =>
      setShown((n) => n + Math.ceil((text.length - n) / 8)),
    );
    return () => cancelAnimationFrame(frame);
  }, [behind, shown, text]);
  return behind ? text.slice(0, shown) : text;
}
