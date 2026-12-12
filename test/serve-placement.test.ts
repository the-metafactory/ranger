import { afterEach, expect, spyOn, test } from "bun:test";
import { randomUUID } from "node:crypto";
import { chmodSync, mkdtempSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { loadConfig } from "../src/config.ts";
import { frontierCacheKey } from "../src/frontier-cache.ts";
import { Journal } from "../src/journal.ts";
import * as ledger from "../src/remote-test/placement.ts";
import * as evidence from "../src/remote-test/placement-evidence.ts";
import { markDisconnected, recordPlacementRefusal, releasePlacement, reservePlacement } from "../src/remote-test/placement.ts";
import { openWorkerDatabase, workerScopeId } from "../src/remote-test/worker-ledger.ts";
import type { WorkerRequest } from "../src/remote-test/worker-request.ts";
import { ServeReader, servedMaps, stateFromJournal } from "../src/serve.ts";
import { dashboardWithPlacement } from "../src/serve-placement.ts";

const repo = "example/project";
const repository = "github:github.com/example/project";
const disposals: (() => void)[] = [];
afterEach(() => {
 for (const dispose of disposals.splice(0)) dispose();
});

function fixture() {
 const root = mkdtempSync(join(tmpdir(), "ranger-placement-state-"));
 const journalPath = join(root, "test.sqlite");
 const configPath = join(root, "test.yaml");
 const workerBackend = { kind: "ssh", stateRoot: root, configFile: join(root, "target.json") };
 writeFileSync(configPath, JSON.stringify({
  maps: [{ repo, root: 1, walk: "full", workerBackend, nodes: ["7", "8", "9"], skip: ["9"] }],
  state: { journalPath },
 }));
 const { config } = loadConfig(configPath, {});
 const maps = servedMaps(config);
 const reader = new ServeReader(config, maps, journalPath);
 const journal = new Journal(journalPath);
 disposals.push(() => { journal.close(); rmSync(root, { recursive: true }); });
 const state = () => dashboardWithPlacement(capture => stateFromJournal(config, maps, reader, new Date(), undefined, capture));
 const start = (nodeId = "7") => {
  const scopeId = workerScopeId(repository, 1, nodeId);
  journal.insertWorker({ repo, nodeId, root: 1, status: "parked" });
  const generation = journal.reserveWorker(journal.getWorker(nodeId, repo)!)!;
  const worker = journal.getWorker(nodeId, repo)!;
  const { attemptId, sessionId } = journal.liveWorkFactsFor([worker])!.get(worker)!;
  const request: WorkerRequest = {
   version: 1, jobId: randomUUID(), generation, scopeId, repository, executorId: "fixture",
   prompt: "fixture", author: { name: "Bot", email: "bot@example.org" }, base: "main",
   recordedBase: "a".repeat(40), fetchedBaseTip: null, sourceDigest: "sha256:" + "a".repeat(64),
   sourceBytes: 1, deadlineMs: Date.now() + 60_000,
  };
  return { request, identity: { attemptId, sessionId } };
 };
 return { config, reader, journal, root, state, start };
}

function refuse(root: string, nodeId: string, generation?: number) {
 return recordPlacementRefusal(root, {
  requestId: "refusal-" + nodeId, mode: "default", repository, scopeId: workerScopeId(repository, 1, nodeId), generation,
  targets: [{ executorId: "fixture-executor", decision: "refused", reason: "policy" }],
 });
}

test("only authorized pre-attempt refusals are released, without private details", async () => {
 const { root, state } = fixture();
 await refuse(root, "8");
 await refuse(root, "9");
 await refuse(root, "10");
 await refuse(root, "7", 2);
 const snapshot = await state();
 expect(snapshot.placement).toMatchObject({ version: 1, generatedAt: snapshot.generatedAt });
 expect(snapshot.placement?.observations).toHaveLength(1);
 expect(snapshot.placement?.observations[0]).toMatchObject({ state: "refused", targets: [{ decision: "refused", reason: "policy" }] });
 expect(snapshot.placement?.observations[0]).not.toHaveProperty("attemptId");
 for (const value of [root, "fixture-executor", "refusal-8", repository]) {
  expect(JSON.stringify(snapshot.placement)).not.toContain(value);
 }
});

test("only the latest pass with the exact journal generation, attempt and session is shown", async () => {
 const { root, state, start } = fixture();
 const { request, identity } = start();
 expect(await reservePlacement(root, request, identity)).toBe(true);
 expect(await releasePlacement(root, request, "not-sent")).toBe(true);
 expect(await reservePlacement(root, { ...request, jobId: randomUUID() }, identity)).toBe(true);
 const snapshot = await state();
 expect(snapshot.liveWorkVersion).toBe(1);
 expect(snapshot.placement?.observations).toHaveLength(1);
 expect(snapshot.placement?.observations[0]).toMatchObject(identity);
 start();
 expect((await state()).placement?.observations ?? []).toHaveLength(0);
});

test("missing or unsafe placement state leaves Live work intact and creates no files", async () => {
 const { root, state, start, reader } = fixture();
 start();
 const before = readdirSync(root);
 const first = await state();
 expect(first.liveWorkVersion).toBe(1);
 expect(first).not.toHaveProperty("placement");
 expect(readdirSync(root)).toEqual(before);
 await refuse(root, "8");
 expect((await state()).placement).toBeDefined();
 reader.lastError = "failed";
 expect(await state()).not.toHaveProperty("placement");
 reader.lastError = null;
 chmodSync(join(root, "worker-submissions.sqlite"), 0o644);
 const current = await state();
 expect(current).not.toHaveProperty("placement");
 expect(current.current).toEqual(first.current);
 expect(current.liveWorkVersion).toBe(1);
});

test("placement cannot delay the main feed behind a locked submission database", async () => {
 const { root, state, start } = fixture();
 start();
 await refuse(root, "8");
 const db = await openWorkerDatabase(root, "worker-submissions.sqlite");
 try {
  db.run("BEGIN EXCLUSIVE");
  const before = performance.now();
  const snapshot = await state();
  expect(performance.now() - before).toBeLessThan(1000);
  expect(snapshot).not.toHaveProperty("placement");
  expect(snapshot.liveWorkVersion).toBe(1);
 } finally { db.close(); }
 expect((await state()).placement?.observations).toHaveLength(1);
});

test("an unrelated attempt cannot establish a complete reading, and a non-SSH map cannot release evidence", async () => {
 const { config, root, start, state } = fixture();
 const { request, identity } = start();
 expect(await reservePlacement(root, request, { ...identity, attemptId: "unrelated" })).toBe(true);
 expect(await state()).not.toHaveProperty("placement");
 start();
 await refuse(root, "8");
 expect((await state()).placement?.observations).toHaveLength(1);
 config.maps[0].workerBackend!.kind = "container";
 expect(await state()).not.toHaveProperty("placement");
});

test("a missing frontier cannot hide workerless refusals behind a known worker", async () => {
 const { root, state, start, config, journal } = fixture();
 start();
 await refuse(root, "8");
 expect((await state()).placement?.observations[0]?.state).toBe("refused");
 delete config.maps[0].nodes;
 const incomplete = await state();
 expect(incomplete.liveWorkVersion).toBe(1);
 expect(incomplete).not.toHaveProperty("placement");
 const cache = (fetchedAt: string) => journal.setHealth(frontierCacheKey(repo, 1), JSON.stringify({
  sentinel: "s", fetchedAt, frontier: { repo, root: "1", frontier: [{
   ref: { id: "8" }, node: { id: "8", title: "Fixture", kind: "task", autonomy: "propose" },
   status: "open", assignees: [], blockedBy: [], author: "example", url: "https://example.org/8", typed: true,
  }] },
 }));
 cache(new Date(0).toISOString());
 expect(await state()).not.toHaveProperty("placement");
 cache(new Date().toISOString());
 expect((await state()).placement?.observations[0]?.state).toBe("refused");
});

test("a later stale refusal cannot displace the authorized current assignment", async () => {
 const { root, state, start } = fixture();
 const { request, identity } = start();
 expect(await reservePlacement(root, request, identity)).toBe(true);
 await refuse(root, "7", request.generation + 1);
 const result = await state();
 expect(result.placement?.observations).toHaveLength(1);
 expect(result.placement?.observations[0]).toMatchObject(identity);
});

test("a full placement reading passes batched progress to at most four concurrent validators", async () => {
 const { config, root, start, state } = fixture();
 const nodes = Array.from({ length: 128 }, (_, i) => String(100 + i));
 config.maps[0].nodes = nodes;
 const attempts: string[] = [];
 for (const nodeId of nodes) {
  const { request, identity } = start(nodeId);
  expect(await reservePlacement(root, request, identity)).toBe(true);
  if (attempts.length < 4) expect(await markDisconnected(root, request)).toBe(true);
  attempts.push(identity.attemptId);
 }
 const reads = spyOn(ledger, "listPlacementObservations");
 const validate = evidence.placementEvidence;
 let active = 0;
 let peak = 0;
 const calls = spyOn(evidence, "placementEvidence").mockImplementation(async (...args) => {
  peak = Math.max(peak, ++active);
  try {
   return await validate(...args);
  } finally { active--; }
 });
 try {
  const result = await state();
  expect(reads).toHaveBeenCalledTimes(1);
  expect(peak).toBeGreaterThan(1);
  expect(peak).toBeLessThanOrEqual(4);
  expect(calls).toHaveBeenCalledTimes(128);
  expect(calls.mock.calls.every(args => args[2] !== undefined)).toBe(true);
  expect(result.placement?.observations.filter(o => o.state === "disconnected")).toHaveLength(4);
  expect(result.placement?.observations.map(o => o.attemptId)).toEqual(attempts);
 } finally { calls.mockRestore(); reads.mockRestore(); }
});
