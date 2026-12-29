// Top-level React component mounted into the Shadow DOM.

import { type ReactNode, useCallback, useEffect, useRef, useState } from "react";
import { CircleAlertIcon, PlugIcon } from "lucide-react";
import { cn } from "cn";

import { Button } from "@/components/ui/button";
import { Spinner } from "@/components/ui/spinner";
import { TooltipProvider } from "@/components/ui/tooltip";
import { type Message, fromHistory } from "../utils/chat";
import { DaemonClient, DaemonError } from "../utils/daemon/client";
import { protocolProblem } from "../utils/daemon/protocol";
import { daemonFetch } from "../utils/daemon/proxy";
import { getDaemonAuth, getKey } from "../utils/daemon/storage";
import { type ScrapeOutput, fetchComments, fetchPage, scrapePr } from "../utils/github/scrape";
import type { Selection } from "../utils/selection";
import { type Theme, currentTheme, watchTheme } from "../utils/theme";
import { ChatPanel } from "./ChatPanel";
import { PortalContainer } from "./portal";
import { SelectionLayer } from "./SelectionLayer";
import { Shell, TitleBar } from "./Shell";

/** Whether two selections name the same thing, so re-emitting one is not a
 *  state change. Compared by value: the watcher builds a fresh object each
 *  time it reads the URL hash. */
function sameSelection(a: Selection | null, b: Selection | null): boolean {
  if (a === b) return true;
  if (!a || !b) return false;
  return JSON.stringify(a) === JSON.stringify(b);
}

interface AppState {
  status: "loading" | "not_paired" | "preparing" | "ready" | "error";
  sessionId?: string;
  message?: string;
  warnings: string[];
  prDiffChanged?: boolean;
  /** Why the worktree is not ready: a first clone, or an update to newer
   *  commits. The wait is the same; what the reviewer should expect is not. */
  pendingAction?: string | null;
  headSha?: string | null;
}

export interface ContentAppProps {
  prUrl: string;
  /** The tab loaded another page first and moved to this PR without a reload.
   *  The document can still hold the other page's data, so ask the server. */
  movedHere?: boolean;
}

export function ContentApp({ prUrl, movedHere = false }: ContentAppProps) {
  const [client, setClient] = useState<DaemonClient | null>(null);
  const [state, setState] = useState<AppState>({ status: "loading", warnings: [] });
  // null = undecided: the panel opens itself only when the PR has history
  // (or something needs attention); a fresh PR stays closed behind the CR
  // button. An explicit user toggle always wins.
  const [open, setOpen] = useState<boolean | null>(null);
  const [history, setHistory] = useState<Message[] | null>(null);
  const [selection, setSelection] = useState<Selection | null>(null);
  const [prSlug, setPrSlug] = useState("");
  /** Set while this page's scrape still lacks the review comments. */
  const needsComments = useRef<ScrapeOutput["data"] | null>(null);

  // The setup run: scrape the page, upsert the session, make sure the checkout
  // is ready. Mount does it once; "Re-scan page" does it again, because the
  // page it reads is not always finished when the panel loads — a scrape that
  // ran early (or on a view whose markup we do not read yet) leaves the
  // session with no base branch, and until now the only way to try again was
  // reloading the tab and losing the conversation.
  const runSetup = useCallback(
    async (isCancelled: () => boolean) => {
      const auth = await getDaemonAuth();
      if (isCancelled()) return;
      if (!auth) {
        setState({ status: "not_paired", warnings: [] });
        return;
      }
      const c = new DaemonClient(
        { endpoint: auth.endpoint, token: auth.token },
        { fetch: daemonFetch() },
      );
      setClient(c);
      const page = movedHere ? await fetchPage() : document;
      if (isCancelled()) return;
      if (!page) {
        setState({
          status: "error",
          message: "Could not read this PR's page. Reload the tab.",
          warnings: [],
        });
        return;
      }
      const scrape = scrapePr(page);
      needsComments.current = scrape.commentsElsewhere ? scrape.data : null;
      if (scrape.data.owner && scrape.data.repo && scrape.data.number) {
        setPrSlug(`${scrape.data.owner}/${scrape.data.repo}#${scrape.data.number}`);
      }
      const loadHistory = async (sessionId: string) => {
        try {
          const detail = await c.getSession(sessionId);
          if (!isCancelled()) setHistory(fromHistory(detail.messages));
        } catch {
          if (!isCancelled()) setHistory([]);
        }
      };
      try {
        const problem = protocolProblem(await c.getHealth());
        if (isCancelled()) return;
        if (problem) {
          setState({ status: "error", message: problem, warnings: [] });
          return;
        }
        const sess = await c.createOrUpdateSession(prUrl, scrape.data);
        if (isCancelled()) return;
        void loadHistory(sess.session_id);
        if (sess.worktree_ready) {
          setState({
            status: "ready",
            sessionId: sess.session_id,
            warnings: scrape.warnings,
            prDiffChanged: sess.pr_diff_changed,
            headSha: sess.head_sha,
          });
        } else {
          setState({
            status: "preparing",
            sessionId: sess.session_id,
            warnings: scrape.warnings,
            prDiffChanged: sess.pr_diff_changed,
            headSha: sess.head_sha,
            pendingAction: sess.pending_action,
          });
          await pollUntilReady(c, sess.session_id, (error) => {
            if (isCancelled()) return;
            setState((s) =>
              error === null
                ? { ...s, status: "ready" }
                : { ...s, status: "error", message: `Could not prepare the repo: ${error}` },
            );
          });
        }
      } catch (e) {
        const err = e as DaemonError;
        setState({
          status: "error",
          message:
            err.category === "transport"
              ? "The daemon does not answer. Start it with `libre-cr start`, then try again."
              : `${err.category}: ${err.message}`,
          warnings: scrape.warnings,
        });
      }
    },
    [prUrl, movedHere],
  );

  useEffect(() => {
    let cancelled = false;
    void runSetup(() => cancelled);
    return () => {
      cancelled = true;
    };
  }, [runSetup]);

  // What the page is telling us about itself, so a re-scan can be judged
  // rather than guessed at. The base branch is the field the daemon needs to
  // compute a diff at all.
  const [rescanning, setRescanning] = useState(false);
  const onRescan = useCallback(async () => {
    setRescanning(true);
    try {
      await runSetup(() => false);
    } finally {
      setRescanning(false);
    }
  }, [runSetup]);

  // The page may not have the review comments (GitHub's Overview page doesn't).
  // Fetch them once the panel is in use, and add them to the session.
  useEffect(() => {
    const data = needsComments.current;
    if (!open || !client || state.status !== "ready" || !data) return;
    const { owner, repo, number } = data;
    if (!owner || !repo || !number) return;
    needsComments.current = null;
    void (async () => {
      const comments = await fetchComments({ owner, repo, number });
      const saved =
        comments &&
        (await client.createOrUpdateSession(prUrl, { ...data, comments }).catch(() => null));
      if (saved) return;
      setState((s) => ({ ...s, warnings: [...s.warnings, "could not read review comments"] }));
    })();
  }, [open, client, state, prUrl]);

  // Auto-open once things settle: history → open on it; a problem → open so
  // it is visible; a clean, empty session → stay closed behind the button.
  useEffect(() => {
    if (open !== null) return;
    // A click may have come in since this render. It wins.
    const settle = (value: boolean) => setOpen((now) => now ?? value);
    if (state.status === "error" || state.status === "not_paired") {
      settle(true);
      return;
    }
    // A branch update is worth seeing: the reviewer has history on this PR (a
    // stored head SHA is how we know it moved), so the panel is about to open
    // anyway — and a message nobody can see is not a message.
    if (state.status === "preparing" && state.pendingAction === "worktree_updating") {
      settle(true);
      return;
    }
    if (state.status === "ready" && history !== null) {
      settle(history.length > 0);
    }
  }, [open, state.status, state.pendingAction, history]);

  // "Ask about this" on a review comment is an explicit request to ask, so it
  // opens the panel. A line/range selection does not: it rides GitHub's own
  // line-number gesture, and hijacking that to pop a panel open would be rude.
  const onSelect = useCallback((sel: Selection | null) => {
    // Bail out when the same place is selected again. React skips the render
    // for identical state, which is the third guard against a selection loop:
    // the watcher re-emits on re-attach, and an unchanged selection must not
    // become a render.
    setSelection((prev) => (sameSelection(prev, sel) ? prev : sel));
    if (sel?.kind === "comment") setOpen(true);
  }, []);

  const theme = useTheme();
  const [root, setRoot] = useState<HTMLElement | null>(null);
  // Nothing of the panel is built before it is first needed. From then on it
  // stays: closed, it is only hidden, and an answer in progress goes on.
  const [used, setUsed] = useState(false);
  if (open && !used) setUsed(true);
  const close = () => setOpen(false);
  const busy = state.status === "loading" || state.status === "preparing";

  return (
    <div
      ref={setRoot}
      className={cn("libre-cr font-sans text-sm leading-normal text-foreground", theme.dark && "dark")}
      data-theme={theme.fromPage ? undefined : theme.dark ? "dark" : "light"}
    >
      <PortalContainer value={root}>
        <TooltipProvider delay={500}>
          {/* Works while the panel is closed too — otherwise the only way to
              select anything is to open the panel first, which the affordance's
              whole point is to skip. */}
          <SelectionLayer onSelect={onSelect} />
          <Launcher hidden={open === true} busy={busy} onOpen={() => setOpen(true)} />
          <Shell prUrl={prUrl} open={open === true}>
            {!used ? null : state.status === "ready" && client && state.sessionId ? (
              <ChatPanel
                client={client}
                sessionId={state.sessionId}
                initialMessages={history ?? undefined}
                prSlug={prSlug}
                selection={selection}
                onClearSelection={() => setSelection(null)}
                open={open === true}
                onClose={close}
                warnings={state.warnings}
                onRescan={onRescan}
                rescanning={rescanning}
                prDiffChanged={state.prDiffChanged}
                headSha={state.headSha ?? null}
              />
            ) : (
              <>
                <TitleBar title={prSlug} onClose={close} />
                <SetupStatus state={state} busy={rescanning} onRetry={() => void onRescan()} />
              </>
            )}
          </Shell>
        </TooltipProvider>
      </PortalContainer>
    </div>
  );
}

function useTheme(): Theme {
  const [theme, setTheme] = useState(() => currentTheme(undefined));
  useEffect(() => {
    let stop = () => {};
    let cancelled = false;
    void getKey("ui.theme_override").then((override) => {
      if (cancelled) return;
      const update = () => setTheme(currentTheme(override));
      update();
      stop = watchTheme(update);
    });
    return () => {
      cancelled = true;
      stop();
    };
  }, []);
  return theme;
}

/** The button that opens the panel. */
function Launcher({
  hidden,
  busy,
  onOpen,
}: {
  hidden: boolean;
  /** The PR is still being set up. */
  busy: boolean;
  onOpen: () => void;
}) {
  return (
    <button
      type="button"
      data-testid="launcher"
      title="Open Libre CR"
      aria-label="Open Libre CR"
      aria-busy={busy}
      inert={hidden}
      onClick={onOpen}
      className={cn(
        "fixed right-6 bottom-6 grid size-11 place-items-center rounded-full border bg-background text-[0.8125rem] font-semibold shadow-lg transition-[opacity,scale,visibility,background-color] duration-200 ease-out outline-none hover:scale-105 hover:bg-muted focus-visible:ring-3 focus-visible:ring-ring/50 active:scale-95",
        hidden && "invisible scale-75 opacity-0",
      )}
    >
      {busy ? (
        <span className="absolute -inset-px animate-spin rounded-full border-2 border-transparent border-t-ring" />
      ) : null}
      CR
    </button>
  );
}

/** What stands in for the conversation until there can be one. */
function SetupStatus({
  state,
  busy,
  onRetry,
}: {
  state: AppState;
  busy: boolean;
  onRetry: () => void;
}) {
  switch (state.status) {
    case "not_paired":
      return (
        <Status icon={<PlugIcon />} title="Not paired with a local daemon">
          Open the extension options to pair, then reload this page.
        </Status>
      );
    case "preparing":
      if (state.pendingAction === "worktree_checking") {
        return (
          <Status icon={<Spinner />} title="Checking the base branch…" live>
            So the changes read here are this PR's own.
          </Status>
        );
      }
      return state.pendingAction === "worktree_updating" ? (
        <Status icon={<Spinner />} title="Updating the branch…" testId="worktree-updating" live>
          This PR has new commits. Fetching them before answering, so the code read here is the code
          the page is showing.
        </Status>
      ) : (
        <Status icon={<Spinner />} title="Preparing the repo…" live>
          The first visit to a repo clones it, which can take a minute.
        </Status>
      );
    case "error":
      return (
        <Status icon={<CircleAlertIcon className="text-destructive" />} title="Something went wrong">
          <p data-testid="setup-error">{state.message}</p>
          <Button variant="outline" size="sm" className="mt-3" disabled={busy} onClick={onRetry}>
            {busy ? <Spinner /> : null} Try again
          </Button>
        </Status>
      );
    default:
      return <Status icon={<Spinner />} title="Reading this pull request…" live />;
  }
}

function Status({
  icon,
  title,
  children,
  testId,
  live = false,
}: {
  icon: ReactNode;
  title: string;
  children?: ReactNode;
  testId?: string;
  /** Something is going on. */
  live?: boolean;
}) {
  return (
    <div
      key={title}
      role="status"
      data-testid={testId}
      className="flex flex-1 animate-in flex-col items-center justify-center gap-2 px-8 text-center duration-300 fade-in-0"
    >
      <span className="mb-1 grid size-10 place-items-center rounded-xl bg-muted text-muted-foreground [&>svg]:size-5">
        {icon}
      </span>
      <p className={cn("font-medium", live && "shimmer")}>{title}</p>
      {children ? (
        <div className="max-w-80 text-[0.8125rem] leading-relaxed text-balance wrap-break-word text-muted-foreground">
          {children}
        </div>
      ) : null}
    </div>
  );
}

/** Poll until the worktree is ready (`done(null)`) or the daemon reports a
 *  failure (`done(message)`). A first visit to a repo includes a full clone,
 *  so the deadline is generous; failures still surface immediately. */
async function pollUntilReady(
  client: DaemonClient,
  sessionId: string,
  done: (error: string | null) => void,
): Promise<void> {
  const start = Date.now();
  let delay = 500;
  while (Date.now() - start < 10 * 60_000) {
    try {
      const r = await client.getSession(sessionId);
      if (r.worktree_ready) {
        done(null);
        return;
      }
      if (r.status?.error) {
        done(r.status.error);
        return;
      }
    } catch {
      // keep polling
    }
    await new Promise((res) => setTimeout(res, delay));
    delay = Math.min(delay * 1.5, 4000);
  }
  done("timed out waiting for the worktree");
}
