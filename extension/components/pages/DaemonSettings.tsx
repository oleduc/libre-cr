import { useEffect, useState } from "react";
import { CheckIcon, ChevronRightIcon, CircleAlertIcon } from "lucide-react";

import { Button } from "@/components/ui/button";
import { Collapsible, CollapsibleContent, CollapsibleTrigger } from "@/components/ui/collapsible";
import { Spinner } from "@/components/ui/spinner";
import { Textarea } from "@/components/ui/textarea";
import type { DaemonClient } from "../../utils/daemon/client";
import {
  type DaemonConfig,
  type Draft,
  type LimitKey,
  type ModelInfo,
  type ProviderCapabilities,
  problems,
  toDraft,
  toPatch,
} from "../../utils/daemon/config";
import { Field, Section, TextField } from "./fields";
import { Model } from "./Model";

export function DaemonSettings({
  client,
  saved,
  refresh,
}: {
  client: DaemonClient;
  saved: DaemonConfig;
  /** Read `saved` again. */
  refresh: () => Promise<void>;
}) {
  const [draft, setDraft] = useState(() => toDraft(saved));
  const [caps, setCaps] = useState<Record<string, ProviderCapabilities>>({});
  const [saving, setSaving] = useState<"no" | "busy" | "done">("no");
  const [error, setError] = useState<string | null>(null);
  /** The model picked from the list, with what its provider says about it. */
  const [model, setModel] = useState<ModelInfo | null>(null);

  // Without it, every field shows: better than hiding one that counts.
  useEffect(() => {
    client.getCapabilities().then(setCaps, () => {});
  }, [client]);
  useEffect(() => setDraft(toDraft(saved)), [saved]);
  useEffect(() => {
    if (saving !== "done") return;
    const timer = setTimeout(() => setSaving("no"), 2000);
    return () => clearTimeout(timer);
  }, [saving]);

  const wrong = problems(draft, caps[draft.kind]);
  const patch = toPatch(draft, saved);
  const change = (changes: Partial<Draft>) => {
    setError(null);
    setSaving("no");
    setDraft((d) => ({ ...d, ...changes }));
  };

  /** Size the answers and the limits to a model. */
  const fit = async (model: ModelInfo) => {
    if (!model.context_tokens) return;
    const l = await client.deriveLimits(model.context_tokens, model.max_output_tokens);
    change({
      max_tokens: String(l.max_tokens),
      max_tool_result_chars: String(l.max_tool_result_chars),
      max_turn_tool_chars: String(l.max_turn_tool_chars),
      max_history_chars: String(l.max_history_chars),
    });
  };

  const save = async () => {
    if (!patch) return;
    setSaving("busy");
    setError(null);
    try {
      await client.saveConfig(patch);
      // Show what the daemon has now, not what was asked for.
      await refresh();
      setSaving("done");
    } catch (e) {
      setError((e as Error).message);
      setSaving("no");
    }
  };

  return (
    <>
      <Model
        client={client}
        saved={saved}
        draft={draft}
        caps={caps[draft.kind]}
        wrong={wrong}
        picked={model}
        change={change}
        replace={(draft) => {
          setModel(null);
          change(draft);
        }}
        onPick={(m) => {
          setModel(m);
          fit(m).catch(() => {}); // The numbers stay as they were.
        }}
      />

      <Section
        title="Instructions"
        description="Goes along with every question, on every pull request. Say what your team expects: conventions, things to look out for, how long answers should be."
      >
        <Field label="Your instructions" hint={tooLong(draft.instructions)}>
          {(ids) => (
            <Textarea
              {...ids}
              value={draft.instructions}
              placeholder="We target Python 3.12. Treat a missing test for a bug fix as a finding."
              className="max-h-96 min-h-28 scrollbar-thin leading-relaxed"
              maxLength={MAX_INSTRUCTIONS}
              onChange={(e) => change({ instructions: e.target.value })}
            />
          )}
        </Field>
      </Section>

      <Section
        title="Context limits"
        description="How much code and conversation the model gets at once. Picking a model above sets these to suit it."
      >
        <Collapsible>
          <CollapsibleTrigger className="group/limits flex w-full items-center gap-1.5 rounded-md text-left font-medium outline-none focus-visible:ring-3 focus-visible:ring-ring/50">
            <ChevronRightIcon className="size-4 text-muted-foreground transition-transform duration-200 group-data-panel-open/limits:rotate-90" />
            Adjust by hand
          </CollapsibleTrigger>
          <CollapsibleContent className="h-(--collapsible-panel-height) overflow-hidden transition-[height,opacity] duration-200 ease-out data-ending-style:h-0 data-ending-style:opacity-0 data-starting-style:h-0 data-starting-style:opacity-0">
            <div className="grid gap-5 px-1 pt-5 pb-1 sm:grid-cols-2">
              {LIMIT_FIELDS.map(({ key, label, hint }) => (
                <TextField
                  key={key}
                  label={label}
                  hint={hint}
                  error={wrong[key]}
                  inputMode="numeric"
                  value={draft[key]}
                  onChange={(value) => change({ [key]: value })}
                />
              ))}
            </div>
            {model?.context_tokens ? (
              <Button
                variant="outline"
                size="sm"
                className="mt-4 mb-1 ml-1"
                onClick={() => void fit(model).catch((e: Error) => setError(e.message))}
              >
                Fit to {model.id} again
              </Button>
            ) : null}
          </CollapsibleContent>
        </Collapsible>
      </Section>

      {patch || saving !== "no" ? (
        <div
          role="status"
          data-testid="save-bar"
          className="fixed inset-x-0 bottom-5 z-10 mx-auto flex w-fit max-w-[calc(100%-2.5rem)] animate-in items-center gap-2 rounded-xl border bg-popover py-2 pr-2 pl-4 shadow-lg duration-200 fade-in-0 slide-in-from-bottom-4"
        >
          {saving === "done" && !patch ? (
            <span className="flex h-8 items-center gap-2 pr-2">
              <CheckIcon className="size-4 animate-in text-success duration-200 zoom-in-50" /> Saved
            </span>
          ) : (
            <>
              <span className="mr-4 min-w-0">
                {error ? (
                  <span className="flex items-start gap-2 text-destructive">
                    <CircleAlertIcon className="mt-0.5 size-4 shrink-0" /> {error}
                  </span>
                ) : (
                  (Object.values(wrong)[0] ?? "Unsaved changes")
                )}
              </span>
              <Button
                variant="ghost"
                disabled={saving === "busy"}
                onClick={() => {
                  setModel(null);
                  change(toDraft(saved));
                }}
              >
                Discard
              </Button>
              <Button
                disabled={saving === "busy" || Object.keys(wrong).length > 0}
                onClick={() => void save()}
              >
                {saving === "busy" ? <Spinner /> : null} Save
              </Button>
            </>
          )}
        </div>
      ) : null}
    </>
  );
}

const MAX_INSTRUCTIONS = 20_000;
const tooLong = (text: string) =>
  text.length > MAX_INSTRUCTIONS * 0.8
    ? `${text.length.toLocaleString()} of ${MAX_INSTRUCTIONS.toLocaleString()} characters`
    : undefined;

const LIMIT_FIELDS: { key: LimitKey; label: string; hint: string }[] = [
  {
    key: "max_tool_result_chars",
    label: "One tool result",
    hint: "In characters. The assistant can ask for the rest of a longer one.",
  },
  {
    key: "max_turn_tool_chars",
    label: "All tool results of an answer",
    hint: "In characters.",
  },
  {
    key: "max_history_chars",
    label: "Earlier conversation",
    hint: "In characters. The oldest tool results are shortened first.",
  },
  {
    key: "max_tool_turns",
    label: "Rounds of tool use per answer",
    hint: "After these, the assistant answers with what it has.",
  },
];
