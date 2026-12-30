// Typed wrapper around `browser.storage.local` for the four keys defined in
// `05-browser-extension.md` § State In `browser.storage.local`.
//
// Falls back to an in-memory store when no `browser.storage` is available
// (vitest, options-page preview, etc.).

export interface PanelGeometry {
  x: number;
  y: number;
  width: number;
  height: number;
}

/** Docked mode. One setting for every PR, unlike the floating geometry. */
export interface PanelDock {
  docked: boolean;
  width: number;
}

export interface StorageShape {
  "daemon.endpoint"?: string;
  "daemon.token"?: string;
  "daemon.extension_origin"?: string;
  "ui.theme_override"?: "system" | "dark" | "light";
  "ui.panel_position"?: Record<string, PanelGeometry>;
  "ui.panel_dock"?: PanelDock;
  /** Keyed by `session_id`, value = head_sha the banner was dismissed for. */
  "ui.diff_change_dismissed"?: Record<string, string>;
  /** Onboarding flags. */
  "onboarding.first_pair_seen"?: boolean;
  /** Per-session presentation mute, keyed by session_id. */
  "session.presentations_muted"?: Record<string, boolean>;
}

type Key = keyof StorageShape;

interface StorageLocalLike {
  get(keys: string[]): Promise<Record<string, unknown>>;
  set(items: Record<string, unknown>): Promise<void>;
  remove(keys: string[]): Promise<void>;
}

function getBackend(): StorageLocalLike | null {
  const b = (globalThis as unknown as { browser?: { storage?: { local?: StorageLocalLike } } })
    .browser?.storage?.local;
  if (b) return b;
  const c = (globalThis as unknown as { chrome?: { storage?: { local?: StorageLocalLike } } })
    .chrome?.storage?.local;
  if (c) return c;
  return null;
}

const memoryStore: Record<string, unknown> = {};

interface StorageEvent {
  addListener(cb: (changes: Record<string, unknown>) => void): void;
  removeListener(cb: (changes: Record<string, unknown>) => void): void;
}

/** Call `onChange` when one of `keys` changes, in this page or another. */
export function watchKeys(keys: Key[], onChange: () => void): () => void {
  const g = globalThis as unknown as Record<
    "browser" | "chrome",
    { storage?: { onChanged?: StorageEvent } } | undefined
  >;
  const event = (g.browser ?? g.chrome)?.storage?.onChanged;
  const listener = (changes: Record<string, unknown>) => {
    if (keys.some((key) => key in changes)) onChange();
  };
  event?.addListener(listener);
  return () => event?.removeListener(listener);
}

export async function getKey<K extends Key>(key: K): Promise<StorageShape[K] | undefined> {
  const backend = getBackend();
  if (!backend) {
    return memoryStore[key] as StorageShape[K] | undefined;
  }
  try {
    const obj = await backend.get([key]);
    return obj[key] as StorageShape[K] | undefined;
  } catch {
    return undefined;
  }
}

export async function setKey<K extends Key>(key: K, value: StorageShape[K]): Promise<void> {
  await setKeys({ [key]: value });
}

async function setKeys(items: Partial<StorageShape>): Promise<void> {
  const backend = getBackend();
  if (!backend) {
    Object.assign(memoryStore, items);
    return;
  }
  try {
    await backend.set(items);
  } catch {
    // ignore
  }
}

async function removeKeys(keys: Key[]): Promise<void> {
  const backend = getBackend();
  if (!backend) {
    for (const key of keys) delete memoryStore[key];
    return;
  }
  try {
    await backend.remove(keys);
  } catch {
    // ignore
  }
}

export async function getDaemonAuth(): Promise<
  { endpoint: string; token: string; extensionOrigin?: string } | null
> {
  const [endpoint, token, extOrigin] = await Promise.all([
    getKey("daemon.endpoint"),
    getKey("daemon.token"),
    getKey("daemon.extension_origin"),
  ]);
  if (!endpoint || !token) return null;
  return { endpoint, token, extensionOrigin: extOrigin };
}

export async function setDaemonAuth(value: {
  endpoint: string;
  token: string;
  extensionOrigin: string;
}): Promise<void> {
  // In one go, so that whoever watches never sees half of it.
  await setKeys({
    "daemon.endpoint": value.endpoint,
    "daemon.token": value.token,
    "daemon.extension_origin": value.extensionOrigin,
  });
}

export async function clearDaemonAuth(): Promise<void> {
  await removeKeys(["daemon.endpoint", "daemon.token", "daemon.extension_origin"]);
}

export async function getPanelPosition(prUrl: string): Promise<PanelGeometry | undefined> {
  const map = (await getKey("ui.panel_position")) ?? {};
  return map[prUrl];
}

export async function setPanelPosition(prUrl: string, g: PanelGeometry): Promise<void> {
  const map = (await getKey("ui.panel_position")) ?? {};
  map[prUrl] = g;
  await setKey("ui.panel_position", map);
}

/** Internal — exposed for tests. */
export function __resetMemoryStore(): void {
  for (const k of Object.keys(memoryStore)) delete memoryStore[k];
}
