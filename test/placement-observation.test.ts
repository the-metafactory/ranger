import { expect, test } from "bun:test";
import { projectPlacement, type PlacementEvidence } from "../src/placement-observation.ts";
import type { PlacementRecord } from "../src/remote-test/placement.ts";
const now = Date.UTC(2026, 11, 12, 10);
const worker = { generation: 3, status: "running" } as const;
const identity = { attemptId: "a".repeat(32), sessionId: "b".repeat(32), lastEvidenceAt: new Date(now).toISOString() };
const target = { executorId: "private-machine", alias: "Atlas", decision: "selected", observedAt: now-10, validUntil: now+100 } as const;
const record: PlacementRecord = {
 requestId: "private-request", repository: "private-repo", scopeId: "private-scope", sequence: 1,
 generation: 3, mode: "default", targets: [target], executorId: target.executorId, status: "pending",
 jobId: "private-job", requestDigest: "private-digest", attemptId: identity.attemptId, sessionId: identity.sessionId,
};
const evidence: PlacementEvidence = { receipt: "unknown" };
const input = { worker, identity, record, now, evidence };
const validated = { receipt: "validated", revision: "c".repeat(40) } as const;
const complete = { ...validated, adopted: true, verified: true };
const received = { ...input, record: { ...record, status: "receipt" as const } };

test("two assignments keep stable distinct opaque keys and only released facts", () => {
 const first = projectPlacement(input)!;
 const second = projectPlacement({ ...input, record: { ...record, requestId: "different", attemptId: "other" }, identity: { ...identity, attemptId: "other" } })!;
 expect(first.requestId).not.toEqual(second.requestId);
 expect(projectPlacement(structuredClone(input))).toEqual(first);
 expect(first).toMatchObject({ state: "assigned", targets: [{ alias: "Atlas", observedAt: now-10, validUntil: now+100 }] });
 expect(JSON.stringify(first)).not.toContain("private");
 expect(first).not.toHaveProperty("budget");
 expect(first).not.toHaveProperty("cost");
 const stale = projectPlacement({ ...input, now: now+100 })!;
 expect(stale.targets[0]).not.toHaveProperty("observedAt");
 expect(stale.targets[0]).not.toHaveProperty("validUntil");
});

test("a policy refusal before any attempt preserves the decision and no worker identity", () => {
 const result = projectPlacement({ now, evidence, record: {
  requestId: "request", repository: "private", scopeId: "scope", sequence: 1, mode: "auto", status: "refused",
  targets: [{ executorId: "one", decision: "refused", reason: "busy" }, { executorId: "two", decision: "refused", reason: "excluded" }],
 } });
 expect(result).toMatchObject({ state: "refused", targets: [{ reason: "busy" }, { reason: "excluded" }] });
 expect(result).not.toHaveProperty("attemptId");
 expect(result).not.toHaveProperty("sessionId");
});

test("a reconnect, receipt, adoption and test result are distinct", () => {
 expect(projectPlacement({ ...input, evidence: { ...evidence, disconnected: true } })?.state).toBe("disconnected");
 expect(projectPlacement({ ...received, evidence: validated })?.state).toBe("awaiting-verification");
 expect(projectPlacement({ ...received, evidence: { ...validated, failed: true } })?.state).toBe("failed");
 expect(projectPlacement({ ...received, evidence: { ...validated, adopted: true } })?.state).toBe("awaiting-verification");
 const result = projectPlacement({ ...received, evidence: complete })!;
 expect(result.state).toBe("verified");
 expect(result.revision).toMatch(/^[0-9a-f]{64}$/);
 expect(projectPlacement({ ...received, evidence: complete })).toEqual(result);
 for (const facts of [{ ...complete, receipt: "invalid" as const }, { ...complete, adopted: false }, { ...complete, revision: undefined }]) {
  expect(projectPlacement({ ...received, evidence: facts })?.state).not.toBe("verified");
 }
 expect(projectPlacement({ ...input, evidence: complete })?.state).not.toBe("verified");
});

test("a late reply cannot promote a stopped, retried or handed-over attempt", () => {
 const done = { ...received, evidence: complete };
 const stopped = projectPlacement({ ...done, worker: { ...worker, status: "stop-requested" } });
 expect(stopped?.state).toBe("cancelled");
 expect(stopped?.verified).not.toBe(true);
 expect(projectPlacement({ ...done, worker: { ...worker, generation: 4 } })).toBeUndefined();
 expect(projectPlacement({ ...done, identity: { ...identity, attemptId: "new" } })).toBeUndefined();
 const next = projectPlacement({ ...done, identity: { ...identity, sessionId: "new" } });
 expect(next?.sessionId).toBe("new");
 expect(next?.state).not.toBe("verified");
 expect(next?.requestId).toBe(stopped?.requestId);
});

test("the released Desk fixture is produced from synthetic facts", async () => {
 const rows = ["assigned", "assigned", "disconnected", "awaiting-verification", "cancelled", "verified"].map((state, index) => {
  const attemptId = "attempt-" + String(index);
  const sessionId = "session-" + String(index);
  const receipt = index >= 3;
  return projectPlacement({
   now, worker: { ...worker, status: state === "cancelled" ? "stop-requested" : "running" },
   identity: { ...identity, attemptId, sessionId },
   record: { ...record, requestId: "request-" + String(index), attemptId, sessionId, status: receipt ? "receipt" : "pending",
    targets: [{ ...target, alias: index % 2 ? "Birch" : "Atlas" }] },
   evidence: receipt ? (index === 3 ? validated : complete) : { ...evidence, disconnected: index === 2 },
  });
 });
 rows.push(projectPlacement({ now, evidence, record: {
  requestId: "refusal", repository: "example", scopeId: "example", sequence: 7, status: "refused", mode: "auto",
  targets: [{ executorId: "one", alias: "Atlas", decision: "refused", reason: "busy" },
   { executorId: "two", alias: "Birch", decision: "refused", reason: "excluded" }],
 } }));
 const released = { version: 1, generatedAt: new Date(now).toISOString(), observations: rows };
 expect(JSON.stringify(released)).not.toContain("private");
 expect(released).toEqual(await Bun.file(new URL("./fixtures/placement-v1.json", import.meta.url)).json());
});

test("a budget expires at projection time and no additional fields travel with it", () => {
 const budget = { readAt: now - 10, validUntil: now + 1, resetsAt: now + 500, freshness: "fresh" as const,
  spentUsd: 12, limitUsd: 30, projectId: "private" };
 const fresh = projectPlacement({ ...input, budget })!;
 expect(fresh.budget).toMatchObject({ freshness: "fresh", spentUsd: 12 });
 expect(JSON.stringify(fresh)).not.toContain("private");
 const expired = projectPlacement({ ...input, budget, now: now+1 })!;
 expect(expired.budget?.freshness).toBe("expired");
 expect(expired.budget).not.toHaveProperty("spentUsd");
});
