import { useEffect, useState } from "react";

import { getKey, watchKeys } from "./daemon/storage";
import { type Theme, currentTheme, watchTheme } from "./theme";

/** The theme to use, kept up to date with the page and the settings. */
export function useTheme(): Theme {
  const [theme, setTheme] = useState(() => currentTheme(undefined));
  useEffect(() => {
    let stopped = false;
    const update = () =>
      void getKey("ui.theme_override").then((override) => {
        if (!stopped) setTheme(currentTheme(override));
      });
    update();
    const stops = [watchTheme(update), watchKeys(["ui.theme_override"], update)];
    return () => {
      stopped = true;
      for (const stop of stops) stop();
    };
  }, []);
  return theme;
}
