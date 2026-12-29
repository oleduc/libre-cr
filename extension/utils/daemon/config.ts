// The daemon's settings (`GET` and `POST /v1/config`) and the form that edits
// them. The daemon keeps them: they apply to every browser, and the API key
// never comes back out of it.

export const LIMITS = {
  max_tool_result_chars: { min: 1_000, max: 1_000_000 },
  max_turn_tool_chars: { min: 1_000, max: 4_000_000 },
  max_history_chars: { min: 1_000, max: 10_000_000 },
  max_tool_turns: { min: 1, max: 100 },
} as const;
export type LimitKey = keyof typeof LIMITS;
const LIMIT_KEYS = Object.keys(LIMITS) as LimitKey[];

export interface DaemonConfig {
  provider: {
    kind: string;
    model: string;
    max_tokens: number;
    temperature: number;
    endpoint: string;
    has_api_key: boolean;
  };
  limits: Record<LimitKey, number>;
  global_instructions: { text: string };
}

export interface ConfigPatch {
  provider?: Partial<Omit<DaemonConfig["provider"], "has_api_key">> & {
    /** Empty clears the saved one. */
    api_key?: string;
  };
  limits?: Partial<Record<LimitKey, number>>;
  global_instructions?: { text: string };
}

export interface ProviderCapabilities {
  api_key: boolean;
  endpoint: boolean;
  temperature: boolean;
  max_tokens: boolean;
  model: boolean;
  model_list: boolean;
}

export interface ModelInfo {
  id: string;
  display_name?: string;
  context_tokens?: number;
  max_output_tokens?: number;
}

export type DerivedLimits = Record<Exclude<LimitKey, "max_tool_turns">, number> & {
  max_tokens: number;
};

export interface ChatGptStatus {
  signed_in: boolean;
  account_id?: string;
  /** A sign-in waits for the browser. */
  pending: boolean;
}

/** The form. Numbers are kept as typed. */
export type Draft = Record<LimitKey | "max_tokens" | "temperature", string> & {
  kind: string;
  model: string;
  endpoint: string;
  /** A new key. The saved one is not known here. */
  api_key: string;
  remove_key: boolean;
  instructions: string;
};

export function toDraft({ provider, limits, global_instructions }: DaemonConfig): Draft {
  return {
    kind: provider.kind,
    model: provider.model,
    endpoint: provider.endpoint,
    api_key: "",
    remove_key: false,
    max_tokens: String(provider.max_tokens),
    temperature: String(provider.temperature),
    max_tool_result_chars: String(limits.max_tool_result_chars),
    max_turn_tool_chars: String(limits.max_turn_tool_chars),
    max_history_chars: String(limits.max_history_chars),
    max_tool_turns: String(limits.max_tool_turns),
    instructions: global_instructions.text,
  };
}

/** Switch provider. Model, address and key belong to the one they were for. */
export function withKind(draft: Draft, kind: string, saved: DaemonConfig): Draft {
  const back = kind === saved.provider.kind;
  return {
    ...draft,
    kind,
    model: back ? saved.provider.model : "",
    endpoint: back ? saved.provider.endpoint : "",
    api_key: "",
    remove_key: false,
  };
}

/** Whether the saved key goes with what the form says. It is only ever sent
 *  where it was saved for. */
export function savedKeyApplies(draft: Draft, { provider }: DaemonConfig): boolean {
  return (
    provider.has_api_key &&
    !draft.remove_key &&
    draft.kind === provider.kind &&
    draft.endpoint.trim() === provider.endpoint
  );
}

/** Who to talk to: the part of the provider's settings that lists its models. */
export function connection(draft: Draft, saved: DaemonConfig): NonNullable<ConfigPatch["provider"]> {
  const key = draft.api_key.trim();
  return {
    kind: draft.kind,
    endpoint: draft.endpoint.trim(),
    ...(key || !savedKeyApplies(draft, saved) ? { api_key: key } : {}),
  };
}

const inRange = (value: string, min: number, max: number, integer = true) => {
  const n = Number(value);
  return value.trim() !== "" && n >= min && n <= max && (!integer || Number.isInteger(n));
};

/** What is wrong with the form, by field. */
export function problems(
  draft: Draft,
  caps?: ProviderCapabilities,
): Partial<Record<keyof Draft, string>> {
  const out: Partial<Record<keyof Draft, string>> = {};
  if (caps?.model !== false && !draft.model.trim()) out.model = "Choose a model.";
  if (caps?.max_tokens !== false && !inRange(draft.max_tokens, 1, 4_000_000)) {
    out.max_tokens = "Enter a whole number above 0.";
  }
  if (caps?.temperature !== false && !inRange(draft.temperature, 0, 2, false)) {
    out.temperature = "Enter a number from 0 to 2.";
  }
  for (const key of LIMIT_KEYS) {
    const { min, max } = LIMITS[key];
    if (!inRange(draft[key], min, max)) {
      out[key] = `Enter a whole number from ${min.toLocaleString()} to ${max.toLocaleString()}.`;
    }
  }
  return out;
}

/** What to save: only what differs. Null when nothing does. */
export function toPatch(draft: Draft, saved: DaemonConfig): ConfigPatch | null {
  const patch: ConfigPatch = {};
  const provider: NonNullable<ConfigPatch["provider"]> = {};
  const was = saved.provider;
  if (draft.kind !== was.kind) provider.kind = draft.kind;
  if (draft.model.trim() !== was.model) provider.model = draft.model.trim();
  if (draft.endpoint.trim() !== was.endpoint) provider.endpoint = draft.endpoint.trim();
  if (Number(draft.max_tokens) !== was.max_tokens) provider.max_tokens = Number(draft.max_tokens);
  if (Number(draft.temperature) !== was.temperature) {
    provider.temperature = Number(draft.temperature);
  }
  if (draft.api_key.trim()) provider.api_key = draft.api_key.trim();
  else if (was.has_api_key && !savedKeyApplies(draft, saved)) provider.api_key = "";
  if (Object.keys(provider).length > 0) patch.provider = provider;

  const limits: NonNullable<ConfigPatch["limits"]> = {};
  for (const key of LIMIT_KEYS) {
    if (Number(draft[key]) !== saved.limits[key]) limits[key] = Number(draft[key]);
  }
  if (Object.keys(limits).length > 0) patch.limits = limits;
  if (draft.instructions !== saved.global_instructions.text) {
    patch.global_instructions = { text: draft.instructions };
  }
  return Object.keys(patch).length > 0 ? patch : null;
}
