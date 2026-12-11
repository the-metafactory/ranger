import { isNodeId } from "./approval-spec.ts";
import { ClaimLeaseLost, ClaimLockBusy, withClaimLock } from "./claim-lock.ts";
import type { RangerConfig } from "./config.ts";
import { realStopPorts, terminateProcesses, type ProcessStop, type StopPorts } from "./stop-processes.ts";
export type { ProcessStop, StopPorts } from "./stop-processes.ts";
export { realStopPorts, isRunNodeCommand } from "./stop-processes.ts";
import type { Journal } from "./journal.ts";
import { mapKey, pickMap } from "./maps.ts";
import { isActiveStatus } from "./liveness.ts";

export type StopState =
 | "stopped"
 | "already-stopped"
 | "stopping"
 | "unknown"
 | "superseded"
 | "not-active"
 | "refused";

export interface StopResult {
 ok: boolean;
 state: StopState;
 reason: string;
 nodeId: string;
 map: string | null;
 generation: number;
 recordedGeneration: number | null;
 status: string | null;
 supervisor: ProcessStop;
 workerGroup: ProcessStop;
}

export interface StopContext {
 config: RangerConfig;
 journal: Journal;
 ports?: StopPorts;
 now?: () => Date;
 graceMs?: number;
 killGraceMs?: number;
 pollMs?: number;
 lockTimeoutMs?: number;
}

export interface StopRequest {
 nodeId: string;
 map: string | undefined;
 generation: number;
}

export const STOP_GRACE_MS = 15_000;
export const STOP_KILL_GRACE_MS = 5_000;
const STOP_POLL_MS = 100;
const STOP_LOCK_TIMEOUT_MS = 30_000;

export async function stopNode(ctx: StopContext, request: StopRequest): Promise<StopResult> {
 const { config, journal } = ctx;
 const ports = ctx.ports ?? realStopPorts;
 const timing = { graceMs: ctx.graceMs ?? STOP_GRACE_MS, killGraceMs: ctx.killGraceMs ?? STOP_KILL_GRACE_MS, pollMs: ctx.pollMs ?? STOP_POLL_MS };
 const base = {
  nodeId: request.nodeId, map: null as string | null, generation: request.generation,
  recordedGeneration: null as number | null, status: null as string | null,
  supervisor: "none" as ProcessStop, workerGroup: "none" as ProcessStop,
 };
 const answer = (state: StopState, reason: string, extra: Partial<StopResult> = {}): StopResult =>
  ({ ...base, ok: state === "stopped" || state === "already-stopped", state, reason, ...extra });

 if (!isNodeId(request.nodeId)) return answer("refused", "node id must be numeric");
 if (!Number.isSafeInteger(request.generation) || request.generation < 1) {
  return answer("refused", "generation must be a positive integer");
 }
 if (request.map === undefined) return answer("refused", "--map owner/name#root is required");
 let map;
 try {
  map = pickMap(config, request.map);
 } catch (error) {
  return answer("refused", error instanceof Error ? error.message : String(error));
 }
 const key = mapKey(map);
 base.map = key;

 try {
  return await withClaimLock(journal, async (owned) => {
   const row = journal.getWorker(request.nodeId, map.repo);
   if (row === null) return answer("refused", `no journal row for node ${request.nodeId} on ${key}`);
   const seen = { recordedGeneration: row.generation, status: row.status };
   if (row.root !== map.root) {
    return answer("refused", `node ${request.nodeId} belongs to map ${row.repo}#${row.root}, not ${key}`, seen);
   }
   if (row.generation > request.generation) {
    return answer("superseded", `generation ${request.generation} was superseded by generation ${row.generation}; nothing was signalled`, seen);
   }
   if (row.generation < request.generation) {
    return answer("refused", `generation ${request.generation} is not a generation this journal has recorded for node ${request.nodeId}`, seen);
   }

   const replay = row.status === "stop-requested";
   if (!replay) {
    if (!isActiveStatus(row.status)) {
     return answer("not-active", `the worker row is ${row.status}; there is no active worker to stop`, seen);
    }
    if (row.phase === "close") {
     return answer("refused", "the merge is accepted and the close is running; a stop does not undo it", seen);
    }
    owned();
    const outcome = `stop requested by operator for generation ${row.generation}`;
    if (!journal.requestStop(request.nodeId, map.repo, request.generation, outcome, ctx.now?.() ?? new Date())) {
     const now = journal.getWorker(request.nodeId, map.repo);
     if (now?.generation === request.generation && isActiveStatus(now.status)) {
      return answer("refused", "worker generation busy, retry the stop if still active", { ...seen, status: now.status });
     }
     return answer("not-active", `the worker row moved to ${now?.status ?? "removed"} before the stop was recorded`, {
      recordedGeneration: now?.generation ?? null, status: now?.status ?? null,
     });
    }
    const queued = journal.getResume(map.repo, request.nodeId);
    if (queued !== null) journal.removeResume(queued, "resume-cancelled", "stop-node cancelled the queued resume");
   }

   const settled = replay && row.pid === null && row.workerPgid === null;
   const targets = journal.stopTargets(row);
   const { supervisor, workerGroup, remaining, error } = await terminateProcesses({ row, key, ports, timing, targets, owned });
   const processes = { supervisor, workerGroup };
   const final = { ...seen, status: "stop-requested", ...processes };
   if (error !== null) return answer("unknown", `${error} while inspecting supervisor ${row.pid} and group ${row.workerPgid}; tracked PIDs: ${remaining.join(", ")}`, final);
   if (remaining.length) return answer("stopping", `processes still alive after the bounded wait: ${remaining.join(", ")}`, final);
   const uncertain = [supervisor === "unverified" && `supervisor PID ${row.pid}`, workerGroup === "foreign" && `worker group ${row.workerPgid}`].filter(Boolean);
   if (uncertain.length) return answer("unknown", `could not verify ownership of ${uncertain.join(" and ")}`, final);
   owned();
   journal.settleStop(request.nodeId, map.repo, request.generation,
    `supervisor ${processes.supervisor}, worker group ${processes.workerGroup}`);
   return answer(settled ? "already-stopped" : "stopped", settled ? "the stop was already recorded and settled" : "the stop is recorded and every tracked process is gone", final);
  }, ctx.lockTimeoutMs ?? STOP_LOCK_TIMEOUT_MS);
 } catch (error) {
  if (error instanceof ClaimLockBusy || error instanceof ClaimLeaseLost) {
   return answer("unknown", `${error.message}; replay the stop to verify what was applied`);
  }
  throw error;
 }
}
