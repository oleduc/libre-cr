// Minimal vitest setup: the in-memory storage backend, and no animations.

import { __resetMemoryStore } from "../utils/daemon/storage";
import { beforeEach } from "vitest";

beforeEach(() => {
  __resetMemoryStore();
});

// jsdom has no `matchMedia`. Text shows as it arrives instead of being revealed
// over several frames, so that no test waits on a timer.
window.matchMedia = (query) =>
  Object.assign(new EventTarget(), {
    matches: query.includes("prefers-reduced-motion"),
    media: query,
  }) as MediaQueryList;
