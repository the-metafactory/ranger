import { Database } from "bun:sqlite";
import { afterEach, expect, spyOn, test } from "bun:test";
import { randomUUID } from "node:crypto";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { admitPlacement, lookupPlacement, matchesPlacementLookup, releasePlacement, reservePlacement, type PlacementCandidate } from "../src/remote-test/placement.ts";
import type { WorkerRequest } from "../src/remote-test/worker-request.ts";
import { observedEvidence } from "./placement-evidence.ts";
import { receiptProof } from "../src/remote-test/placement-evidence.ts";
import { saveJob } from "../src/remote-test/private-io.ts";
import { lookupRecordedPass, openWorkerDatabase, runRecordedPass, workerRequestDigest } from "../src/remote-test/worker-ledger.ts";
import { WorkerPassReceiptSchema } from "../src/remote-test/worker-pass-receipt.ts";
import { placementResources } from "../src/placement-resources.ts";

const roots: string[] = [];
afterEach(async () => {
 for (const root of roots.splice(0)) await rm(root, { recursive: true, force: true });
});
async function setup() {
 const root = await mkdtemp(join(tmpdir(), "admission-"));
 roots.push(root);
 return root;
}
const repository = "github:github.com/example/demo";
const job = (scope: string): Omit<WorkerRequest, "executorId"> => ({
 repository, generation: 1, scopeId: "sha256:" + scope.repeat(64), version: 1, jobId: randomUUID(),
 base: "main", recordedBase: "a".repeat(40), fetchedBaseTip: null,
 sourceDigest: "sha256:" + "b".repeat(64), sourceBytes: 5, deadlineMs: Date.now() + 60_000,
 prompt: "synthetic", author: { name: "Worker", email: "worker@example.test" },
});
const endpointDigest = "sha256:" + "a".repeat(64);
const candidate = (handle: string) => ({
 repository, handle, endpointDigest, executorId: "private-" + handle, hostId: "machine-" + handle, alias: "Worker " + handle,
 manualOnly: false, excluded: false,
 sample: {
  observedAt: Date.now() - 10, validUntil: Date.now() + 30_000, healthy: true, isolated: true,
  freeMemoryBytes: 2_684_354_560, freeCores: 2, available: true, cleanupConfirmed: true, testsIdle: true,
 },
} satisfies PlacementCandidate);
const options = () => ({
 attemptId: randomUUID(), sessionId: randomUUID(), target: "auto", prefer: ["b"], candidates: [candidate("a"), candidate("b")],
});

test("competing automatic jobs split two eligible hosts and preserve a per-target refusal for the third", async () => {
 const root = await setup();
 const jobs = [job("a"), job("b")];
 const results = await Promise.all(jobs.map(input => admitPlacement(root, input, options())));
 expect(results.map(result => result.kind === "reserved" && result.request.executorId).sort()).toEqual(["private-a", "private-b"]);
 const third = job("c");
 expect(await admitPlacement(root, third, options())).toMatchObject({ kind: "refused" });
 expect(await lookupPlacement(root, third.jobId)).toMatchObject({
  status: "refused", mode: "auto", targets: [
   { alias: "Worker b", decision: "refused", reason: "busy" }, { alias: "Worker a", decision: "refused", reason: "busy" },
  ],
 });
});

test("every route enforces eligibility, exact selection and explicit exclusions", async () => {
 const root = await setup();
 const a = candidate("a");
 for (const [item, reason] of [
  [{ ...a, excluded: true }, "excluded"],
  [{ ...a, repository: "github:github.com/example/other" }, "policy"],
  [{ ...a, sample: undefined }, "unavailable"],
  ...([
   [{ healthy: false }, "unavailable"], [{ isolated: false }, "policy"], [{ available: false }, "busy"],
   [{ testsIdle: false }, "busy"], [{ cleanupConfirmed: false }, "unavailable"],
   [{ freeMemoryBytes: 2_684_354_559 }, "capacity"], [{ freeCores: 1 }, "capacity"],
   [{ observedAt: Date.now() + 60_000, validUntil: Date.now() + 65_000 }, "stale"],
   [{ observedAt: Date.now() - 40_000 }, "stale"], [{ validUntil: Date.now() - 1 }, "stale"],
  ] as const).map(([changes, reason]) => [{ ...a, sample: { ...a.sample, ...changes } }, reason] as const),
 ] as const) {
  for (const target of ["a", "auto", undefined]) {
   const request = job("a");
   const route = { ...options(), target, prefer: undefined, defaultTarget: "a", candidates: [item, candidate("b")], exclude: ["b"] };
   expect(await admitPlacement(root, request, route)).toEqual({ kind: "refused", reasons: target === "auto" ? [reason, "excluded"] : [reason] });
   const record = await lookupPlacement(root, request.jobId);
   expect(record?.targets[0]).toMatchObject({ alias: "Worker a", decision: "refused", reason });
   expect(record?.targets.length).toBe(target === "auto" ? 2 : 1);
  }
 }
 const manual = { ...a, manualOnly: true };
 const input = job("a");
 const route = { ...options(), candidates: [manual, candidate("b")], exclude: ["b"] };
 expect(await admitPlacement(root, input, route)).toMatchObject({ kind: "refused" });
 expect((await lookupPlacement(root, input.jobId))?.targets).toMatchObject([{ reason: "excluded" }, { reason: "manual" }]);
 expect(await admitPlacement(root, job("b"), { ...route, target: "missing", prefer: undefined })).toMatchObject({ kind: "refused" });
 expect(await admitPlacement(root, job("c"), { ...route, target: "a", prefer: undefined })).toMatchObject({
  kind: "reserved", request: { executorId: "private-a" },
 });
});

test("delivery replay never consumes another host, even across release and updated capacity", async () => {
 const root = await setup();
 const first = job("a");
 const route = options();
 const [one, two] = await Promise.all([admitPlacement(root, first, route), admitPlacement(root, first, route)]);
 const winner = one.kind === "reserved" ? one : two;
 expect([one.kind, two.kind].sort()).toEqual(["replay", "reserved"]);
 if (winner.kind !== "reserved") throw Error("missing assignment");
 expect(winner.request).toMatchObject({ executorId: "private-b", requiresSharedSlot: true, capacityValidUntil: winner.validUntil });
 const different = { ...first, prompt: "changed" };
 expect(await admitPlacement(root, different, route)).toEqual({ kind: "conflict" });
 expect(await admitPlacement(root, first, { ...route, prefer: ["a"] })).toEqual({ kind: "conflict" });
 expect(await releasePlacement(root, winner.request, "not-sent")).toBe(true);
 const unavailable = { ...route, candidates: [candidate("a")] };
 expect(await admitPlacement(root, first, unavailable)).toMatchObject({ kind: "replay", record: { status: "not-sent", executorId: "private-b" } });
 expect(await admitPlacement(root, job("a"), unavailable)).toEqual({ kind: "conflict" });
 expect(await admitPlacement(root, job("a"), { ...route, prefer: ["a"] })).toEqual({ kind: "conflict" });
 expect(await admitPlacement(root, job("a"), route)).toMatchObject({ kind: "reserved", request: { executorId: "private-b" } });
 const rejected = job("b");
 const exact = { ...options(), target: "b", prefer: undefined };
 expect(await admitPlacement(root, rejected, exact)).toMatchObject({ kind: "refused" });
 expect(await admitPlacement(root, rejected, exact)).toMatchObject({ kind: "replay", record: { status: "refused" } });
});

test("one host remains occupied across maps and aliases until the exact job supplies cleanup proof", async () => {
 const root = await setup();
 const route = options();
 const accepted = await admitPlacement(root, job("a"), route);
 if (accepted.kind !== "reserved") throw Error("missing assignment");
 const { request } = accepted;
 const other = "github:github.com/example/other";
 const shared = { ...candidate("other"), repository: other, hostId: "machine-b" };
 const next = () => admitPlacement(root, { ...job("d"), repository: other }, { ...options(), candidates: [shared] });
 expect(await next()).toMatchObject({ kind: "refused" });
 const result = { receipt: "sha256:" + "a".repeat(64), revision: null };
 expect(await releasePlacement(root, request, "receipt", result)).toBe(false);
 expect(await next()).toMatchObject({ kind: "refused" });
 const proof = { ...result, cleanupConfirmed: true, cleanupAt: Date.now() } as const;
 expect(await releasePlacement(root, request, "receipt", { ...proof, cleanupAt: Date.now() + 5000 })).toBe(false);
 expect(await releasePlacement(root, request, "receipt", { ...proof, cleanupAt: Date.now() - 60_000 })).toBe(false);
 expect(await releasePlacement(root, { ...request, prompt: "changed" }, "receipt", proof)).toBe(false);
 expect(await admitPlacement(root, job("a"), route)).toEqual({ kind: "conflict" });
 expect(await releasePlacement(root, request, "receipt", proof)).toBe(true);
 expect(await next()).toMatchObject({ kind: "reserved", request: { executorId: "private-other" } });
 expect(await releasePlacement(root, request, "receipt", proof)).toBe(false);
});

test("a matched cleanup receipt releases only fresh resource facts without implying verification", async () => {
 const root = await setup();
 const accepted = await admitPlacement(root, job("a"), options());
 if (accepted.kind !== "reserved") throw Error("missing assignment");
 const { request } = accepted;
 const { jobId, generation, executorId, sourceDigest } = request;
 const cleanupAt = Date.now();
 const receipt = WorkerPassReceiptSchema.parse({
  jobId, generation, executorId, sourceDigest, requestDigest: workerRequestDigest(request),
  version: 1, returnDigest: null, workerHead: request.recordedBase, code: 0,
  egress: { upstreamHost: "example.test", requests: 1, bytes: 42, refused: 0 },
  measurements: { startMs: 1, cloneMs: 2, dependencyMs: null, workerMs: 4, returnMs: 5, peakMemoryBytes: null },
  cleanupConfirmed: true, cleanupAt,
 });
 await saveJob(join(root, jobId + ".request.json"), request);
 await saveJob(join(root, jobId + ".receipt.json"), receipt);
 expect(await releasePlacement(root, request, "receipt", receiptProof(receipt))).toBe(true);
 const record = await lookupPlacement(root, jobId);
 if (!record) throw Error("missing receipt");
 const evidence = await observedEvidence(root, record);
 expect(evidence).toMatchObject({ receipt: "validated" });
 expect(evidence).not.toHaveProperty("verified");
 const resources = "resources" in evidence && evidence.resources;
 expect(placementResources(record, resources, cleanupAt)).toEqual({ slot: "released", cleanup: "confirmed" });
 expect(placementResources(record, resources, cleanupAt + 30_000)).toEqual({});
});

test("legacy and pooled paths cannot bypass a shared outstanding assignment or change the attempt policy", async () => {
 const root = await setup();
 const route = { ...options(), target: undefined, defaultTarget: "a", prefer: undefined };
 const first = { ...job("b"), executorId: "legacy" };
 expect(await reservePlacement(root, first)).toBe(true);
 expect(await admitPlacement(root, job("a"), route)).toMatchObject({ kind: "refused" });
 expect(await releasePlacement(root, first, "not-sent")).toBe(true);
 const accepted = await admitPlacement(root, job("a"), route);
 if (accepted.kind !== "reserved") throw Error("missing assignment");
 expect((await lookupPlacement(root, accepted.request.jobId))?.mode).toBe("default");
 const legacy = { ...job("c"), executorId: "legacy" };
 expect(await reservePlacement(root, legacy)).toBe(false);
 const reassigned = { ...candidate("a"), hostId: "alternate" };
 expect(await admitPlacement(root, job("d"), { ...options(), candidates: [reassigned] })).toMatchObject({ kind: "refused" });
 expect(await releasePlacement(root, accepted.request, "not-sent")).toBe(true);
 expect(await reservePlacement(root, { ...job("a"), executorId: "private-a" }, {
  attemptId: route.attemptId, sessionId: route.sessionId,
 })).toBe(false);
 expect(await reservePlacement(root, legacy)).toBe(true);
});

test("all maps in one authority share the total cap and cannot move a saved job to another physical host", async () => {
 const root = await setup();
 const route = options();
 const first = await admitPlacement(root, job("a"), route);
 if (first.kind !== "reserved") throw Error("missing assignment");
 expect(await matchesPlacementLookup(root, first.request, "machine-b", endpointDigest)).toBe(true);
 expect(await matchesPlacementLookup(root, first.request, "other", endpointDigest)).toBe(false);
 expect(await matchesPlacementLookup(root, first.request)).toBe(false);
 const disjoint = { ...options(), candidates: [candidate("c"), candidate("d")] };
 expect(await admitPlacement(root, job("b"), { ...disjoint, attemptId: route.attemptId })).toEqual({ kind: "conflict" });
 expect(await admitPlacement(root, job("c"), disjoint)).toMatchObject({ kind: "reserved", request: { executorId: "private-c" } });
 expect(await admitPlacement(root, job("d"), { ...options(), candidates: [candidate("e")] })).toMatchObject({ kind: "refused" });
 expect(await releasePlacement(root, first.request, "not-sent")).toBe(true);
 expect(await matchesPlacementLookup(root, first.request, "machine-b", endpointDigest)).toBe(true);
 expect(await matchesPlacementLookup(root, first.request, "other", endpointDigest)).toBe(false);
});

test("deadline expiry during acquisition records a refusal and never leaves an unresolved assignment", async () => {
 const root = await setup();
 const route = options();
 const input = job("a");
 const at = Date.now();
 const clock = spyOn(Date, "now").mockReturnValueOnce(at).mockReturnValue(input.deadlineMs);
 try {
  expect(await admitPlacement(root, input, route)).toMatchObject({ kind: "refused" });
 } finally { clock.mockRestore(); }
 const refusal = await lookupPlacement(root, input.jobId);
 expect(refusal?.targets).toMatchObject([{ reason: "expired" }, { reason: "expired" }]);
 expect(await admitPlacement(root, job("a"), route)).toMatchObject({ kind: "reserved" });
});

test("a capacity sample expiring at acquisition refuses a still-live request and leaves the host free", async () => {
 const root = await setup();
 const route = { ...options(), candidates: [candidate("b")] };
 const input = job("a");
 const at = Date.now();
 const expiry = at + 1_000;
 route.candidates[0].sample.validUntil = expiry;
 expect(expiry).toBeLessThan(input.deadlineMs);
 const clock = spyOn(Date, "now").mockReturnValueOnce(at).mockReturnValue(expiry);
 try {
  expect(await admitPlacement(root, input, route)).toEqual({ kind: "refused", reasons: ["stale"] });
 } finally { clock.mockRestore(); }
 expect((await lookupPlacement(root, input.jobId))?.targets).toMatchObject([{ alias: "Worker b", reason: "stale" }]);
 expect(await admitPlacement(root, job("a"), { ...route, candidates: [candidate("b")] })).toMatchObject({ kind: "reserved" });
});

test("automatic ties sort by stable executor identity without changing the configured order", async () => {
 const root = await setup();
 const candidates = [candidate("b"), candidate("a")];
 const route = { ...options(), prefer: [], candidates };
 expect(await admitPlacement(root, job("a"), route)).toMatchObject({ kind: "reserved", request: { executorId: "private-a" } });
 expect(candidates.map(c => c.handle)).toEqual(["b", "a"]);
});

test("the executor persists the same bounded refusal it reports for an expired request", async () => {
 const root = await setup();
 const accepted = await admitPlacement(root, job("a"), options());
 if (accepted.kind !== "reserved") throw Error("missing assignment");
 const expired = { ...accepted.request, deadlineMs: Date.now() - 1 };
 await expect(runRecordedPass(root, expired, async () => { throw Error("unexpected launch"); }))
  .rejects.toMatchObject({ reason: "expired", message: "Worker request expired" });
 await expect(lookupRecordedPass(root, expired)).rejects.toMatchObject({ reason: "expired" });
});

test("legacy reservations check pending work and indexed pool generations without scanning retained history", async () => {
 const root = await setup();
 const calls = spyOn(Database.prototype, "query");
 let queries: string[];
 try {
  expect(await reservePlacement(root, { ...job("a"), executorId: "legacy" })).toBe(true);
  queries = calls.mock.calls.map(([sql]) => sql).filter(sql => sql.includes("placement_admissions"));
 } finally { calls.mockRestore(); }
 const db = await openWorkerDatabase(root, "worker-submissions.sqlite");
 try {
  const plan = queries.flatMap(sql => db.query<{ detail: string }, []>("EXPLAIN QUERY PLAN " + sql).all()).map(row => row.detail);
  expect(plan.some(detail => detail.includes("placement_generation"))).toBe(true);
  expect(plan.some(detail => detail.includes("pending"))).toBe(true);
  expect(plan.filter(detail => detail.startsWith("SCAN ") && !detail.includes("pending"))).toEqual([]);
 } finally { db.close(); }
});
