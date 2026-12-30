// Export dialog per `07-conversation-and-notes.md` § Export. The reviewer
// picks a content scope (notes / notes+context / full transcript) and a
// format (Markdown / GitHub structured), then either copies a Markdown
// rendering to the clipboard or sees the structured JSON for manual paste.

import { type ReactNode, useState } from "react";
import { CheckIcon, CircleAlertIcon, CopyIcon } from "lucide-react";

import { IconButton } from "@/components/IconButton";
import { Button } from "@/components/ui/button";
import { Checkbox } from "@/components/ui/checkbox";
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogTitle,
} from "@/components/ui/dialog";
import { NativeSelect, NativeSelectOption } from "@/components/ui/native-select";
import { RadioGroup, RadioGroupItem } from "@/components/ui/radio-group";
import { Spinner } from "@/components/ui/spinner";
import { copyToClipboard } from "../utils/clipboard";
import type { DaemonClient } from "../utils/daemon/client";
import { Callout } from "./Callout";

export type ExportContent = "notes_only" | "notes_plus_context" | "full_transcript";
export type ExportFormatChoice = "markdown" | "github_review";
export type SeverityMin = "any" | "info" | "suggestion" | "warning" | "critical";

export interface ExportDialogProps {
  client: DaemonClient;
  sessionId: string;
  open: boolean;
  onOpenChange: (open: boolean) => void;
}

interface ExportResponseShape {
  content: string;
  structure?: {
    body: string;
    event: string;
    comments: Array<{ path: string; line?: number; body: string }>;
  };
}

export function buildExportBody(
  content: ExportContent,
  format: ExportFormatChoice,
  severityMin: SeverityMin,
  includeToolIo = false,
): Record<string, unknown> {
  return {
    format: format === "markdown" ? "markdown" : "github_review",
    filter: {
      include_thinking: content !== "notes_only",
      severity_min: severityMin === "any" ? null : severityMin,
      // Debug log: every tool call's input and result. Only meaningful with
      // context, and only the markdown export renders it — a GitHub review
      // must not silently drop a requested log.
      include_tool_io: includeToolIo && content !== "notes_only" && format === "markdown",
    },
  };
}

export function ExportDialog({ client, sessionId, open, onOpenChange }: ExportDialogProps) {
  return (
    // Not fully modal: that would lock the scrolling of GitHub's page and hide
    // it from screen readers. Focus stays inside.
    <Dialog open={open} onOpenChange={onOpenChange} modal="trap-focus">
      <DialogContent
        data-testid="export-dialog"
        className="max-h-[85vh] scrollbar-thin overflow-y-auto duration-200 sm:max-w-md"
      >
        <ExportForm client={client} sessionId={sessionId} />
      </DialogContent>
    </Dialog>
  );
}

function ExportForm({ client, sessionId }: Pick<ExportDialogProps, "client" | "sessionId">) {
  const [content, setContent] = useState<ExportContent>("notes_only");
  const [includeToolIo, setIncludeToolIo] = useState(false);
  const [format, setFormat] = useState<ExportFormatChoice>("markdown");
  const [severityMin, setSeverityMin] = useState<SeverityMin>("any");
  const [busy, setBusy] = useState(false);
  const [result, setResult] = useState<ExportResponseShape | null>(null);
  const [toast, setToast] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);

  const onExport = async () => {
    if (busy) return;
    setBusy(true);
    setError(null);
    setToast(null);
    setResult(null);
    try {
      const body = buildExportBody(content, format, severityMin, includeToolIo);
      const r = (await client.exportSession(sessionId, body)) as ExportResponseShape;
      setResult(r);
      if (format === "markdown") {
        const ok = await copyToClipboard(r.content);
        setToast(ok ? "Copied to clipboard" : "Generated. Copy it from the preview.");
      } else {
        setToast("Generated. Copy what you need below.");
      }
    } catch (e) {
      setError((e as Error).message);
    } finally {
      setBusy(false);
    }
  };

  return (
    <>
      <DialogHeader>
        <DialogTitle>Export review draft</DialogTitle>
        <DialogDescription>Your notes, ready to paste into a review.</DialogDescription>
      </DialogHeader>
      <Choice
        label="Content"
        value={content}
        onChange={setContent}
        options={{
          notes_only: "Notes only (clean)",
          notes_plus_context: "Notes + investigation context",
          full_transcript: "Full transcript (for personal reference)",
        }}
      >
        <label className="flex items-center gap-2 text-muted-foreground has-data-disabled:opacity-50">
          <Checkbox
            data-testid="include-tool-io"
            checked={includeToolIo}
            disabled={content === "notes_only" || format === "github_review"}
            onCheckedChange={setIncludeToolIo}
          />
          Include every tool call, input and result (for debugging)
        </label>
      </Choice>
      <Choice
        label="Format"
        value={format}
        onChange={setFormat}
        options={{
          markdown: "Markdown (clipboard)",
          github_review: "GitHub review (structured)",
        }}
      />
      <label className="flex items-center justify-between gap-2">
        <span className="font-medium">Minimum severity</span>
        <NativeSelect
          size="sm"
          value={severityMin}
          onChange={(e) => setSeverityMin(e.target.value as SeverityMin)}
          data-testid="severity-min"
        >
          <NativeSelectOption value="any">Any</NativeSelectOption>
          <NativeSelectOption value="info">Info</NativeSelectOption>
          <NativeSelectOption value="suggestion">Suggestion</NativeSelectOption>
          <NativeSelectOption value="warning">Warning</NativeSelectOption>
          <NativeSelectOption value="critical">Critical</NativeSelectOption>
        </NativeSelect>
      </label>
      {error ? (
        <Callout icon={<CircleAlertIcon />} className="border-destructive/40 text-destructive">
          {error}
        </Callout>
      ) : null}
      {toast ? (
        <Callout icon={<CheckIcon />} data-testid="export-toast">
          {toast}
        </Callout>
      ) : null}
      {result ? (
        <div
          className="flex min-w-0 animate-in flex-col gap-2 text-[0.8125rem] duration-300 fade-in-0"
          data-testid="export-preview"
        >
          {result.structure ? (
            <>
              <p>
                <span className="font-medium">Event:</span> {result.structure.event}
              </p>
              <Preview>{result.structure.body}</Preview>
              {result.structure.comments.length > 0 ? (
                <>
                  <p className="font-medium">
                    Inline comments ({result.structure.comments.length})
                  </p>
                  <ul className="flex flex-col gap-1.5">
                    {result.structure.comments.map((c, i) => (
                      <li key={i} className="flex items-start gap-2 rounded-lg border py-1 pr-1 pl-3">
                        <div className="min-w-0 flex-1 py-1 wrap-break-word">
                          <code className="font-mono text-xs text-muted-foreground">
                            {c.path}
                            {c.line ? `:${c.line}` : ""}
                          </code>
                          <p>{c.body}</p>
                        </div>
                        <IconButton label="Copy" onClick={() => void copyToClipboard(c.body)}>
                          <CopyIcon />
                        </IconButton>
                      </li>
                    ))}
                  </ul>
                </>
              ) : null}
            </>
          ) : (
            <Preview>{result.content}</Preview>
          )}
        </div>
      ) : null}
      <DialogFooter showCloseButton>
        <Button onClick={() => void onExport()} disabled={busy} data-testid="export-go">
          {busy ? <Spinner /> : null} Export
        </Button>
      </DialogFooter>
    </>
  );
}

function Preview({ children }: { children: string }) {
  return (
    <pre className="max-h-60 scrollbar-thin overflow-auto rounded-lg border bg-muted px-3 py-2 font-mono text-xs leading-relaxed whitespace-pre-wrap wrap-anywhere">
      {children}
    </pre>
  );
}

function Choice<T extends string>({
  label,
  value,
  onChange,
  options,
  children,
}: {
  label: string;
  value: T;
  onChange: (value: T) => void;
  options: Record<T, string>;
  children?: ReactNode;
}) {
  return (
    <div className="flex flex-col gap-2">
      <span className="font-medium">{label}</span>
      <RadioGroup aria-label={label} value={value} onValueChange={(v) => onChange(v as T)}>
        {(Object.entries(options) as [T, string][]).map(([option, text]) => (
          <label key={option} className="flex items-center gap-2">
            <RadioGroupItem value={option} />
            {text}
          </label>
        ))}
      </RadioGroup>
      {children}
    </div>
  );
}
