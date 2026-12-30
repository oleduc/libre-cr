// Guided tour of the assistant's highlights: one step at a time, driven by
// the reviewer. Shows the step's title (the highlight label) and the model's
// explanation (`detail`) so the diff can be followed without the transcript.

import { ArrowDownIcon, ChevronLeftIcon, ChevronRightIcon, XIcon } from "lucide-react";
import { cn } from "cn";

import { Button } from "@/components/ui/button";
import type { PresentationStep } from "../utils/chat";
import { Markdown } from "./Markdown";

export interface TourWidgetProps {
  steps: PresentationStep[];
  index: number;
  onStep: (index: number) => void;
  onShowAll: () => void;
  onClose: () => void;
  /** Opened by the assistant's own presentation calls: show a single
   *  "Scroll to first highlight" action and scroll nothing until it is clicked. */
  armed?: boolean;
  onStart?: () => void;
}

function stepTitle(step: PresentationStep, i: number): string {
  const label = step.input.label;
  if (typeof label === "string" && label.trim()) return label;
  const file = typeof step.input.file === "string" ? step.input.file.split("/").pop() : "";
  return `${step.tool} ${file}`.trim() || `Step ${i + 1}`;
}

export function TourWidget({
  steps,
  index,
  onStep,
  onShowAll,
  onClose,
  armed = false,
  onStart,
}: TourWidgetProps) {
  const step = steps[index];
  if (!armed && !step) return null;
  const count = (
    <span className="px-1 text-[0.8125rem] text-muted-foreground tabular-nums" data-testid="tour-count">
      {armed ? `${steps.length} highlight${steps.length === 1 ? "" : "s"}` : `${index + 1} / ${steps.length}`}
    </span>
  );
  const close = (
    <Button variant="ghost" size="icon-sm" onClick={onClose} aria-label="Close tour">
      <XIcon />
    </Button>
  );
  return (
    <div
      role="dialog"
      aria-label="Highlight tour"
      data-testid="tour"
      className={cn(
        // Centred on the page, not on the window: a docked panel takes its share.
        "fixed bottom-6 left-[calc((100vw-var(--libre-cr-dock-width,0px))/2)] max-w-[calc(100vw-var(--libre-cr-dock-width,0px)-48px)] -translate-x-1/2",
        "animate-in rounded-xl border bg-popover text-popover-foreground shadow-xl duration-300 ease-out fade-in-0 slide-in-from-bottom-4",
        armed ? "p-1.5" : "w-160 p-2",
      )}
    >
      <div className="flex items-center gap-1.5">
        {armed ? (
          <>
            <Button onClick={onStart} data-testid="tour-start">
              <ArrowDownIcon /> Scroll to first highlight
            </Button>
            {count}
            {close}
          </>
        ) : (
          <>
            <Button
              variant="outline"
              disabled={index <= 0}
              onClick={() => onStep(index - 1)}
              aria-label="Previous step"
            >
              <ChevronLeftIcon /> Prev
            </Button>
            {count}
            <Button
              disabled={index >= steps.length - 1}
              onClick={() => onStep(index + 1)}
              aria-label="Next step"
            >
              Next <ChevronRightIcon />
            </Button>
            <Button
              variant="ghost"
              className="ml-auto"
              onClick={onShowAll}
              title="Lay every highlight down at once"
            >
              Show all
            </Button>
            {close}
          </>
        )}
      </div>
      {!armed && step ? <Step key={index} step={step} index={index} /> : null}
    </div>
  );
}

function Step({ step, index }: { step: PresentationStep; index: number }) {
  const detail = typeof step.input.detail === "string" ? step.input.detail : "";
  const file = typeof step.input.file === "string" ? step.input.file : "";
  const line = step.input.start_line ?? step.input.line;
  return (
    <div className="flex max-h-[40vh] scrollbar-thin animate-in flex-col gap-1 overflow-y-auto px-2 pt-3 pb-2 duration-300 fade-in-0">
      <p className="font-medium">{stepTitle(step, index)}</p>
      {file ? (
        <p className="font-mono text-xs wrap-anywhere text-muted-foreground">
          {file}
          {typeof line === "number" ? `:${line}` : ""}
        </p>
      ) : null}
      {detail ? (
        <div className="pt-1" data-testid="tour-detail">
          <Markdown text={detail} />
        </div>
      ) : null}
    </div>
  );
}
