import type { DaemonConfig } from "../../utils/daemon/config";

export const SAVED: DaemonConfig = {
  provider: {
    kind: "openai_compat",
    model: "small",
    max_tokens: 4_096,
    temperature: 0.2,
    endpoint: "https://one.example/v1",
    has_api_key: true,
  },
  limits: {
    max_tool_result_chars: 20_000,
    max_turn_tool_chars: 60_000,
    max_history_chars: 200_000,
    max_tool_turns: 25,
  },
  global_instructions: { text: "" },
};
