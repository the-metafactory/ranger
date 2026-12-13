import { mkdir, rmdir } from "node:fs/promises";
import type { ContainerWorkerTransportResult } from "../../src/remote-test/worker-bundle.ts";

class AppleProbeFailure extends Error {}

export function reportAppleProbeFailure(error: unknown) {
 if (!(error instanceof AppleProbeFailure)) throw error;
 console.error(error.message);
 if (process.exitCode !== 130 && process.exitCode !== 143) process.exitCode = 1;
}

function diagnostic(detail: unknown) {
 const text = detail instanceof Error ? detail.message : detail;
 const line = typeof text === "string" ? text.split("\n", 1)[0].replace(/^(?:container worker failed|Apple runtime unavailable): /, "") : "";
 if ([
  "Apple subprocess timeout", "Apple subprocess interrupted", "Apple subprocess output limit exceeded",
  "Apple guest admission expired", "Apple worker deadline expired", "Apple artifact check failed",
  "Apple guest ended before isolation verification", "Unconfirmed Apple shutdown",
  "Invalid Apple marker", "Apple marker challenge mismatch", "Worker capacity expired before launch",
  "Worker capacity expired", "container worker refused: shared capacity busy", "Worker deadline expired",
 ].includes(line) || /^container engine start exited [0-9]{1,3}$/.test(line)) return line;
 return "Apple worker probe failed";
}

export async function withProbeSockets(directory: string, run: () => Promise<ContainerWorkerTransportResult>) {
 const [setup] = await Promise.allSettled([mkdir(directory, { mode: 0o700 })]);
 if (setup.status === "rejected") throw new AppleProbeFailure("Apple socket setup failed, worker not launched");
 const [result] = await Promise.allSettled([Promise.resolve().then(run)]);
 const [cleanup] = await Promise.allSettled([rmdir(directory)]);
 const outcome = result.status === "fulfilled" ? result.value : undefined;
 const clean = cleanup.status === "fulfilled" && outcome !== undefined && !outcome.cleanupFailed;
 const confirmed = clean && outcome.cleanupConfirmed === true && !outcome.notLaunched;
 if (confirmed && outcome.code === 0) return;
 const reason = diagnostic(result.status === "rejected" ? result.reason : result.value.stderr);
 const status = confirmed ? "cleanup confirmed" : clean && outcome.notLaunched ? "worker not launched" :
  "cleanup uncertain, reconcile the shared slot and workspace before reuse";
 throw new AppleProbeFailure(reason + ", " + status);
}
