import { createContext, useContext, useEffect, useLayoutEffect, useRef, useState } from "react";
import type { CSSProperties, ReactNode } from "react";
import { PanelRightCloseIcon, PanelRightIcon, XIcon } from "lucide-react";
import { cn } from "cn";

import { IconButton } from "@/components/IconButton";
import type { PanelDock, PanelGeometry } from "../utils/daemon/storage";
import { getKey, getPanelPosition, setKey, setPanelPosition } from "../utils/daemon/storage";
import { reservePageSpace } from "../utils/page-dock";

export interface ShellProps {
  prUrl: string;
  /** Closed, the panel is hidden and gives the page its room back. */
  open?: boolean;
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
  /** Which PR this is about. */
  title?: string;
  onClose: () => void;
  children?: ReactNode;
}) {
  const dock = useContext(DockContext);
  return (
    <div
      data-testid="title-bar"
      className={cn(
        "flex h-11 shrink-0 items-center gap-0.5 border-b pr-2 pl-4 text-muted-foreground select-none",
        !dock?.docked && "cursor-grab active:cursor-grabbing",
      )}
    >
      <span className="mr-auto flex min-w-0 items-baseline gap-2">
        <span className="shrink-0 font-semibold text-foreground">Libre CR</span>
        <span className="truncate text-xs">{title}</span>
      </span>
      {children}
      {dock ? (
        <IconButton
          onClick={dock.toggle}
          disabled={!dock.hasRoom}
          label="Dock to the right"
          tooltip={dock.docked ? "Float over the page" : "Dock to the right of the page"}
          title={dock.hasRoom ? undefined : "The window is too narrow to dock the panel"}
          aria-pressed={dock.docked}
          data-testid="toggle-dock"
        >
          {dock.docked ? <PanelRightCloseIcon /> : <PanelRightIcon />}
        </IconButton>
      ) : null}
      <IconButton onClick={onClose} label="Close" data-testid="close-panel">
        <XIcon />
      </IconButton>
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

export function Shell({ prUrl, open = true, children, initialPosition }: ShellProps) {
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

  const reserved = open ? dockWidth : 0;
  useLayoutEffect(() => reservePageSpace(reserved), [reserved]);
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
  const style: CSSProperties = docked
    ? {
        top: 0,
        left: "auto",
        right: 0,
        bottom: 0,
        width: dockWidth,
        height: "auto",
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
      data-testid="panel"
      data-docked={docked}
      inert={!open}
      className={cn(
        "fixed flex flex-col overflow-hidden bg-background text-foreground transition-[opacity,scale,translate,visibility] duration-200 ease-out",
        docked
          ? "animate-in border-l fade-in-0 slide-in-from-right-8"
          : "top-20 right-6 h-160 max-h-[calc(100vh-96px)] min-h-80 w-105 max-w-[92vw] min-w-75 animate-in resize rounded-xl border shadow-xl zoom-in-98 fade-in-0",
        !open && "invisible opacity-0",
        !open && (docked ? "translate-x-8" : "translate-y-2 scale-98"),
      )}
      style={style}
      data-pr-url={prUrl}
      onMouseDownCapture={(e) => {
        const t = e.target as HTMLElement;
        if (!docked && t.closest('[data-testid="title-bar"]') && !t.closest("button")) {
          onTitleDown(e);
        }
      }}
    >
      {docked ? (
        <div
          className="absolute inset-y-0 left-0 z-10 w-1.5 cursor-col-resize touch-none transition-colors duration-150 hover:bg-ring/60 active:bg-ring"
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
