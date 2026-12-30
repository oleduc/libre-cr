import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { act, cleanup, fireEvent, render, screen, waitFor, within } from "@testing-library/react";

import { Settings } from "../components/pages/Settings";
import type { ConfigPatch, DaemonConfig } from "../utils/daemon/config";
import { PROTOCOL_VERSION } from "../utils/daemon/frames";
import { parsePairDeepLink } from "../utils/daemon/pairing";
import { getDaemonAuth, getKey, setDaemonAuth } from "../utils/daemon/storage";
import { SAVED } from "./helpers/config";

const json = (body: unknown, status = 200) =>
  Promise.resolve(
    new Response(JSON.stringify(body), {
      status,
      headers: { "Content-Type": "application/json" },
    }),
  );

/** A daemon that remembers what is saved. */
function fakeDaemon(config: DaemonConfig = structuredClone(SAVED)) {
  const saves: ConfigPatch[] = [];
  const asked: ConfigPatch["provider"][] = [];
  const state = { config, saves, asked, health: 200, saveError: null as string | null, unpaired: [] as (string | null)[] };
  vi.stubGlobal("fetch", (url: string, init: RequestInit = {}) => {
    const path = new URL(url).pathname;
    const body = init.body ? JSON.parse(init.body as string) : undefined;
    switch (path) {
      case "/v1/pair":
        return body.code === "XYZ"
          ? json({ token: "tok123", extension_origin: "chrome-extension://abc" })
          : json({ error: "unauthorized", message: "bad code" }, 401);
      case "/v1/browsers/self":
        state.unpaired.push(new Headers(init.headers).get("Authorization"));
        return json({});
      case "/v1/health":
        return state.health === 200
          ? json({ ok: true, version: "9.9.9", protocol_version: PROTOCOL_VERSION })
          : json({ error: "unauthorized", message: "no" }, state.health);
      case "/v1/config":
        if (init.method !== "POST") return json(state.config);
        if (state.saveError) {
          return json({ error: "validation", message: state.saveError }, 400);
        }
        saves.push(body);
        {
          const { api_key, ...provider } = body.provider ?? {};
          Object.assign(state.config.provider, provider);
          if (api_key !== undefined) state.config.provider.has_api_key = api_key !== "";
          Object.assign(state.config.limits, body.limits);
          Object.assign(state.config.global_instructions, body.global_instructions);
        }
        return json({ ok: true });
      case "/v1/provider/models":
        asked.push(body.provider);
        return body.provider.api_key === "sk-bad"
          ? json({ error: "provider_unauthorized", message: "no" }, 502)
          : json({ models: [{ id: "big", context_tokens: 200_000 }, { id: "small" }] });
      case "/v1/limits/derive":
        return json({
          max_tokens: 9_000,
          max_tool_result_chars: 11_000,
          max_turn_tool_chars: 22_000,
          max_history_chars: 33_000,
        });
      case "/v1/provider/detected":
        return json({ anthropic: false, openai: false });
      default:
        return json({});
    }
  });
  return state;
}

const box = (name: string) => screen.getByRole<HTMLInputElement>("textbox", { name });
// A password field has no role.
const key = () => screen.getByLabelText<HTMLInputElement>("API key", { selector: "[type=password]" });
const type = (field: HTMLElement, value: string) => fireEvent.change(field, { target: { value } });
const save = () => fireEvent.click(screen.getByRole("button", { name: "Save" }));

beforeEach(() => void (window.location.hash = ""));
afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
});

describe("connection", () => {
  it("reads a pairing link", () => {
    expect(parsePairDeepLink("#pair?endpoint=http://127.0.0.1:8765&code=ABCDEF&auto=1")).toEqual({
      endpoint: "http://127.0.0.1:8765",
      code: "ABCDEF",
      auto: true,
    });
    expect(parsePairDeepLink("#settings")).toBeNull();
    expect(parsePairDeepLink("")).toBeNull();
  });

  it("pairs by itself with a link that says so", async () => {
    fakeDaemon();
    window.location.hash = "#pair?endpoint=http://127.0.0.1:8765&code=XYZ&auto=1";
    render(<Settings />);
    expect((await screen.findByTestId("daemon-status")).textContent).toBe("Connected");
    expect((await getDaemonAuth())?.token).toBe("tok123");
  });

  it("unpairs here and at the daemon", async () => {
    const daemon = fakeDaemon();
    await setDaemonAuth({ endpoint: "http://127.0.0.1:1", token: "mine", extensionOrigin: "x" });
    render(<Settings />);
    fireEvent.click(await screen.findByRole("button", { name: "Unpair" }));
    expect(await screen.findByRole("button", { name: "Pair" })).toBeTruthy();
    expect(await getDaemonAuth()).toBeNull();
    expect(daemon.unpaired).toEqual(["Bearer mine"]);
  });

  it("explains a wrong code, and has nothing else of the daemon's to show", async () => {
    fakeDaemon();
    render(<Settings />);
    type(await screen.findByRole("textbox", { name: "Pairing code" }), "nope");
    fireEvent.click(screen.getByRole("button", { name: "Pair" }));
    expect((await screen.findByTestId("pair-error")).textContent).toMatch(/That code is wrong/);
    expect(screen.queryByText("Who answers your questions.")).toBeNull();
    expect(screen.getByRole("radiogroup", { name: "Theme" })).toBeTruthy();
  });

  it("offers to pair again when the daemon forgot this browser", async () => {
    const daemon = fakeDaemon();
    daemon.health = 401;
    await setDaemonAuth({ endpoint: "http://127.0.0.1:1", token: "old", extensionOrigin: "x" });
    render(<Settings />);
    expect((await screen.findByTestId("daemon-problem")).textContent).toMatch(/Pair again/);
    expect(box("Endpoint").value).toBe("http://127.0.0.1:1");
    expect(screen.queryByRole("button", { name: "Try again" })).toBeNull();
  });
});

describe("the daemon's settings", () => {
  const open = async (daemon = fakeDaemon()) => {
    await setDaemonAuth({ endpoint: "http://127.0.0.1:1", token: "t", extensionOrigin: "x" });
    render(<Settings />);
    await screen.findByText(/2 models to choose from/);
    return daemon;
  };

  it("saves only what changed, then shows what the daemon has", async () => {
    const daemon = await open();
    expect(screen.queryByTestId("save-bar")).toBeNull();
    type(box("Your instructions"), "Be brief.");
    save();
    expect(await screen.findByText("Saved")).toBeTruthy();
    expect(daemon.saves).toEqual([{ global_instructions: { text: "Be brief." } }]);
    expect(box("Your instructions").value).toBe("Be brief.");
  });

  it("discards", async () => {
    await open();
    type(box("Longest answer"), "77");
    fireEvent.click(screen.getByRole("button", { name: "Discard" }));
    expect(box("Longest answer").value).toBe(String(SAVED.provider.max_tokens));
    expect(screen.queryByTestId("save-bar")).toBeNull();
  });

  it("does not save a number out of range", async () => {
    await open();
    type(box("Temperature"), "3");
    expect(screen.getAllByText("Enter a number from 0 to 2.")).toHaveLength(2);
    expect(screen.getByRole<HTMLButtonElement>("button", { name: "Save" }).disabled).toBe(true);
  });

  it("keeps the form when the daemon refuses", async () => {
    const daemon = await open();
    daemon.saveError = "endpoint is not a URL";
    type(box("Endpoint"), "nonsense");
    save();
    expect(await screen.findByText("endpoint is not a URL")).toBeTruthy();
    expect(box("Endpoint").value).toBe("nonsense");
  });

  it("asks with the saved key without knowing it, and with a typed one once it is left", async () => {
    const daemon = await open();
    expect(daemon.asked).toEqual([{ kind: "openai_compat", endpoint: "https://one.example/v1" }]);
    type(key(), "sk-bad");
    expect(daemon.asked).toHaveLength(1);
    fireEvent.blur(key());
    expect((await screen.findByTestId("models-error")).textContent).toMatch(/refused this key/);
    expect(daemon.asked[1]?.api_key).toBe("sk-bad");
  });

  it("never sends the saved key to another provider or address", async () => {
    const daemon = await open();
    type(box("Endpoint"), "https://two.example/v1");
    fireEvent.blur(box("Endpoint"));
    await waitFor(() => expect(daemon.asked).toHaveLength(2));
    expect(daemon.asked[1]).toEqual({
      kind: "openai_compat",
      endpoint: "https://two.example/v1",
      api_key: "",
    });
    fireEvent.click(screen.getByRole("radio", { name: /^Anthropic/ }));
    expect(screen.getByText(/removes the key you saved for OpenAI-compatible/)).toBeTruthy();
    expect(box("Endpoint").value).toBe("");
    expect(daemon.asked).toHaveLength(2);
  });

  it("sizes the limits to the model that is picked", async () => {
    const daemon = await open();
    act(() => screen.getByTestId("model").focus());
    fireEvent.keyDown(screen.getByTestId("model"), { key: "ArrowDown" });
    fireEvent.click(await screen.findByRole("option", { name: /^big/ }));
    await waitFor(() => expect(box("Longest answer").value).toBe("9000"));
    save();
    await screen.findByText("Saved");
    expect(daemon.saves).toEqual([
      {
        provider: { model: "big", max_tokens: 9_000 },
        limits: {
          max_tool_result_chars: 11_000,
          max_turn_tool_chars: 22_000,
          max_history_chars: 33_000,
        },
      },
    ]);
  });
});

it("applies the theme at once", async () => {
  fakeDaemon();
  render(<Settings />);
  const themes = await screen.findByRole("radiogroup", { name: "Theme" });
  fireEvent.click(within(themes).getByRole("radio", { name: "Dark" }));
  await waitFor(async () => expect(await getKey("ui.theme_override")).toBe("dark"));
});
