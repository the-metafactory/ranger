import type { CiVerdict } from "./forge.ts";

export interface CiSettleOptions {
 settleMs?: number;
 noRunsMs?: number;
 pollMs?: number;
 sleep?: (ms: number) => Promise<void>;
 now?: () => number;
}

export interface SettledCi {
 ci: CiVerdict;
 waitedMs: number;
 polls: number;
 settled: boolean;
}

/**
 * Re-read a head's CI every `pollMs` (default 30 s) until it is no longer
 * pending, so the probe tier starts on a head whose red CI would already have
 * sent it back to a worker. A head with no run at all gets a short grace
 * (`noRunsMs`, default 2 min), one with runs gets `settleMs` (default
 * 30 min), and one still pending at its deadline is returned as it stands.
 */
export async function awaitSettledCi(read: () => Promise<CiVerdict>, opts: CiSettleOptions = {}): Promise<SettledCi> {
 const settleMs = opts.settleMs ?? 30 * 60_000;
 const noRunsMs = opts.noRunsMs ?? 2 * 60_000;
 const pollMs = opts.pollMs ?? 30_000;
 const sleep = opts.sleep ?? ((ms: number) => Bun.sleep(ms));
 const now = opts.now ?? Date.now;
 const start = now();
 for (let polls = 0; ; polls++) {
  const ci = await read();
  const waitedMs = now() - start;
  if (ci.state !== "pending") return { ci, waitedMs, polls, settled: true };
  const limit = ci.noRuns === true ? noRunsMs : settleMs;
  if (waitedMs >= limit) return { ci, waitedMs, polls, settled: false };
  await sleep(Math.min(pollMs, limit - waitedMs));
 }
}

/** The journal line for a CI step that waited, or null when the first read was already settled. */
export function describeSettle(head: string, waited: SettledCi): string | null {
 if (waited.polls === 0) return null;
 const at = `CI at ${head.slice(0, 8)}`;
 const seconds = Math.round(waited.waitedMs / 1000);
 const line = waited.settled
  ? `${at} settled ${waited.ci.state} after ${seconds}s, before the probe tier`
  : `${at} still pending after ${seconds}s (${"reason" in waited.ci ? waited.ci.reason : ""}): the probe tier goes on`;
 return line.slice(0, 400);
}
