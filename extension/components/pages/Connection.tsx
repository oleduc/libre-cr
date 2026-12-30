import { type FormEvent, useEffect, useRef, useState } from "react";
import { CircleAlertIcon } from "lucide-react";

import { Callout } from "@/components/Callout";
import { Button } from "@/components/ui/button";
import { Spinner } from "@/components/ui/spinner";
import {
  getExtensionOrigin,
  pairWithDaemon,
  parsePairDeepLink,
  unpairFromDaemon,
} from "../../utils/daemon/pairing";
import { getDaemonAuth } from "../../utils/daemon/storage";
import type { Daemon } from "../../utils/daemon/use-daemon";
import { Prose, Section, StatusDot, TextField } from "./fields";

export function Connection({
  daemon,
  refresh,
}: {
  daemon: Daemon;
  refresh: () => Promise<void>;
}) {
  const [retrying, setRetrying] = useState(false);
  const retry = async () => {
    setRetrying(true);
    await refresh();
    setRetrying(false);
  };
  const paired = daemon.status === "connected" || daemon.status === "problem";
  return (
    <Section
      title="Connection"
      description="The assistant runs in a daemon on this computer, next to your code."
    >
      {daemon.status === "loading" ? (
        <p className="flex items-center gap-2 text-muted-foreground">
          <Spinner /> Looking for the daemon…
        </p>
      ) : null}
      {paired ? (
        <div className="flex items-center gap-3">
          <StatusDot state={daemon.status === "connected" ? "ok" : "bad"} />
          <div className="min-w-0 flex-1">
            <p className="font-medium" data-testid="daemon-status">
              {daemon.status === "connected" ? "Connected" : "Not connected"}
            </p>
            <p className="truncate text-[0.8125rem] text-muted-foreground">
              <span className="font-mono text-xs">{daemon.endpoint}</span>
              {daemon.status === "connected" ? ` · version ${daemon.version}` : null}
            </p>
          </div>
          <Button
            variant="ghost"
            className="text-muted-foreground"
            onClick={() => void unpairFromDaemon().then(refresh)}
          >
            Unpair
          </Button>
        </div>
      ) : null}
      {daemon.status === "problem" ? (
        <Callout
          icon={<CircleAlertIcon />}
          className="border-destructive/40 text-destructive"
          data-testid="daemon-problem"
        >
          <p>
            <Prose text={daemon.message} />
          </p>
          {daemon.rejected ? null : (
            <Button
              variant="outline"
              size="sm"
              className="mt-2 text-foreground"
              disabled={retrying}
              onClick={() => void retry()}
            >
              {retrying ? <Spinner /> : null} Try again
            </Button>
          )}
        </Callout>
      ) : null}
      {daemon.status === "not_paired" || (daemon.status === "problem" && daemon.rejected) ? (
        <PairForm
          endpoint={daemon.status === "problem" ? daemon.endpoint : undefined}
          onPaired={refresh}
        />
      ) : null}
    </Section>
  );
}

function PairForm({ endpoint: known, onPaired }: { endpoint?: string; onPaired: () => Promise<void> }) {
  const [endpoint, setEndpoint] = useState(known ?? "http://127.0.0.1:8765");
  const [code, setCode] = useState("");
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const linkRead = useRef(false);

  const pair = async (endpoint: string, code: string) => {
    setBusy(true);
    setError(null);
    try {
      await pairWithDaemon({
        endpoint: endpoint.trim(),
        code: code.trim(),
        extensionOrigin: getExtensionOrigin(),
      });
      await onPaired();
    } catch (e) {
      setError(pairingProblem(e));
      setBusy(false);
    }
  };

  // A link can fill in the form, and send it: see `parsePairDeepLink`.
  useEffect(() => {
    if (linkRead.current) return;
    linkRead.current = true;
    const link = parsePairDeepLink(window.location.hash);
    if (!link) return;
    if (link.endpoint) setEndpoint(link.endpoint);
    if (link.code) setCode(link.code);
    void getDaemonAuth().then((auth) => {
      if (link.auto && link.endpoint && link.code && !auth) void pair(link.endpoint, link.code);
    });
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);

  const onSubmit = (e: FormEvent) => {
    e.preventDefault();
    void pair(endpoint, code);
  };
  return (
    <form onSubmit={onSubmit} className="flex flex-col gap-4">
      <p className="leading-relaxed text-muted-foreground">
        Run{" "}
        <code className="rounded-md bg-muted px-1.5 py-0.5 font-mono text-xs text-foreground">
          libre-cr pair
        </code>{" "}
        in a terminal, then enter what it prints.
      </p>
      <div className="grid gap-4 sm:grid-cols-2">
        <TextField label="Endpoint" className="font-mono" value={endpoint} onChange={setEndpoint} />
        <TextField label="Pairing code" className="font-mono" value={code} onChange={setCode} />
      </div>
      {error ? (
        <Callout
          icon={<CircleAlertIcon />}
          className="border-destructive/40 text-destructive"
          data-testid="pair-error"
        >
          <Prose text={error} />
        </Callout>
      ) : null}
      <Button type="submit" className="w-fit" disabled={busy || !code.trim() || !endpoint.trim()}>
        {busy ? <Spinner /> : null} Pair
      </Button>
    </form>
  );
}

function pairingProblem(e: unknown): string {
  const { status, message } = e as { status?: number; message: string };
  if (status === 401) {
    return "That code is wrong, already used or expired. Run `libre-cr pair` again for a new one.";
  }
  if (status === 429) return "Too many wrong codes. Wait a minute, then try a new one.";
  if (status === 0) {
    return "Nothing answers at that endpoint. Start the daemon with `libre-cr start`.";
  }
  return message;
}
