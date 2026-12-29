import { expect, it } from "vitest";

import { connection, problems, toDraft, toPatch, withKind } from "../utils/daemon/config";
import { SAVED } from "./helpers/config";

const draft = toDraft(SAVED);

it("has nothing to save until something differs", () => {
  expect(toPatch(draft, SAVED)).toBeNull();
  expect(toPatch({ ...draft, model: " small ", max_tokens: "4096.0" }, SAVED)).toBeNull();
  expect(toPatch({ ...draft, max_tool_turns: "5" }, SAVED)).toEqual({ limits: { max_tool_turns: 5 } });
});

it("clears the saved key with whatever it was saved for", () => {
  const elsewhere = { ...draft, endpoint: "https://two.example/v1" };
  expect(toPatch(elsewhere, SAVED)?.provider).toEqual({
    endpoint: "https://two.example/v1",
    api_key: "",
  });
  expect(toPatch({ ...elsewhere, api_key: "sk-2" }, SAVED)?.provider?.api_key).toBe("sk-2");
  expect(toPatch({ ...draft, remove_key: true }, SAVED)).toEqual({ provider: { api_key: "" } });
  expect(connection({ ...draft, remove_key: true }, SAVED).api_key).toBe("");
  expect("api_key" in connection(draft, SAVED)).toBe(false);
});

it("gives each provider its own model, address and key, and the saved one back", () => {
  const other = withKind({ ...draft, api_key: "sk-typed" }, "anthropic", SAVED);
  expect(other).toMatchObject({ kind: "anthropic", model: "", endpoint: "", api_key: "" });
  expect(withKind(other, "openai_compat", SAVED)).toEqual(draft);
});

it("finds what the daemon would refuse, in the fields that count", () => {
  expect(problems(draft)).toEqual({});
  const bad = { ...draft, model: "", max_tokens: "0", temperature: "", max_tool_turns: "1.5" };
  expect(Object.keys(problems(bad)).sort()).toEqual([
    "max_tokens",
    "max_tool_turns",
    "model",
    "temperature",
  ]);
  const chatgpt = {
    api_key: false,
    endpoint: false,
    temperature: false,
    max_tokens: false,
    model: true,
    model_list: true,
  };
  expect(Object.keys(problems(bad, chatgpt)).sort()).toEqual(["max_tool_turns", "model"]);
});
