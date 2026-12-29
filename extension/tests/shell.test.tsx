// I13: Shell geometry — persisted height is applied, drags are clamped to
// the viewport on mouseup, and window listeners are removed if the tree
// unmounts mid-drag.

import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { cleanup, fireEvent, render, waitFor } from "@testing-library/react";

import { Shell, TitleBar } from "../components/Shell";
import {
  __resetMemoryStore,
  getKey,
  getPanelPosition,
  setKey,
  setPanelPosition,
} from "../utils/daemon/storage";

const PR = "https://github.com/x/y/pull/1";

function renderShell() {
  return render(
    <Shell prUrl={PR}>
      <TitleBar onClose={() => {}} />
      <div>body</div>
    </Shell>,
  );
}

describe("Shell — geometry persistence and drag (I13)", () => {
  beforeEach(() => __resetMemoryStore());
  afterEach(() => cleanup());

  it("applies the persisted height (not just top/left/width)", async () => {
    await setPanelPosition(PR, { x: 10, y: 20, width: 300, height: 444 });
    const { container } = renderShell();
    const shell = container.querySelector<HTMLElement>('[data-testid="panel"]')!;
    await waitFor(() => {
      expect(shell.style.top).toBe("20px");
      expect(shell.style.left).toBe("10px");
      expect(shell.style.width).toBe("300px");
      expect(shell.style.height).toBe("444px");
    });
  });

  it("clamps a drag past the viewport edge on mouseup and persists the clamped position", async () => {
    const { container } = renderShell();
    const titlebar = container.querySelector<HTMLElement>('[data-testid="title-bar"]')!;
    const shell = container.querySelector<HTMLElement>('[data-testid="panel"]')!;

    fireEvent.mouseDown(titlebar, { clientX: 5, clientY: 5 });
    // Drag way off-screen (jsdom viewport is 1024x768).
    fireEvent.mouseMove(window, { clientX: 5000, clientY: 5000 });
    fireEvent.mouseUp(window);

    const maxX = window.innerWidth - 40;
    const maxY = window.innerHeight - 40;
    await waitFor(() => {
      expect(shell.style.left).toBe(`${maxX}px`);
      expect(shell.style.top).toBe(`${maxY}px`);
    });
    const persisted = await getPanelPosition(PR);
    expect(persisted).toMatchObject({ x: maxX, y: maxY });
  });

  it("removes window listeners when unmounted mid-drag", () => {
    const removeSpy = vi.spyOn(window, "removeEventListener");
    const { container, unmount } = renderShell();
    const titlebar = container.querySelector<HTMLElement>('[data-testid="title-bar"]')!;

    fireEvent.mouseDown(titlebar, { clientX: 5, clientY: 5 });
    fireEvent.mouseMove(window, { clientX: 50, clientY: 50 });
    unmount();

    const removed = removeSpy.mock.calls.map((c) => c[0]);
    expect(removed).toContain("mousemove");
    expect(removed).toContain("mouseup");
    removeSpy.mockRestore();

    // And a stray mousemove after unmount must not throw / mutate anything.
    fireEvent.mouseMove(window, { clientX: 60, clientY: 60 });
  });
});

describe("Shell — docked", () => {
  const page = document.documentElement;
  const reserved = () => page.style.getPropertyValue("--libre-cr-dock-width");
  const setWindowWidth = (w: number) => {
    window.innerWidth = w;
    fireEvent(window, new Event("resize"));
  };
  const renderDockable = () => {
    const r = render(
      <Shell prUrl={PR}>
        <TitleBar title="x/y#1" onClose={() => {}} />
      </Shell>,
    );
    return {
      ...r,
      shell: r.container.querySelector<HTMLElement>('[data-testid="panel"]')!,
      button: r.getByTestId("toggle-dock") as HTMLButtonElement,
    };
  };

  beforeEach(() => {
    __resetMemoryStore();
    window.innerWidth = 1600;
  });
  afterEach(() => {
    cleanup();
    window.innerWidth = 1024;
  });

  it("docks from the title bar, and floats again where it was", async () => {
    const saved = { x: 10, y: 20, width: 300, height: 444 };
    await setPanelPosition(PR, saved);
    const { shell, button } = renderDockable();
    await waitFor(() => expect(shell.style.left).toBe("10px"));
    expect(reserved()).toBe("");

    fireEvent.click(button);
    expect(shell.style.width).toBe("420px");
    expect(shell.style.right).toBe("0px");
    expect(reserved()).toBe("420px");
    expect(await getKey("ui.panel_dock")).toEqual({ docked: true, width: 420 });

    // The title bar doesn't move a docked panel.
    fireEvent.mouseDown(shell.querySelector('[data-testid="title-bar"]')!, { clientX: 5, clientY: 5 });
    fireEvent.mouseMove(window, { clientX: 100, clientY: 100 });
    fireEvent.mouseUp(window);
    expect(await getPanelPosition(PR)).toEqual(saved);

    fireEvent.click(button);
    expect(shell.style.left).toBe("10px");
    expect(shell.style.height).toBe("444px");
    expect(reserved()).toBe("");
  });

  it("opens docked once chosen, and gives the page its room back when it closes", async () => {
    await setKey("ui.panel_dock", { docked: true, width: 500 });
    const { shell, unmount } = renderDockable();
    // Not shown floating first.
    expect(shell.style.visibility).toBe("hidden");
    await waitFor(() => expect(shell.style.width).toBe("500px"));
    expect(shell.style.visibility).toBe("");
    expect(reserved()).toBe("500px");

    unmount();
    expect(reserved()).toBe("");
    expect(page.hasAttribute("data-libre-cr-dock")).toBe(false);
  });

  it("shrinks, then floats, when the window gets narrow, and keeps the choice", async () => {
    await setKey("ui.panel_dock", { docked: true, width: 500 });
    await setPanelPosition(PR, { x: 1250, y: 20, width: 300, height: 400 });
    const { shell, button } = renderDockable();
    await waitFor(() => expect(reserved()).toBe("500px"));

    setWindowWidth(1300);
    expect(reserved()).toBe("400px");

    setWindowWidth(1100);
    expect(reserved()).toBe("");
    expect(button.disabled).toBe(true);
    // All of it in view, though it was saved further right than this window.
    expect(shell.style.left).toBe("800px");

    setWindowWidth(1600);
    expect(reserved()).toBe("500px");
    expect(await getKey("ui.panel_dock")).toEqual({ docked: true, width: 500 });
  });
});
