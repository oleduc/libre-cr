import { Fragment, type ReactNode, useEffect, useState } from "react";
import { CircleAlertIcon, PlugIcon, SearchIcon, SettingsIcon } from "lucide-react";

import { Callout } from "@/components/Callout";
import { IconButton } from "@/components/IconButton";
import { Button } from "@/components/ui/button";
import { InputGroup, InputGroupAddon, InputGroupInput } from "@/components/ui/input-group";
import { Spinner } from "@/components/ui/spinner";
import { TooltipProvider } from "@/components/ui/tooltip";
import type { DaemonClient } from "../../utils/daemon/client";
import type { SessionSummary } from "../../utils/daemon/frames";
import { useDaemon } from "../../utils/daemon/use-daemon";
import { openSettings } from "../../utils/open-settings";
import { Prose, StatusDot } from "./fields";
import { DOTS, STATUS } from "./status";
import { usePage } from "./usePage";

export function Popup() {
  usePage();
  const [daemon] = useDaemon();
  return (
    <TooltipProvider>
      <div className="flex w-90 flex-col bg-background text-sm text-foreground">
        <header className="flex h-12 items-center gap-2 border-b pr-2 pl-4">
          <h1 className="font-semibold">Libre CR</h1>
          <span
            data-testid="popup-status"
            className="mr-auto flex items-center gap-1.5 text-xs text-muted-foreground"
          >
            <StatusDot state={DOTS[daemon.status]} /> {STATUS[daemon.status]}
          </span>
          <IconButton label="Settings" onClick={leaveFor(openSettings)}>
            <SettingsIcon />
          </IconButton>
        </header>
        {daemon.status === "loading" ? (
          <div className="grid h-32 place-items-center text-muted-foreground">
            <Spinner />
          </div>
        ) : null}
        {daemon.status === "not_paired" ? (
          <div className="flex animate-in flex-col items-center gap-2 px-6 py-8 text-center duration-300 fade-in-0">
            <span className="mb-1 grid size-10 place-items-center rounded-xl bg-muted text-muted-foreground">
              <PlugIcon className="size-5" aria-hidden />
            </span>
            <p className="font-medium">Pair with your daemon</p>
            <p className="text-[0.8125rem] leading-relaxed text-balance text-muted-foreground">
              Libre CR answers from a daemon on this computer, next to your code.
            </p>
            <Button className="mt-2" onClick={leaveFor(openSettings)}>
              Set up
            </Button>
          </div>
        ) : null}
        {daemon.status === "problem" ? (
          <div className="p-3">
            <Callout
              icon={<CircleAlertIcon />}
              className="border-destructive/40 text-destructive"
              data-testid="popup-problem"
            >
              <Prose text={daemon.message} />
            </Callout>
          </div>
        ) : null}
        {daemon.status === "connected" ? <Conversations client={daemon.client} /> : null}
      </div>
    </TooltipProvider>
  );
}

/** The popup doesn't close by itself when its own script opens a tab. */
const leaveFor = (open: () => void) => () => {
  open();
  window.close();
};

interface Hit {
  message_id: string;
  pr_url: string;
  snippet: string;
}

function Conversations({ client }: { client: DaemonClient }) {
  const [recent, setRecent] = useState<SessionSummary[] | null>(null);
  const [query, setQuery] = useState("");
  /** What was found, and for what. */
  const [found, setFound] = useState<{ query: string; hits: Hit[] } | null>(null);
  const [error, setError] = useState<string | null>(null);

  useEffect(() => {
    client.listSessions(6).then(
      (r) => setRecent(r.sessions),
      (e: Error) => setError(e.message),
    );
  }, [client]);

  const q = query.trim();
  useEffect(() => {
    if (!q) return;
    let stale = false;
    const timer = setTimeout(() => {
      client.search(q, 20).then(
        (r) => {
          if (stale) return;
          setError(null);
          setFound({ query: q, hits: r.results });
        },
        (e: Error) => !stale && setError(e.message),
      );
    }, 150);
    return () => {
      stale = true;
      clearTimeout(timer);
    };
  }, [q, client]);

  return (
    <>
      <div className="p-3 pb-1">
        <InputGroup>
          <InputGroupAddon>
            <SearchIcon />
          </InputGroupAddon>
          <InputGroupInput
            autoFocus
            type="search"
            className="text-sm"
            aria-label="Search conversations"
            placeholder="Search your conversations and notes"
            data-testid="popup-search"
            value={query}
            onChange={(e) => setQuery(e.target.value)}
          />
        </InputGroup>
      </div>
      {error ? <Hint>{error}</Hint> : null}
      {!q ? (
        recent === null ? null : recent.length === 0 ? (
          <Hint>Open a pull request on GitHub and click the CR button to start.</Hint>
        ) : (
          <List label="Recent">
            {recent.map((s) => (
              <PrLink key={s.session_id} url={s.pr_url}>
                {s.pr_data?.title}
              </PrLink>
            ))}
          </List>
        )
      ) : found && found.hits.length > 0 ? (
        <List label="Results" data-testid="popup-search-results">
          {found.hits.map((h) => (
            <PrLink key={h.message_id} url={h.pr_url}>
              <span data-testid="popup-snippet">{renderSnippet(h.snippet)}</span>
            </PrLink>
          ))}
        </List>
      ) : found?.query === q ? (
        <Hint>Nothing about “{q}”.</Hint>
      ) : null}
    </>
  );
}

function Hint({ children }: { children: ReactNode }) {
  return (
    <p className="px-6 py-6 text-center text-[0.8125rem] text-balance text-muted-foreground">
      {children}
    </p>
  );
}

function List({
  label,
  children,
  ...props
}: {
  label: string;
  children: ReactNode;
  "data-testid"?: string;
}) {
  return (
    <section className="animate-in px-2 pb-2 duration-200 fade-in-0" {...props}>
      <h2 className="px-2 pt-2 pb-1 text-xs font-medium text-muted-foreground">{label}</h2>
      <ul className="max-h-96 scrollbar-thin overflow-y-auto">{children}</ul>
    </section>
  );
}

function PrLink({ url, children }: { url: string; children?: ReactNode }) {
  const [, repo, number] = /github\.com\/([^/]+\/[^/]+)\/pull\/(\d+)/.exec(url) ?? [];
  return (
    <li>
      <a
        href={url}
        target="_blank"
        rel="noreferrer"
        className="block rounded-lg px-2 py-1.5 transition-colors duration-150 outline-none hover:bg-muted focus-visible:ring-3 focus-visible:ring-ring/50"
      >
        {children ? <span className="line-clamp-2">{children}</span> : null}
        <span className="block truncate text-xs text-muted-foreground">
          {repo ? `${repo} #${number}` : url}
        </span>
      </a>
    </li>
  );
}

// SQLite's `snippet(turns_fts, -1, '[', ']', '…', 12)` wraps matched terms in
// `[` / `]` brackets (see `Store::search_global`). Render the snippet as
// React children — text is escaped by default — and replace the bracketed
// runs with `<mark>` elements for visual highlight. No HTML is ever parsed
// from the daemon-controlled string.
const MARK_REGEX = /\[([^\]]+)\]/g;

export function renderSnippet(snippet: string): ReactNode {
  const matches = Array.from(snippet.matchAll(MARK_REGEX));
  if (matches.length === 0) {
    // No markers — return the raw string so the caller can render it as a
    // plain text node (React escapes it automatically).
    return snippet;
  }
  const nodes: ReactNode[] = [];
  let last = 0;
  matches.forEach((m, i) => {
    const start = m.index ?? 0;
    if (start > last) {
      nodes.push(<Fragment key={`t${i}`}>{snippet.slice(last, start)}</Fragment>);
    }
    nodes.push(
      <mark key={`m${i}`} className="rounded-sm bg-attention/25 text-inherit">
        {m[1]}
      </mark>,
    );
    last = start + m[0].length;
  });
  if (last < snippet.length) {
    nodes.push(<Fragment key={`t-end`}>{snippet.slice(last)}</Fragment>);
  }
  return nodes;
}
