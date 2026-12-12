import { createHash } from "node:crypto";
import type { WorkerRow } from "./journal.ts";
import type { LiveWorkFacts } from "./live-work-journal.ts";
import type { PlacementRecord } from "./remote-test/placement.ts";
import { placementResources, type PlacementBudget } from "./placement-resources.ts";
export type { PlacementBudget } from "./placement-resources.ts";

export type PlacementEvidence = import("./remote-test/placement-evidence.ts").PlacementEvidence & { resources?: unknown };

interface Input {
 record: PlacementRecord;
 evidence: PlacementEvidence;
 worker?: Pick<WorkerRow, "generation" | "status">;
 identity?: LiveWorkFacts;
 now: number;
 budget?: PlacementBudget;
}

const key = (...parts: string[]) => createHash("sha256").update(JSON.stringify(parts)).digest("hex");

function targetsOf(record: PlacementRecord, now: number) {
 return record.targets.map(item => {
  const { observedAt, validUntil, decision, alias } = item;
  return {
   decision,
   ...(alias !== undefined && { alias }),
   ...(item.decision === "refused" && { reason: item.reason }),
   ...(observedAt !== undefined && validUntil !== undefined && observedAt <= now && now < validUntil && { observedAt, validUntil }),
  };
 });
}

function budgetAt(budget: PlacementBudget, now: number): PlacementBudget | undefined {
 const { readAt, validUntil, resetsAt } = budget;
 if (readAt > now || validUntil <= readAt || validUntil > resetsAt) return undefined;
 const dates = { readAt, validUntil, resetsAt };
 if (budget.freshness === "expired" || validUntil <= now) return { ...dates, freshness: "expired" };
 return { ...dates, freshness: "fresh", spentUsd: budget.spentUsd, limitUsd: budget.limitUsd };
}

function outcome(record: PlacementRecord, evidence: PlacementEvidence, cancelled: boolean, correlated: boolean) {
 if (cancelled) return "cancelled";
 if (record.status === "refused" || record.status === "not-sent") return "refused";
 if (!correlated || evidence.receipt === "invalid") return "unknown";
 if (record.status === "pending") return evidence.disconnected ? "disconnected" : "assigned";
 if (evidence.receipt !== "validated") return "unknown";
 if (evidence.failed) return "failed";
 return evidence.adopted && evidence.verified && evidence.revision && /^[a-f0-9]{40}$/.test(evidence.revision)
  ? "verified" : "awaiting-verification";
}

export type PlacementObservation = NonNullable<ReturnType<typeof projectPlacement>>;

export function projectPlacement({ record, evidence, worker, identity, now, budget }: Input) {
 if (record.generation !== undefined && worker?.generation !== record.generation) return undefined;
 const assigned = record.jobId !== undefined;
 if (assigned && (!identity || !worker || !record.attemptId || !record.sessionId || record.attemptId !== identity.attemptId)) return undefined;
 if (!assigned && (record.status !== "refused" || record.targets.some(t => t.decision !== "refused"))) return undefined;
 const correlated = assigned && identity?.sessionId === record.sessionId;
 const cancelled = assigned && (worker?.status === "stop-requested" || evidence.cancelled === true);
 const state = outcome(record, evidence, cancelled, correlated);
 const receipt = !correlated || record.status !== "receipt" ? "unknown" : evidence.receipt;
 const accepted = receipt === "validated" && !evidence.failed && !cancelled && !!evidence.revision && /^[a-f0-9]{40}$/.test(evidence.revision);
 const requestId = key(record.repository, record.scopeId, record.requestId);
 return {
  requestId, mode: record.mode, targets: targetsOf(record, now), state, receipt,
  ...(assigned && identity && { attemptId: identity.attemptId, sessionId: identity.sessionId, generation: record.generation }),
  ...(accepted && evidence.revision && { revision: key(requestId, evidence.revision) }),
  ...(accepted && evidence.adopted && { adopted: true }),
  ...(state === "verified" && { verified: true }),
  ...(correlated && placementResources(record, evidence.resources, now)),
  ...(budget && { budget: budgetAt(budget, now) }),
 };
}
