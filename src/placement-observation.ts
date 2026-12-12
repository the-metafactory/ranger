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

export function placementCorrelation({ record, worker, identity }: Pick<Input, "record" | "worker" | "identity">) {
 if (record.generation !== undefined && worker?.generation !== record.generation) return "rejected";
 if (!record.jobId) return record.status === "refused" && record.targets.every(t => t.decision === "refused") ? "refusal" : "rejected";
 if (!identity || !worker || !record.attemptId || !record.sessionId || record.attemptId !== identity.attemptId) return "rejected";
 return identity.sessionId === record.sessionId ? "matched" : "handover";
}

function outcome(record: PlacementRecord, evidence: PlacementEvidence, cancelled: boolean, correlated: boolean, revision?: string) {
 if (cancelled) return "cancelled";
 if (record.status === "refused" || record.status === "not-sent") return "refused";
 if (!correlated || evidence.receipt === "invalid") return "unknown";
 if (record.status === "pending") return evidence.disconnected ? "disconnected" : "assigned";
 if (evidence.receipt !== "validated") return "unknown";
 if (evidence.failed) return "failed";
 return evidence.adopted && evidence.verified && revision
  ? "verified" : "awaiting-verification";
}

export type PlacementObservation = NonNullable<ReturnType<typeof projectPlacement>>;

export function projectPlacement({ record, evidence, worker, identity, now, budget }: Input) {
 const correlation = placementCorrelation({ record, worker, identity });
 if (correlation === "rejected") return undefined;
 const assigned = correlation !== "refusal";
 const correlated = correlation === "matched";
 const cancelled = assigned && (worker?.status === "stop-requested" || evidence.cancelled === true);
 const receipt = !correlated || record.status !== "receipt" ? "unknown" : evidence.receipt;
 const revision = receipt === "validated" && !evidence.failed && !cancelled && evidence.revision &&
  /^[a-f0-9]{40}$/.test(evidence.revision) ? evidence.revision : undefined;
 const state = outcome(record, evidence, cancelled, correlated, revision);
 const requestId = key(record.repository, record.scopeId, record.requestId);
 return {
  requestId, mode: record.mode, targets: targetsOf(record, now), state, receipt,
  ...(assigned && identity && { attemptId: identity.attemptId, sessionId: identity.sessionId, generation: record.generation }),
  ...(revision && { revision: key(requestId, revision) }),
  ...(revision && evidence.adopted && { adopted: true }),
  ...(state === "verified" && { verified: true }),
  ...(correlated && placementResources(record, evidence.resources, now)),
  ...(budget && { budget: budgetAt(budget, now) }),
 };
}
