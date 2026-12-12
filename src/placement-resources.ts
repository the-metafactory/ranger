import { z } from "zod";
import { NameSchema, RemoteTestJobSchema, Sha256Schema } from "./remote-test/contract.ts";
import { CodexProjectBudgetSchema, type CodexProjectBudget } from "./remote-test/project-budget.ts";

export type PlacementBudget = Pick<CodexProjectBudget, "readAt" | "resetsAt"> & { validUntil: number } & (
 | ({ freshness: "fresh" } & Pick<CodexProjectBudget, "spentUsd" | "limitUsd">)
 | { freshness: "expired" }
);

const timestamp = z.number().int().nonnegative().safe();

export function placementBudget(
 input: unknown, { projectId, now, maxAgeMs }: { projectId: string; now: number; maxAgeMs: number },
): PlacementBudget | undefined {
 const sample = CodexProjectBudgetSchema.safeParse(input);
 if (!sample.success || !timestamp.safeParse(now).success || !Number.isSafeInteger(maxAgeMs) || maxAgeMs <= 0) return undefined;
 const { readAt, resetsAt, periodStart, spentUsd, limitUsd, hardLimitEnforced } = sample.data;
 if (sample.data.projectId !== projectId || !hardLimitEnforced || periodStart > readAt || readAt > now || readAt >= resetsAt) return undefined;
 const times = { readAt, resetsAt, validUntil: Math.min(readAt + maxAgeMs, resetsAt) };
 return now < times.validUntil ? { ...times, freshness: "fresh", spentUsd, limitUsd } : { ...times, freshness: "expired" };
}

const binding = RemoteTestJobSchema.innerType().pick({ jobId: true, generation: true }).extend({
 executorId: NameSchema, requestDigest: Sha256Schema,
});

const observation = binding.extend({
 observedAt: timestamp, validUntil: timestamp,
 slot: z.enum(["held", "released"]).optional(),
 cleanup: z.enum(["pending", "confirmed", "failed"]).optional(),
}).strict();

export type PlacementResources = Pick<z.infer<typeof observation>, "slot" | "cleanup">;

type Submission = Partial<z.infer<typeof binding>> & { status: string };

export function placementResources(record: Submission, evidence: unknown, now: number): PlacementResources {
 const parsed = observation.safeParse(evidence);
 if (!parsed.success || !timestamp.safeParse(now).success || (record.status !== "pending" && record.status !== "receipt")) return {};
 const { jobId, generation, executorId, requestDigest, observedAt, validUntil, slot, cleanup } = parsed.data;
 if (record.jobId !== jobId || record.generation !== generation || record.executorId !== executorId ||
     record.requestDigest !== requestDigest || observedAt > now || now >= validUntil) return {};
 return { ...(slot && { slot }), ...(cleanup && { cleanup }) };
}
