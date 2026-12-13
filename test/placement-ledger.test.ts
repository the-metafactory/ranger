import { seedLegacyPending } from "./legacy-pending.ts";
import { afterEach, expect, test } from "bun:test";
import { randomUUID } from "node:crypto";
import { chmod, mkdtemp, readFile, readdir, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { advancePlacement, listPlacementObservations, listPlacements, listScopePlacements, lookupJobPlacement, lookupPlacement, markDisconnected, matchesPlacementLookup, recordPlacementRefusal, releasePlacement, reservePlacement, type PlacementIntent } from "../src/remote-test/placement.ts";
import { openWorkerDatabase, workerRequestDigest } from "../src/remote-test/worker-ledger.ts";
import type { WorkerRequest } from "../src/remote-test/worker-request.ts";

const roots: string[] = [];
afterEach(async () => {
 for (const root of roots.splice(0)) await rm(root, { recursive: true, force: true });
});
const database = "worker-submissions.sqlite";
const identity = { attemptId: "attempt-A", sessionId: "session-A" };
const scope = { generation: 3, repository: "github:github.com/example/project", scopeId: "sha256:" + "a".repeat(64) };
const request = (executorId = "localbox"): WorkerRequest => ({
 ...scope, version: 1, jobId: randomUUID(), executorId, base: "main", recordedBase: "a".repeat(40), fetchedBaseTip: null,
 sourceDigest: "sha256:" + "b".repeat(64), sourceBytes: 5, deadlineMs: Date.now() + 60_000,
 prompt: "private briefing text", author: { name: "Worker", email: "worker@example.test" },
});
async function setup() {
 const root = await mkdtemp(join(tmpdir(), "placement-"));
 roots.push(root);
 return root;
}

test("competing writers keep an immutable target through release, handover and a later generation", async () => {
 const root = await setup();
 const jobs = [request(), request("peer")];
 const accepted = await Promise.all(jobs.map(job => reservePlacement(root, job, identity)));
 expect(accepted.filter(Boolean)).toHaveLength(1);
 const winner = jobs[accepted.indexOf(true)];
 const loser = jobs[accepted.indexOf(false)];
 const current = () => lookupPlacement(root, winner.jobId);
 expect(await current()).toMatchObject({ status: "pending", executorId: winner.executorId, requestDigest: workerRequestDigest(winner), ...identity });
 expect(await reservePlacement(root, winner, identity)).toBe(false);
 expect(await releasePlacement(root, { ...winner, prompt: "wrong" }, "receipt")).toBe(false);
 expect(await reservePlacement(root, { ...loser, generation: 4 }, { attemptId: "retry", sessionId: "new" })).toBe(false);
 expect(await releasePlacement(root, winner, "receipt")).toBe(true);
 expect(await current()).toMatchObject({ status: "receipt" });
 expect(await reservePlacement(root, winner, identity)).toBe(false);
 expect(await reservePlacement(root, loser, identity)).toBe(false);
 expect(await reservePlacement(root, loser)).toBe(false);
 expect(await reservePlacement(root, { ...loser, scopeId: "sha256:" + "e".repeat(64) }, identity)).toBe(false);
 expect(await reservePlacement(root, request(winner.executorId), { ...identity, mode: "auto" })).toBe(false);
 const next = request(winner.executorId);
 expect(await reservePlacement(root, next, { ...identity, sessionId: "session-B" })).toBe(true);
 expect(await releasePlacement(root, winner, "refused")).toBe(false);
 expect(await releasePlacement(root, next, "refused")).toBe(true);
 const records = await listPlacements(root, identity.attemptId);
 expect(records.map(r => [r.jobId, r.sessionId, r.status])).toEqual([[winner.jobId, identity.sessionId, "receipt"], [next.jobId, "session-B", "refused"]]);
 const retry = { ...loser, generation: 4 };
 expect(await reservePlacement(root, retry, identity)).toBe(false);
 expect(await reservePlacement(root, retry, { attemptId: "retry", sessionId: "new" })).toBe(true);
 expect(await releasePlacement(root, retry, "not-sent")).toBe(true);
 expect(await reservePlacement(root, request(winner.executorId), identity)).toBe(false);
 expect(await listPlacements(root, identity.attemptId)).toEqual(records);
 expect((await readFile(join(root, database))).toString()).not.toContain(winner.prompt);
});

test("refused before launch retains released decisions without creating an attempt or fabricating sample time", async () => {
 const root = await setup();
 const refusal = {
  ...scope, mode: "auto", requestId: "decision-1",
  targets: [
   { executorId: "first", alias: "Alpha", decision: "refused", reason: "excluded" },
   { executorId: "other", decision: "refused", reason: "stale", validUntil: 12345 },
  ],
 } as const;
 expect(await lookupPlacement(root, refusal.requestId)).toBeNull();
 expect(await readdir(root)).toEqual([]);
 expect(await recordPlacementRefusal(root, refusal)).toBe(true);
 expect(await recordPlacementRefusal(root, refusal)).toBe(false);
 expect(await lookupPlacement(root, refusal.requestId)).toEqual({ ...refusal, sequence: 1, status: "refused" });
 expect(await reservePlacement(root, request(), { ...identity, requestId: refusal.requestId })).toBe(false);
 const job = request();
 const intent: PlacementIntent = {
  ...identity, requestId: "decision-2", mode: "auto",
  targets: [...refusal.targets, { executorId: job.executorId, alias: "Beta", decision: "selected", observedAt: Date.now(), validUntil: Date.now() + 60_000 }],
 };
 expect(await reservePlacement(root, job, intent)).toBe(true);
 expect(await lookupPlacement(root, "decision-2")).toMatchObject({ ...intent, jobId: job.jobId, status: "pending" });
 expect(await releasePlacement(root, job, "receipt")).toBe(true);
 expect(await reservePlacement(root, request(), intent)).toBe(false);
 const records = await listScopePlacements(root, scope.repository, scope.scopeId);
 expect(records.map(r => r.requestId)).toEqual([refusal.requestId, "decision-2"]);
 expect(records[1].sequence).toBeGreaterThan(records[0].sequence);
 expect(await lookupJobPlacement(root, job.jobId)).toEqual(records[1]);
 expect(await lookupPlacement(root, refusal.requestId)).toEqual({ ...refusal, sequence: 1, status: "refused" });
});

test("exact targets, bounded reasons, valid clocks and private reads", async () => {
 const root = await setup();
 const job = request();
 const target = { executorId: job.executorId, decision: "selected" } as const;
 for (const invalid of [{ ...target, executorId: "another" }, { ...target, alias: "/private" },
  { ...target, observedAt: 3, validUntil: 2 }, { ...target, reason: "raw log" }]) {
  await expect(reservePlacement(root, job, { targets: [invalid] })).rejects.toThrow();
 }
 expect(await reservePlacement(root, job)).toBe(true);
 expect(await lookupPlacement(root, job.jobId)).toEqual({
  ...scope, requestId: job.jobId, jobId: job.jobId, requestDigest: workerRequestDigest(job), mode: "default", sequence: 1,
  executorId: job.executorId, status: "pending", targets: [target],
 });
 await chmod(join(root, database), 0o644);
 await expect(lookupPlacement(root, job.jobId)).rejects.toThrow();
});

test("an older unresolved scope blocks submission and can still be released without backfilling a decision", async () => {
 const root = await setup();
 const job = request();
 expect(await matchesPlacementLookup(root, job)).toBe(false);
 expect(await readdir(root)).toEqual([]);
 const verify = async () => {
  expect(await matchesPlacementLookup(root, job)).toBe(true);
  expect(await matchesPlacementLookup(root, { ...job, executorId: "other" })).toBe(false);
  expect(await matchesPlacementLookup(root, { ...job, scopeId: "sha256:" + "d".repeat(64) })).toBe(false);
  expect(await matchesPlacementLookup(root, { ...job, jobId: randomUUID() })).toBe(false);
 };
 await seedLegacyPending(root, job);
 await verify();
 expect(await lookupPlacement(root, job.jobId)).toBeNull();
 expect(await reservePlacement(root, request(), identity)).toBe(false);
 expect(await releasePlacement(root, job, "receipt")).toBe(true);
 expect(await lookupPlacement(root, job.jobId)).toBeNull();
 expect(await reservePlacement(root, job, identity)).toBe(false);
 expect(await reservePlacement(root, request(), identity)).toBe(true);
 await verify();
});

test("an expired or future selected sample cannot admit work or consume a pending slot", async () => {
 const root = await setup();
 const job = request();
 const selected = { executorId: job.executorId, decision: "selected" } as const;
 for (const timing of [{ validUntil: Date.now() - 1 }, { observedAt: Date.now() + 60_000 }]) {
  expect(await reservePlacement(root, job, { targets: [{ ...selected, ...timing }] })).toBe(false);
 }
 expect(await lookupJobPlacement(root, job.jobId)).toBeNull();
 expect(await reservePlacement(root, job)).toBe(true);
});

test("a failed placement insert rolls back its pending claim", async () => {
 const root = await setup();
 const first = request();
 expect(await reservePlacement(root, first)).toBe(true);
 expect(await releasePlacement(root, first, "not-sent")).toBe(true);
 const db = await openWorkerDatabase(root, database);
 try {
  db.run("CREATE TRIGGER reject_write BEFORE INSERT ON placements BEGIN SELECT RAISE(ABORT,'write denied'); END");
  await expect(reservePlacement(root, request())).rejects.toThrow("write denied");
  expect(db.query("SELECT job FROM pending").all()).toEqual([]);
 } finally { db.close(); }
});

test("older pages remain reachable through both exclusive sequence cursors", async () => {
 const root = await setup();
 for (let i = 0; i < 101; i++) {
  const job = request();
  await reservePlacement(root, job, identity);
  await releasePlacement(root, job, "receipt");
 }
 for (const page of [
  (before?: number) => listPlacements(root, identity.attemptId, before),
  (before?: number) => listScopePlacements(root, scope.repository, scope.scopeId, before),
 ]) {
  const latest = await page();
  expect(latest).toHaveLength(100);
  const older = await page(latest[0].sequence);
  expect(older.map(record => record.sequence)).toEqual([1]);
  expect(await page(older[0].sequence)).toEqual([]);
 }
});

test("dashboard reads the latest decision per authorized scope, including a refusal without an attempt", async () => {
 const root = await setup();
 const scopes = [scope];
 expect(await listPlacementObservations(root, scopes)).toBeUndefined();
 await recordPlacementRefusal(root, { ...scope, requestId: "declined", mode: "default",
  targets: [{ executorId: "worker", decision: "refused", reason: "policy" }] });
 expect((await listPlacementObservations(root, scopes))?.map(({ record }) => record.requestId)).toEqual(["declined"]);
 for (let i = 0; i < 129; i++) {
  await recordPlacementRefusal(root, { ...scope, requestId: randomUUID(), mode: "default",
   targets: [{ executorId: "worker", decision: "refused", reason: "policy" }] });
 }
 const jobs = [request(), request(), request()];
 for (const job of jobs) {
  await reservePlacement(root, job, job === jobs[2] ? { ...identity, sessionId: "another" } : identity);
  await releasePlacement(root, job, "receipt");
 }
 const read = await listPlacementObservations(root, scopes);
 expect(read?.map(({ record }) => record.requestId)).toEqual([jobs[2].jobId]);
 expect(await listPlacementObservations(root, [{ ...scope, repository: "github:github.com/another/project" }])).toEqual([]);
});

test("a late refusal cannot hide an unresolved assignment or advance generation authority", async () => {
 const root = await setup();
 const job = request();
 await reservePlacement(root, job, identity);
 const decide = (requestId: string, generation?: number) => recordPlacementRefusal(root, {
  ...scope, requestId, generation, mode: "default", targets: [{ executorId: "worker", decision: "refused", reason: "policy" }],
 });
 const read = async (generation?: number) =>
  (await listPlacementObservations(root, [{ ...scope, generation }]))?.map(({ record }) => record.requestId);
 await decide("old", scope.generation - 1);
 expect(await read(scope.generation)).toEqual([job.jobId]);
 expect(await read()).toEqual([]);
 await decide("before-attempt");
 expect(await read()).toEqual(["before-attempt"]);
 expect(await read(scope.generation)).toEqual([job.jobId, "before-attempt"]);
 await decide("current", scope.generation);
 await decide("newer", scope.generation + 1);
 expect(await read(scope.generation)).toEqual([job.jobId, "current"]);
 expect(await read(scope.generation + 1)).toEqual(["newer"]);
});

test("a retry without a decision cannot resurrect a generationless refusal superseded by an assignment", async () => {
 const root = await setup();
 const { repository, scopeId, generation } = scope;
 await recordPlacementRefusal(root, { repository, scopeId, requestId: "superseded", mode: "default",
  targets: [{ executorId: "worker", decision: "refused", reason: "policy" }] });
 const accepted = request();
 expect(await reservePlacement(root, accepted, identity)).toBe(true);
 expect(await releasePlacement(root, accepted, "receipt")).toBe(true);
 expect(await listPlacementObservations(root, [{ ...scope, generation: generation + 1 }])).toEqual([]);
 expect(await listPlacementObservations(root, [{ repository, scopeId }])).toEqual([]);
});

test("the authorized batch carries only matching progress and still reads a ledger predating progress", async () => {
 const root = await setup();
 const first = request();
 const next = { ...request(), scopeId: "sha256:" + "c".repeat(64) };
 for (const job of [first, next]) {
  await reservePlacement(root, job);
  await markDisconnected(root, job);
 }
 const batch = () => listPlacementObservations(root, [first, next]);
 const captured = await batch();
 expect(captured?.map(row => row.progress?.stage)).toEqual(["disconnected", "disconnected"]);
 const db = await openWorkerDatabase(root, database);
 try {
  db.query("UPDATE placement_progress SET digest=? WHERE job=?").run(first.sourceDigest, first.jobId);
  expect((await batch())?.map(row => row.progress?.stage)).toEqual([undefined, "disconnected"]);
  db.run("DROP TABLE placement_progress");
  expect((await batch())?.map(row => row.progress)).toEqual([null, null]);
 } finally { db.close(); }
});

test("only the current owner can reject an exact unadopted receipt, including on an older ledger", async () => {
 const root = await setup();
 const owner = { ...scope, ...identity };
 const revision = "d".repeat(40);
 const receipt = "sha256:" + "e".repeat(64);
 const complete = async () => {
  const job = request();
  expect(await reservePlacement(root, job, identity)).toBe(true);
  expect(await releasePlacement(root, job, "receipt", { revision, receipt })).toBe(true);
  return { rejectedJob: job.jobId, requestDigest: workerRequestDigest(job), receipt };
 };
 const first = await complete();
 const db = await openWorkerDatabase(root, database);
 try { db.run("DROP TABLE IF EXISTS placement_rejections"); } finally { db.close(); }
 const stage = async () => (await listPlacementObservations(root, [scope]))?.[0].progress?.stage;
 expect(await stage()).toBe("receipt");
 for (const change of [{ attemptId: "wrong" }, { sessionId: "wrong" }, { generation: 4 }]) {
  expect(await advancePlacement(root, { ...owner, ...change }, revision, first)).toBe(false);
 }
 for (const change of [{ requestDigest: scope.scopeId }, { receipt: scope.scopeId }, { rejectedJob: randomUUID() }]) {
  expect(await advancePlacement(root, owner, revision, { ...first, ...change })).toBe(false);
 }
 expect(await advancePlacement(root, owner, "f".repeat(40), first)).toBe(false);
 expect(await advancePlacement(root, owner, revision, first)).toBe(true);
 expect(await advancePlacement(root, owner, revision, first)).toBe(false);
 expect(await advancePlacement(root, owner, revision, { adoptedJob: first.rejectedJob })).toBe(false);
 expect(await stage()).toBe("rejected");
 const next = await complete();
 expect(await advancePlacement(root, owner, revision, first)).toBe(false);
 expect(await stage()).toBe("receipt");
 expect(await advancePlacement(root, owner, revision, { adoptedJob: next.rejectedJob })).toBe(true);
 expect(await advancePlacement(root, owner, revision, next)).toBe(false);
 expect(await advancePlacement(root, owner, revision, "verified")).toBe(true);
 expect(await advancePlacement(root, owner, revision, next)).toBe(false);
 expect(await stage()).toBe("verified");
});
