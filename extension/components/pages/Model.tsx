import { useCallback, useEffect, useRef, useState } from "react";
import { CheckIcon, CircleAlertIcon, RefreshCwIcon } from "lucide-react";

import { Callout } from "@/components/Callout";
import {
  Autocomplete,
  AutocompleteContent,
  AutocompleteInput,
  AutocompleteItem,
} from "@/components/ui/autocomplete";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { Spinner } from "@/components/ui/spinner";
import type { DaemonClient } from "../../utils/daemon/client";
import {
  type ChatGptStatus,
  type DaemonConfig,
  type Draft,
  type ModelInfo,
  type ProviderCapabilities,
  connection,
  savedKeyApplies,
  withKind,
} from "../../utils/daemon/config";
import { Cards, Field, Section, TextField } from "./fields";

const PROVIDERS = [
  { value: "anthropic", title: "Anthropic", text: "Claude, with an API key" },
  {
    value: "openai_compat",
    title: "OpenAI-compatible",
    text: "OpenAI, OpenRouter, Ollama and others",
  },
  { value: "chatgpt", title: "ChatGPT", text: "Your own Plus or Pro subscription" },
  { value: "mock", title: "Demo", text: "Scripted answers, no model" },
];
const nameOf = (kind: string) => PROVIDERS.find((p) => p.value === kind)?.title ?? kind;

const DEFAULT_ENDPOINTS: Record<string, string> = {
  anthropic: "https://api.anthropic.com",
  openai_compat: "https://api.openai.com/v1",
};

type Models =
  | { status: "none" | "loading"; list: ModelInfo[] }
  | { status: "ok"; list: ModelInfo[] }
  | { status: "failed"; list: ModelInfo[]; message: string };

export function Model({
  client,
  saved,
  draft,
  caps,
  wrong,
  picked,
  change,
  replace,
  onPick,
}: {
  client: DaemonClient;
  saved: DaemonConfig;
  draft: Draft;
  /** What this provider reads. Unknown means everything. */
  caps?: ProviderCapabilities;
  wrong: Partial<Record<keyof Draft, string>>;
  picked: ModelInfo | null;
  change: (changes: Partial<Draft>) => void;
  /** Another provider: a new draft. */
  replace: (draft: Draft) => void;
  onPick: (model: ModelInfo) => void;
}) {
  const [detected, setDetected] = useState({ anthropic: false, openai: false });
  const [models, setModels] = useState<Models>({ status: "none", list: [] });
  const [signedIn, setSignedIn] = useState(false);

  useEffect(() => {
    client.getDetectedKeys().then(setDetected, () => {});
  }, [client]);

  const { kind } = draft;
  const envKey =
    kind === "anthropic" && detected.anthropic
      ? "ANTHROPIC_API_KEY"
      : kind === "openai_compat" && detected.openai
        ? "OPENAI_API_KEY"
        : null;
  const keySaved = savedKeyApplies(draft, saved);
  const needsKey = kind === "anthropic" || kind === "openai_compat";
  // A server of one's own, like Ollama, may not want a key.
  const ownServer = kind === "openai_compat" && !!draft.endpoint.trim();
  const canAsk = needsKey
    ? keySaved || !!envKey || !!draft.api_key.trim() || ownServer
    : kind === "chatgpt"
      ? signedIn
      : true;

  // Listing the models is also the check that the key and the address work.
  const latest = useRef({ draft, saved });
  latest.current = { draft, saved };
  const run = useRef(0);
  const load = useCallback(async () => {
    const mine = ++run.current;
    setModels({ status: "loading", list: [] });
    let result: Models;
    try {
      const { draft, saved } = latest.current;
      result = { status: "ok", list: await client.listModels(connection(draft, saved)) };
    } catch (e) {
      const { category, message } = e as { category?: string; message: string };
      const refused = category === "provider_unauthorized";
      result = {
        status: "failed",
        list: [],
        message: refused ? "The provider refused this key." : message,
      };
    }
    if (mine === run.current) setModels(result);
  }, [client]);

  // By itself with what is saved or needs no typing. A key or an endpoint that
  // is being typed counts once its field is left.
  const typing =
    draft.api_key !== "" ||
    (kind === saved.provider.kind && draft.endpoint.trim() !== saved.provider.endpoint);
  const byItself = canAsk && !typing;
  useEffect(() => {
    run.current++;
    if (byItself) void load();
    else setModels({ status: "none", list: [] });
  }, [byItself, kind, keySaved, load]);
  const onLeave = () => {
    if (canAsk && models.status === "none") void load();
  };
  const connect = (changes: Partial<Draft>) => {
    run.current++;
    setModels({ status: "none", list: [] });
    change(changes);
  };

  return (
    <Section title="Model" description="Who answers your questions.">
      <Cards
        label="Provider"
        className="sm:grid-cols-2"
        value={kind}
        onChange={(kind) => replace(withKind(draft, kind, saved))}
        options={PROVIDERS}
      />
      {saved.provider.has_api_key && kind !== saved.provider.kind ? (
        <Callout icon={<CircleAlertIcon />} className="text-muted-foreground">
          Saving this removes the key you saved for {nameOf(saved.provider.kind)}.
        </Callout>
      ) : null}

      {kind === "chatgpt" ? <ChatGpt client={client} onSignedIn={setSignedIn} /> : null}

      {needsKey ? (
        <>
          <Field
            label="API key"
            hint={
              keySaved && !draft.api_key ? (
                <span className="flex items-center gap-1.5">
                  <CheckIcon className="size-3.5 text-success" /> A key is saved, encrypted on this
                  computer.
                  <button
                    type="button"
                    className="rounded-sm text-link underline-offset-3 outline-none hover:underline focus-visible:ring-3 focus-visible:ring-ring/50"
                    onClick={() => connect({ remove_key: true })}
                  >
                    Remove
                  </button>
                </span>
              ) : envKey && !draft.api_key ? (
                `Using ${envKey} from the daemon's environment.`
              ) : (
                `It is kept encrypted on this computer, by the daemon.${
                  kind === "openai_compat" ? " A server of your own may not need one." : ""
                }`
              )
            }
          >
            {(ids) => (
              <Input
                {...ids}
                type="password"
                // Not something for a password manager to fill in or keep.
                autoComplete="off"
                data-1p-ignore=""
                data-lpignore="true"
                className="font-mono"
                placeholder={keySaved ? "Enter a new key to replace it" : undefined}
                value={draft.api_key}
                onChange={(e) => connect({ api_key: e.target.value })}
                onBlur={onLeave}
              />
            )}
          </Field>
          <TextField
            label="Endpoint"
            className="font-mono"
            placeholder={DEFAULT_ENDPOINTS[kind]}
            hint={
              saved.provider.has_api_key &&
              kind === saved.provider.kind &&
              draft.endpoint.trim() !== saved.provider.endpoint
                ? "The saved key is only sent to the endpoint it was saved for. Enter the key for this one."
                : "Leave empty for the provider's own."
            }
            value={draft.endpoint}
            onChange={(endpoint) => connect({ endpoint })}
            onBlur={onLeave}
          />
        </>
      ) : null}

      {caps?.model !== false ? (
        <Field
          label="Model"
          hint={
            picked?.context_tokens ? (
              <span key={picked.id} className="block animate-in duration-300 fade-in-0">
                Answer length and context limits now suit its{" "}
                {picked.context_tokens.toLocaleString()}-token window.
              </span>
            ) : (
              <ModelsStatus models={models} />
            )
          }
        >
          {(ids) => (
            <div className="flex gap-2">
              <ModelInput
                ids={ids}
                value={draft.model}
                models={models.list}
                onChange={(model) => change({ model })}
                onPick={onPick}
              />
              {caps?.model_list !== false ? (
                <Button
                  variant="outline"
                  disabled={!canAsk || models.status === "loading"}
                  onClick={() => void load()}
                >
                  {models.status === "loading" ? <Spinner /> : <RefreshCwIcon />} Check
                </Button>
              ) : null}
            </div>
          )}
        </Field>
      ) : null}
      {models.status === "failed" ? (
        <Callout
          icon={<CircleAlertIcon />}
          className="border-destructive/40 text-destructive"
          data-testid="models-error"
        >
          {models.message}
        </Callout>
      ) : null}

      {caps?.max_tokens !== false || caps?.temperature !== false ? (
        <div className="grid gap-5 sm:grid-cols-2">
          {caps?.max_tokens !== false ? (
            <TextField
              label="Longest answer"
              hint={
                picked?.max_output_tokens
                  ? `In tokens. This model stops at ${picked.max_output_tokens.toLocaleString()}.`
                  : "In tokens, thinking included."
              }
              error={wrong.max_tokens}
              inputMode="numeric"
              value={draft.max_tokens}
              onChange={(max_tokens) => change({ max_tokens })}
            />
          ) : null}
          {caps?.temperature !== false ? (
            <TextField
              label="Temperature"
              hint="From 0 to 2. Higher varies more. 0.2 suits reviews."
              error={wrong.temperature}
              inputMode="decimal"
              value={draft.temperature}
              onChange={(temperature) => change({ temperature })}
            />
          ) : null}
        </div>
      ) : null}
    </Section>
  );
}

function ModelsStatus({ models }: { models: Models }) {
  switch (models.status) {
    case "loading":
      return <>Asking the provider for its models…</>;
    case "ok":
      return (
        <span className="flex items-center gap-1.5">
          <CheckIcon className="size-3.5 text-success" /> The provider answers.{" "}
          {models.list.length === 1 ? "1 model" : `${models.list.length} models`} to choose from.
        </span>
      );
    case "failed":
      return <>You can still type the model's name.</>;
    case "none":
      return <>Pick one from the list, or type its name.</>;
  }
}

function ModelInput({
  ids,
  value,
  models,
  onChange,
  onPick,
}: {
  ids: object;
  value: string;
  models: ModelInfo[];
  onChange: (value: string) => void;
  onPick: (model: ModelInfo) => void;
}) {
  // Opened, the list has every model, not just the one that is set.
  const [search, setSearch] = useState("");
  const words = search.toLowerCase().split(/\s+/).filter(Boolean);
  const shown = models.filter((m) => {
    const text = `${m.id} ${m.display_name ?? ""}`.toLowerCase();
    return words.every((w) => text.includes(w));
  });
  return (
    <Autocomplete
      items={shown}
      filter={null}
      openOnInputClick
      itemToStringValue={(m) => m.id}
      value={value}
      onOpenChange={(open) => {
        if (!open) setSearch("");
      }}
      onValueChange={(value, { reason }) => {
        onChange(value);
        if (reason === "input-change") setSearch(value);
        const model = models.find((m) => m.id === value);
        if (reason === "item-press" && model) onPick(model);
      }}
    >
      <AutocompleteInput
        {...ids}
        spellCheck={false}
        className="font-mono"
        data-testid="model"
      />
      <AutocompleteContent empty={models.length > 0 ? "No model by that name." : undefined}>
        {(m: ModelInfo) => (
          <AutocompleteItem key={m.id} value={m}>
            <span className="min-w-0 flex-1">
              <span className="block truncate font-mono text-[0.8125rem]">{m.id}</span>
              {m.display_name && m.display_name !== m.id ? (
                <span className="block truncate text-xs text-muted-foreground">
                  {m.display_name}
                </span>
              ) : null}
            </span>
            {m.context_tokens ? (
              <span className="shrink-0 text-xs text-muted-foreground">
                {compact.format(m.context_tokens)} tokens
              </span>
            ) : null}
          </AutocompleteItem>
        )}
      </AutocompleteContent>
    </Autocomplete>
  );
}

const compact = new Intl.NumberFormat("en", { notation: "compact" });

function ChatGpt({
  client,
  onSignedIn,
}: {
  client: DaemonClient;
  onSignedIn: (signedIn: boolean) => void;
}) {
  const [status, setStatus] = useState<ChatGptStatus | null>(null);
  const [error, setError] = useState<string | null>(null);
  const look = useCallback(async () => {
    const s = await client.chatgptStatus();
    setStatus(s);
    onSignedIn(s.signed_in && !s.pending);
  }, [client, onSignedIn]);

  useEffect(() => {
    look().catch((e: Error) => setError(e.message));
    return () => onSignedIn(false);
  }, [look, onSignedIn]);
  // The sign-in ends in another tab, so ask until it has.
  const pending = !!status?.pending;
  useEffect(() => {
    if (!pending) return;
    const timer = setInterval(() => void look().catch(() => {}), 2000);
    return () => clearInterval(timer);
  }, [pending, look]);

  const signIn = async () => {
    setError(null);
    try {
      const { authorize_url } = await client.chatgptLogin();
      window.open(authorize_url, "_blank", "noopener");
      await look();
    } catch (e) {
      setError((e as Error).message);
    }
  };
  return (
    <div className="flex flex-col gap-2">
      <div className="flex items-center gap-3">
        <Button
          variant={status?.signed_in ? "outline" : "default"}
          disabled={!status || pending}
          onClick={() => void signIn()}
        >
          {status?.signed_in ? "Sign in again" : "Sign in with ChatGPT"}
        </Button>
        <span
          role="status"
          className="flex min-w-0 items-center gap-1.5 text-[0.8125rem] text-muted-foreground"
        >
          {pending ? (
            <>
              <Spinner className="size-3.5" /> Finish signing in, in the tab that opened.
            </>
          ) : status?.signed_in ? (
            <>
              <CheckIcon className="size-3.5 shrink-0 text-success" /> Signed in
            </>
          ) : null}
        </span>
      </div>
      <p className="text-[0.8125rem] leading-relaxed text-muted-foreground">
        Works like OpenAI's Codex CLI, and uses your subscription instead of API credit. For your
        own use only, not for a shared daemon.
      </p>
      {error ? (
        <Callout icon={<CircleAlertIcon />} className="border-destructive/40 text-destructive">
          {error}
        </Callout>
      ) : null}
    </div>
  );
}
