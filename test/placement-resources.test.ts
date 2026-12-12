import { expect, test } from "bun:test";
import { placementBudget, placementResources } from "../src/placement-resources.ts";
import type { PlacementRecord } from "../src/remote-test/placement.ts";

const now = Date.UTC(2026, 11, 12, 10);
const policy = { now, projectId: "proj_example", maxAgeMs: 60_000 };
const snapshot = {
 projectId: policy.projectId, hardLimitEnforced: true, spentUsd: 36, limitUsd: 100,
 readAt: now - 5_000, periodStart: now - 3600_000, resetsAt: now + 3600_000,
};
const times = { readAt: snapshot.readAt, validUntil: snapshot.readAt + policy.maxAgeMs, resetsAt: snapshot.resetsAt };

test("project totals are released only for fresh matching snapshots and never attributed to a job", () => {
 for (const spentUsd of [0, 36, 100, 105]) {
  const sample = { ...snapshot, spentUsd };
  expect(placementBudget(sample, policy)).toEqual({ ...times, freshness: "fresh", spentUsd, limitUsd: 100 });
  expect(placementBudget(sample, { ...policy, now: times.validUntil })).toEqual({ ...times, freshness: "expired" });
 }
});

test("an earlier period reset also expires the sample without rewriting its read time", () => {
 const sample = { ...snapshot, resetsAt: now };
 expect(placementBudget(sample, policy)).toEqual({ readAt: snapshot.readAt, resetsAt: now, validUntil: now, freshness: "expired" });
});

test("missing, mismatched, future, malformed and unenforced budgets release nothing", () => {
 for (const input of [undefined, null, { resetsAt: now + 1 }, ...[
  { projectId: "proj_elsewhere" }, { readAt: now + 1 }, { hardLimitEnforced: false }, { spentUsd: Infinity },
  { periodStart: snapshot.readAt + 1 }, { resetsAt: snapshot.readAt }, { secret: "private" },
 ].map(change => ({ ...snapshot, ...change }))]) {
  expect(placementBudget(input, policy)).toBeUndefined();
 }
 for (const invalid of [{ now: NaN }, { maxAgeMs: 0 }, { maxAgeMs: Infinity }]) {
  expect(placementBudget(snapshot, { ...policy, ...invalid })).toBeUndefined();
 }
});

const binding = {
 jobId: "12345678-1234-4321-8234-123456789abc", generation: 3,
 executorId: "private", requestDigest: "sha256:" + "a".repeat(64),
};
const record: PlacementRecord = {
 ...binding, requestId: binding.jobId, repository: "github:github.com/example/project", scopeId: "sha256:" + "b".repeat(64),
 mode: "default", status: "pending", sequence: 1, targets: [{ executorId: binding.executorId, decision: "selected" }],
};
const observation = { ...binding, observedAt: now - 100, validUntil: now + 100 };

test("slot and cleanup are independent executor observations, never inferred from a release or receipt", () => {
 for (const status of ["pending", "receipt", "refused", "not-sent"] as const) {
  expect(placementResources({ ...record, status }, undefined, now)).toEqual({});
 }
 expect(placementResources(record, { ...observation, slot: "held" }, now)).toEqual({ slot: "held" });
 expect(placementResources(record, { ...observation, cleanup: "failed" }, now)).toEqual({ cleanup: "failed" });
 expect(placementResources(record, { ...observation, cleanup: "confirmed", slot: "released" }, now))
  .toEqual({ cleanup: "confirmed", slot: "released" });
});

test("slot and cleanup require fresh, complete matching job evidence", () => {
 const evidence = { ...observation, slot: "held", cleanup: "pending" };
 for (const change of [
  { jobId: "12345678-1234-4321-8234-123456789abd" }, { generation: 2 }, { executorId: "other" },
  { requestDigest: record.scopeId }, { observedAt: undefined }, { observedAt: now + 1 }, { validUntil: now },
  { slot: "available" }, { cleanup: "private" }, { path: "private" },
 ]) expect(placementResources(record, { ...evidence, ...change }, now)).toEqual({});
 expect(placementResources(record, evidence, NaN)).toEqual({});
 expect(placementResources({ ...record, status: "not-sent" }, evidence, now)).toEqual({});
});
