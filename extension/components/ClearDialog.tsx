import { useState } from "react";
import { CircleAlertIcon } from "lucide-react";

import { Button } from "@/components/ui/button";
import {
  Dialog,
  DialogClose,
  DialogContent,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogTitle,
} from "@/components/ui/dialog";
import { Spinner } from "@/components/ui/spinner";
import { Callout } from "./Callout";

export interface ClearDialogProps {
  open: boolean;
  onOpenChange: (open: boolean) => void;
  /** How many notes stay. */
  notes: number;
  onClear: () => Promise<void>;
}

/** Asks before the conversation goes. */
export function ClearDialog({ open, onOpenChange, ...form }: ClearDialogProps) {
  return (
    // Not fully modal, like the export: GitHub's page keeps its scrolling.
    <Dialog open={open} onOpenChange={onOpenChange} modal="trap-focus">
      <DialogContent
        role="alertdialog"
        data-testid="clear-dialog"
        showCloseButton={false}
        className="duration-200"
      >
        <ClearForm {...form} onDone={() => onOpenChange(false)} />
      </DialogContent>
    </Dialog>
  );
}

function ClearForm({
  notes,
  onClear,
  onDone,
}: Pick<ClearDialogProps, "notes" | "onClear"> & { onDone: () => void }) {
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const clear = async () => {
    setBusy(true);
    setError(null);
    try {
      await onClear();
      onDone();
    } catch (e) {
      setError((e as Error).message);
      setBusy(false);
    }
  };
  return (
    <>
      <DialogHeader>
        <DialogTitle>Clear this conversation?</DialogTitle>
        <DialogDescription className="leading-relaxed">
          Its messages are deleted for good, and the assistant starts over without them.
          {notes > 0 ? ` Your ${notes === 1 ? "note stays" : `${notes} notes stay`}.` : null}
        </DialogDescription>
      </DialogHeader>
      {error ? (
        <Callout icon={<CircleAlertIcon />} className="border-destructive/40 text-destructive">
          {error}
        </Callout>
      ) : null}
      <DialogFooter>
        <DialogClose render={<Button variant="outline" />}>Cancel</DialogClose>
        <Button
          variant="destructive"
          disabled={busy}
          data-testid="confirm-clear"
          onClick={() => void clear()}
        >
          {busy ? <Spinner /> : null} Clear conversation
        </Button>
      </DialogFooter>
    </>
  );
}
