import { createContext, useContext, useEffect, useLayoutEffect, useRef, useState } from "react";
import type { CSSProperties, ReactNode } from "react";

import type { PanelDock, PanelGeometry } from "../utils/daemon/storage";
import { getKey, getPanelPosition, setKey, setPanelPosition } from "../utils/daemon/storage";
import { reservePageSpace } from "../utils/page-dock";

export interface ShellProps {
  prUrl: string;
  children: ReactNode;
  initialPosition?: { x: number; y: number; width: number; height: number };
}

/**
 * Keep at least this much of the panel inside the viewport so a drag can
 * never strand it off-screen (I13).
 */
const VIEWPORT_MARGIN = 40;

const DEFAULT_DOCK: PanelDock = { docked: false, width: 420 };
const MIN_DOCK_WIDTH = 300;
/** Below this, GitHub's diff is too cramped to read, so the panel floats. */
const MIN_PAGE_WIDTH = 900;

const DockContext = createContext<{
  docked: boolean;
  /** The window has room for the panel beside the page. */
  hasRoom: boolean;
  toggle: () => void;
} | null>(null);

/** The panel's title bar: what every state of the panel can do, plus the
 *  buttons (`children`) of the current one. */
export function TitleBar({
  title,
  onClose,
  children,
}: {
  title: string;
  onClose: () => void;
  children?: ReactNode;
}) {
  const dock = useContext(DockContext);
  return (
    <div className="libre-cr-titlebar">
      <span>{title}</span>
      <span style={{ display: "flex", gap: 4 }}>
        {children}
        {dock ? (
          <button
            onClick={dock.toggle}
            disabled={!dock.hasRoom}
            aria-label="dock to the right"
            aria-pressed={dock.docked}
            title={
              !dock.hasRoom
                ? "The window is too narrow to dock the panel"
                : dock.docked
                  ? "Float over the page"
                  : "Dock to the right of the page"
            }
            data-testid="toggle-dock"
          >
            {dock.docked ? "❐" : "◨"}
          </button>
        ) : null}
        <button onClick={onClose} aria-label="close" title="Close">
          ×
        </button>
      </span>
    </div>
  );
}

function clampToViewport(g: PanelGeometry): PanelGeometry {
  const maxX = Math.max(0, window.innerWidth - VIEWPORT_MARGIN);
  const maxY = Math.max(0, window.innerHeight - VIEWPORT_MARGIN);
  return {
    ...g,
    x: Math.min(Math.max(0, g.x), maxX),
    y: Math.min(Math.max(0, g.y), maxY),
  };
}

/** Bring the whole panel into the viewport, as far as it fits. */
function fitToViewport(g: PanelGeometry): PanelGeometry {
  return {
    ...g,
    x: Math.max(0, Math.min(g.x, window.innerWidth - g.width)),
    y: Math.max(0, Math.min(g.y, window.innerHeight - g.height)),
  };
}

export function Shell({ prUrl, children, initialPosition }: ShellProps) {
  const [pos, setPos] = useState(initialPosition);
  const ref = useRef<HTMLDivElement | null>(null);
  const dragState = useRef<{ x: number; y: number; px: number; py: number } | null>(null);
  // Latest dragged geometry — read on mouseup so persisting doesn't have to
  // happen inside a state-updater (side-effect-free under StrictMode).
  const lastDragPos = useRef<PanelGeometry | null>(null);
  // Active window listeners, so unmount mid-drag can remove them (I13).
  const dragListeners = useRef<{
    move: (ev: MouseEvent) => void;
    up: () => void;
  } | null>(null);

  // null until read. The panel stays hidden that long, so it doesn't show up
  // floating and then jump.
  const [dock, setDock] = useState<PanelDock | null>(null);
  const [windowWidth, setWindowWidth] = useState(window.innerWidth);
  const dockDrag = useRef<{ x: number; width: number; next?: PanelDock } | null>(null);

  const maxDockWidth = windowWidth - MIN_PAGE_WIDTH;
  const hasRoom = maxDockWidth >= MIN_DOCK_WIDTH;
  const docked = hasRoom && !!dock?.docked;
  const fitDockWidth = (w: number) => Math.min(Math.max(w, MIN_DOCK_WIDTH), maxDockWidth);
  const dockWidth = docked ? fitDockWidth(dock.width) : 0;

  useEffect(() => {
    let cancelled = false;
    void Promise.all([getPanelPosition(prUrl), getKey("ui.panel_dock")]).then(([p, d]) => {
      if (cancelled) return;
      if (p) setPos(clampToViewport(p));
      setDock(d ?? DEFAULT_DOCK);
    });
    return () => {
      cancelled = true;
    };
  }, [prUrl]);

  useEffect(() => {
    const onResize = () => setWindowWidth(window.innerWidth);
    window.addEventListener("resize", onResize);
    return () => window.removeEventListener("resize", onResize);
  }, []);

  useLayoutEffect(() => reservePageSpace(dockWidth), [dockWidth]);
  useLayoutEffect(() => () => reservePageSpace(0), []);

  const toggleDock = () => {
    if (!dock) return;
    const next = { ...dock, docked: !docked };
    setDock(next);
    void setKey("ui.panel_dock", next);
  };

  // Persist the size after a native CSS resize (the corner handle bypasses
  // our drag logic entirely). Debounced; the first observation on mount is
  // skipped so merely opening the panel writes nothing.
  useEffect(() => {
    const el = ref.current;
    if (docked || !el || typeof ResizeObserver === "undefined") return;
    let first = true;
    let timer: ReturnType<typeof setTimeout> | null = null;
    const ro = new ResizeObserver(() => {
      if (first) {
        first = false;
        return;
      }
      if (timer) clearTimeout(timer);
      timer = setTimeout(() => {
        const rect = el.getBoundingClientRect();
        const next: PanelGeometry = {
          x: rect.left,
          y: rect.top,
          width: rect.width,
          height: rect.height,
        };
        setPos(next);
        void setPanelPosition(prUrl, next);
      }, 400);
    });
    ro.observe(el);
    return () => {
      ro.disconnect();
      if (timer) clearTimeout(timer);
    };
  }, [prUrl, docked]);

  // Remove any in-flight drag listeners if the tree unmounts mid-drag.
  useEffect(() => {
    return () => {
      const l = dragListeners.current;
      if (l) {
        window.removeEventListener("mousemove", l.move);
        window.removeEventListener("mouseup", l.up);
        dragListeners.current = null;
      }
      dragState.current = null;
    };
  }, []);

  const onTitleDown = (e: React.MouseEvent<HTMLDivElement>) => {
    const el = ref.current;
    if (!el || dragListeners.current) return;
    const rect = el.getBoundingClientRect();
    dragState.current = {
      x: e.clientX,
      y: e.clientY,
      px: rect.left,
      py: rect.top,
    };
    const move = (ev: MouseEvent) => {
      const st = dragState.current;
      if (!st) return;
      const nx = st.px + (ev.clientX - st.x);
      const ny = st.py + (ev.clientY - st.y);
      const next: PanelGeometry = {
        x: nx,
        y: ny,
        width: lastDragPos.current?.width ?? pos?.width ?? rect.width,
        height: lastDragPos.current?.height ?? pos?.height ?? rect.height,
      };
      lastDragPos.current = next;
      setPos(next);
    };
    const up = () => {
      window.removeEventListener("mousemove", move);
      window.removeEventListener("mouseup", up);
      dragListeners.current = null;
      dragState.current = null;
      const dragged = lastDragPos.current;
      lastDragPos.current = null;
      if (dragged) {
        // Clamp so the titlebar always stays reachable inside the viewport.
        const clamped = clampToViewport(dragged);
        setPos(clamped);
        void setPanelPosition(prUrl, clamped);
      }
    };
    dragListeners.current = { move, up };
    window.addEventListener("mousemove", move);
    window.addEventListener("mouseup", up);
  };

  // Floating only for lack of room: the saved position may be from a window
  // wide enough to dock in, so it can be outside this one.
  const floating = pos && dock?.docked ? fitToViewport(pos) : pos;
  const style: CSSProperties & Record<`--${string}`, string> = docked
    ? {
        top: 0,
        left: "auto",
        right: 0,
        bottom: 0,
        width: dockWidth,
        height: "auto",
        "--libre-cr-docked": `${dockWidth}px`,
      }
    : floating
      ? {
          top: floating.y,
          left: floating.x,
          right: "auto",
          width: floating.width || undefined,
          height: floating.height || undefined,
        }
      : {};
  if (!dock) style.visibility = "hidden";

  return (
    <div
      ref={ref}
      className={docked ? "libre-cr-shell docked" : "libre-cr-shell"}
      style={style}
      data-pr-url={prUrl}
      onMouseDownCapture={(e) => {
        const t = e.target as HTMLElement;
        if (!docked && t.closest(".libre-cr-titlebar") && !t.closest("button")) {
          onTitleDown(e);
        }
      }}
    >
      {docked ? (
        <div
          className="libre-cr-dock-handle"
          title="Drag to resize"
          data-testid="dock-handle"
          onMouseDown={(e) => e.preventDefault()} // no text selection
          onPointerDown={(e) => {
            if (e.button !== 0) return;
            e.currentTarget.setPointerCapture?.(e.pointerId);
            dockDrag.current = { x: e.clientX, width: dockWidth };
          }}
          onPointerMove={(e) => {
            const drag = dockDrag.current;
            if (!drag) return;
            drag.next = { docked: true, width: fitDockWidth(drag.width + drag.x - e.clientX) };
            setDock(drag.next);
          }}
          onLostPointerCapture={() => {
            const next = dockDrag.current?.next;
            dockDrag.current = null;
            if (next) void setKey("ui.panel_dock", next);
          }}
        />
      ) : null}
      <DockContext value={{ docked, hasRoom, toggle: toggleDock }}>{children}</DockContext>
    </div>
  );
}
