// How the extension's own pages see the daemon.

import { useCallback, useEffect, useState } from "react";

import { DaemonClient, DaemonError } from "./client";
import type { DaemonConfig } from "./config";
import { protocolProblem } from "./protocol";
import { getDaemonAuth, watchKeys } from "./storage";

export type Daemon =
  | { status: "loading" }
  | { status: "not_paired" }
  /** Paired, but it can't be used. `rejected`: only pairing again helps. */
  | { status: "problem"; endpoint: string; message: string; rejected: boolean }
  | {
      status: "connected";
      endpoint: string;
      version: string;
      client: DaemonClient;
      config: DaemonConfig;
    };

async function look(): Promise<Daemon> {
  const auth = await getDaemonAuth();
  if (!auth) return { status: "not_paired" };
  const { endpoint, token } = auth;
  const client = new DaemonClient({ endpoint, token });
  try {
    const health = await client.getHealth();
    const problem = protocolProblem(health);
    if (problem) return { status: "problem", endpoint, message: problem, rejected: false };
    const config = await client.getConfig();
    return { status: "connected", endpoint, version: health.version, client, config };
  } catch (e) {
    const err = e as DaemonError;
    const rejected = err.category === "unauthorized";
    const message = rejected
      ? "The daemon no longer accepts this pairing. Pair again."
      : err.category === "transport"
        ? "The daemon does not answer. Start it with `libre-cr start`, then try again."
        : err.message;
    return { status: "problem", endpoint, message, rejected };
  }
}

/** The daemon, and how to look again. */
export function useDaemon(): [Daemon, () => Promise<void>] {
  const [daemon, setDaemon] = useState<Daemon>({ status: "loading" });
  const refresh = useCallback(async () => setDaemon(await look()), []);
  useEffect(() => {
    void refresh();
    return watchKeys(["daemon.endpoint", "daemon.token"], () => void refresh());
  }, [refresh]);
  return [daemon, refresh];
}
