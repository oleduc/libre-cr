import type { Daemon } from "../../utils/daemon/use-daemon";

export const DOTS = {
  loading: "busy",
  not_paired: "off",
  problem: "bad",
  connected: "ok",
} as const satisfies Record<Daemon["status"], string>;

export const STATUS: Record<Daemon["status"], string> = {
  loading: "Connecting…",
  not_paired: "Not paired",
  problem: "Not connected",
  connected: "Connected",
};
