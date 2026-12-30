import { ChevronRightIcon, TriangleAlertIcon } from "lucide-react";
import { cn } from "cn";

import {
  Collapsible,
  CollapsibleContent,
  CollapsibleTrigger,
} from "@/components/ui/collapsible";
import { Marker, MarkerContent } from "@/components/ui/marker";
import type { LiveToolPart } from "../utils/chat";
import { toolLabel } from "../utils/tool-labels";

const panel =
  "h-(--collapsible-panel-height) overflow-hidden transition-[height,opacity] duration-200 ease-out data-ending-style:h-0 data-ending-style:opacity-0 data-starting-style:h-0 data-starting-style:opacity-0";
const trigger =
  "group/trigger flex max-w-full items-center gap-1.5 rounded-md text-left outline-none focus-visible:ring-2 focus-visible:ring-ring";
const chevron =
  "size-3.5 shrink-0 transition-transform duration-200 group-data-panel-open/trigger:rotate-90";

/** What the assistant is doing right now. */
export function Working({ label = "Thinking", subject }: { label?: string; subject?: string }) {
  return (
    <span
      // A new key for each step, so that each one fades in.
      key={`${label} ${subject}`}
      data-testid="working"
      className="block min-w-0 animate-in truncate duration-300 fade-in-0 slide-in-from-bottom-1"
    >
      <span className="shimmer">
        {label}
        {subject ? (
          <>
            {" "}
            <code className="font-mono text-[0.9em]">{subject}</code>
          </>
        ) : null}
        …
      </span>
    </span>
  );
}

/** Tool calls made in a row. `working` while the answer waits on them: one line
 *  that says what is going on. After that, a summary to open. */
export function ToolActivity({ calls, working }: { calls: LiveToolPart[]; working: boolean }) {
  // Calls take no time next to the model, so the last one stays up until
  // something else comes.
  const current = calls.findLast((c) => c.status === "running") ?? calls.at(-1)!;
  const { subject, ...label } = toolLabel(current);
  const only = calls.length === 1 ? toolLabel(calls[0]!) : null;
  return (
    <Collapsible>
      <Marker className="text-[0.8125rem]">
        <CollapsibleTrigger className={cn(trigger, "hover:text-foreground")} data-testid="tools">
          <MarkerContent className="truncate">
            {working ? (
              <Working
                label={current.status === "running" ? label.running : label.done}
                subject={subject}
              />
            ) : only ? (
              <CallLabel done={only.done} subject={only.subject} />
            ) : (
              `Used ${calls.length} tools`
            )}
          </MarkerContent>
          <ChevronRightIcon className={chevron} aria-hidden />
        </CollapsibleTrigger>
      </Marker>
      <CollapsibleContent className={panel}>
        <ul className="mt-1.5 ml-1.5 flex flex-col gap-1 border-l pl-3 text-[0.8125rem] text-muted-foreground">
          {calls.map((c) => (
            <Call key={c.call_id} call={c} />
          ))}
        </ul>
      </CollapsibleContent>
    </Collapsible>
  );
}

function CallLabel({ done, subject }: { done: string; subject?: string }) {
  return (
    <>
      {done}
      {subject ? <code className="ml-1 font-mono text-[0.9em]">{subject}</code> : null}
    </>
  );
}

function Call({ call }: { call: LiveToolPart }) {
  const { done, running, subject } = toolLabel(call);
  return (
    <li>
      <Collapsible>
        <CollapsibleTrigger className={cn(trigger, "hover:text-foreground")}>
          <span className="truncate">
            <CallLabel done={call.status === "running" ? running : done} subject={subject} />
          </span>
          {call.status === "error" ? (
            <span className="shrink-0 text-destructive">failed</span>
          ) : null}
          {call.truncated_from !== undefined ? (
            <TriangleAlertIcon className="size-3.5 shrink-0 text-attention" aria-label="shortened" />
          ) : null}
          <ChevronRightIcon className={chevron} aria-hidden />
        </CollapsibleTrigger>
        <CollapsibleContent className={panel}>
          <div className="flex flex-col gap-1.5 py-1.5">
            {call.truncated_from !== undefined ? (
              <p className="text-attention">
                truncated from {call.truncated_from.toLocaleString()} chars
              </p>
            ) : null}
            <Raw label={call.name}>{JSON.stringify(call.input, null, 2)}</Raw>
            {call.preview ? <Raw label="result">{call.preview}</Raw> : null}
          </div>
        </CollapsibleContent>
      </Collapsible>
    </li>
  );
}

function Raw({ label, children }: { label: string; children: string }) {
  return (
    <figure className="overflow-hidden rounded-lg border">
      <figcaption className="border-b bg-muted px-2 py-1 font-mono text-xs">{label}</figcaption>
      <pre className="max-h-40 scrollbar-thin overflow-auto px-2 py-1.5 font-mono text-xs leading-relaxed whitespace-pre-wrap wrap-anywhere text-foreground">
        {children}
      </pre>
    </figure>
  );
}
