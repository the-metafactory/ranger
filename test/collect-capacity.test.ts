import { expect, test } from "bun:test";
import { mkdtemp, realpath, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { acquireCapacity } from "../src/remote-test/capacity.ts";
import { collectCapacity, verifyLinuxAdmission } from "../src/remote-test/collect-capacity.ts";
import { sampleRefusal } from "../src/remote-test/placement.ts";

const identity = { hostId: "one", executorId: "worker", repository: "github:github.com/example/repo" };
const urls = ["http://127.0.0.1:4011/", "http://127.0.0.1:4011/ready"];
const resources = { freeCores: 2, freeMemoryBytes: 3 * 1024 ** 3 };
const linux = { workerFreeCores: 2, workerFreeMemoryBytes: 1.5 * 1024 ** 3 };
const worker = { workerCgroup: "/user.slice/worker.scope", hostOverheadBytes: 4096, workerOverheadBytes: 2048,
 workerBusyCores: 0, hierarchyVerified: true, limitsVerified: true };
const deps = {
 now: () => 2000,
 apple: async (healthUrls: readonly string[]) => ({ ...resources, healthy: JSON.stringify(healthUrls) === JSON.stringify(urls) }),
 linux: () => ({ ...resources, ...linux }),
};

async function fixture(run: (file: string, directory: string, change: (delta: object) => Promise<void>) => Promise<void>) {
 const directory = await mkdtemp(join(await realpath(tmpdir()), "capacity-"));
 const file = join(directory, "proof.json");
 const change = (delta: object) => writeFile(file, JSON.stringify({
  ...identity, capacityDirectory: directory, observedAt: 1000, validUntil: 9000, healthy: true,
  isolated: true, cleanupConfirmed: true, topology: "linux-shared", sharedTestSlotVerified: true, worker, ...delta,
 }), { mode: 0o600 });
 try { await change({}); await run(file, directory, change); }
 finally { await rm(directory, { recursive: true, force: true }); }
}

test("Linux preserves proof expiry and the test slot", () => fixture(async (file, directory) => {
 const result = await collectCapacity(file, deps);
 expect(result).toEqual({ ...identity, sample: { ...resources, linux: { ...linux, proofDigest: expect.stringMatching(/^sha256:[a-f0-9]{64}$/) }, observedAt: 1000, validUntil: 9000, healthy: true,
  isolated: true, cleanupConfirmed: true, testsIdle: true, available: true } });
 const slot = await acquireCapacity(directory);
 expect(sampleRefusal((await collectCapacity(file, deps)).sample, 2000)).toBe("busy");
 expect(await acquireCapacity(directory)).toBeNull();
 await slot!.release();
}));

test("Apple requires exclusion, health and stable capacity", () => fixture(async (file, directory, change) => {
 const apple = { topology: "apple-worker-only", healthUrls: urls, sharedTestSlotVerified: undefined, worker: undefined };
 await change(apple);
 await expect(collectCapacity(file, deps)).rejects.toThrow();
 await change({ ...apple, remoteTestsDisabled: true });
 expect(sampleRefusal((await collectCapacity(file, deps)).sample, 2000)).toBeUndefined();
 const unhealthy = await collectCapacity(file, { ...deps, apple: async () => ({ ...resources, healthy: false }) });
 expect(sampleRefusal(unhealthy.sample, 2000)).toBe("unavailable");
 const busy = await collectCapacity(file, { ...deps, apple: async () => { await acquireCapacity(directory); return deps.apple(urls); } });
 expect(busy.sample.available).toBe(false);
 await expect(collectCapacity(file, { ...deps, apple: async () => {
  await change({ ...apple, remoteTestsDisabled: true, isolated: false });
  return deps.apple(urls);
 } })).rejects.toThrow("Capacity proof changed");
}));

test("uncertain topology, invalid time and fabricated resources fail closed", () => fixture(async (file, _directory, change) => {
 for (const delta of [{ sharedTestSlotVerified: false }, { isolated: undefined }, { validUntil: 2000 }, { observedAt: 2001 },
  { validUntil: 31001 }, { freeCores: 20 }, { remoteTestsDisabled: true }]) {
  await change(delta);
  await expect(collectCapacity(file, deps)).rejects.toThrow();
 }
 await change({ cleanupConfirmed: false });
 expect(sampleRefusal((await collectCapacity(file, deps)).sample, 2000)).toBe("unavailable");
 let now = 2000;
 await expect(collectCapacity(file, { ...deps, now: () => now, linux: () => { now = 9000; return deps.linux(); } })).rejects.toThrow();
}));

test("both physical reserve and actual Linux worker budget must fit", () => fixture(async file => {
 const exact = { ...linux, freeCores: 2, freeMemoryBytes: 2.5 * 1024 ** 3 };
 for (const delta of [{}, { workerFreeCores: 1 }, { workerFreeMemoryBytes: linux.workerFreeMemoryBytes - 1 },
  { freeMemoryBytes: exact.freeMemoryBytes - 1 }, { freeCores: 1 }]) {
  const result = await collectCapacity(file, { ...deps, linux: policy => {
   expect(policy).toEqual(worker);
   return { ...exact, ...delta };
  } });
  expect(sampleRefusal(result.sample, 2000)).toBe(Object.keys(delta).length ? "capacity" : undefined);
  expect(JSON.stringify(result)).not.toContain(worker.workerCgroup);
 }
}));

test("Linux evidence must cover overhead, competition, actual hierarchy and enforcement", () => fixture(async (file, _dir, change) => {
 for (const key of Object.keys(worker)) {
  await change({ worker: { ...worker, [key]: undefined } });
  await expect(collectCapacity(file, deps)).rejects.toThrow();
 }
 for (const evidence of [undefined, { ...worker, limitsVerified: false }, { ...worker, hierarchyVerified: false },
  { ...worker, workerOverheadBytes: worker.hostOverheadBytes + 1 }]) {
  await change({ worker: evidence });
  await expect(collectCapacity(file, deps)).rejects.toThrow();
 }
}));

test("the receiver remeasures against the held slot and exact proof without extending it", () => fixture(async (file, directory, change) => {
 const proofDigest = (await collectCapacity(file, deps)).sample.linux!.proofDigest;
 const held = { ...identity, capacityDirectory: directory, observedAt: 1000, validUntil: 9000, proofDigest };
 await expect(verifyLinuxAdmission(file, held, deps)).rejects.toThrow();
 const slot = await acquireCapacity(directory);
 try {
  await verifyLinuxAdmission(file, held, deps);
  await change({ worker: { ...worker, workerOverheadBytes: 0 } });
  await expect(verifyLinuxAdmission(file, held, deps)).rejects.toThrow("mismatch");
  await change({});
  for (const patch of [{ hostId: "other" }, { executorId: "other" }, { repository: "github:github.com/org/other" },
   { observedAt: 1001 }, { validUntil: 8999 }, { capacityDirectory: directory + "/other" }]) {
   await expect(verifyLinuxAdmission(file, { ...held, ...patch }, deps)).rejects.toThrow("mismatch");
  }
  await expect(verifyLinuxAdmission(file, held, { ...deps, linux: () => ({ ...deps.linux(), workerFreeCores: 1 }) })).rejects.toThrow();
  await expect(verifyLinuxAdmission(file, held, { ...deps, now: () => 9000 })).rejects.toThrow();
  for (const negative of [{ isolated: false }, { healthy: false }, { cleanupConfirmed: false }]) {
   await change(negative);
   await expect(verifyLinuxAdmission(file, held, deps)).rejects.toThrow();
  }
  expect(await acquireCapacity(directory)).toBeNull();
 } finally { await slot!.release(); }
}));

test("guarded host memory is explicit and bound to both Linux measurements", () => fixture(async (file, directory, change) => {
 const legacy = await collectCapacity(file, deps);
 await change({ worker: { ...worker, hostMemoryPolicy: "available" } });
 await expect(collectCapacity(file, deps)).rejects.toThrow();
 const guarded = { ...worker, hostMemoryPolicy: "guarded-available-v1" };
 await change({ worker: guarded });
 const measurements: unknown[] = [];
 const context = { ...deps, linux: async (policy: unknown) => {
  measurements.push(policy);
  return deps.linux();
 } };
 const proofDigest = (await collectCapacity(file, context)).sample.linux!.proofDigest;
 expect(proofDigest).not.toBe(legacy.sample.linux!.proofDigest);
 const held = { ...identity, capacityDirectory: directory, observedAt: 1000, validUntil: 9000, proofDigest };
 const slot = await acquireCapacity(directory);
 try {
  await verifyLinuxAdmission(file, held, context);
  await change({});
  await expect(verifyLinuxAdmission(file, held, context)).rejects.toThrow("mismatch");
  expect(measurements).toEqual([guarded, guarded]);
 } finally { await slot!.release(); }
}));

test("a guarded Linux measurement cannot outlive its proof", () => fixture(async (file, _directory, change) => {
 await change({ worker: { ...worker, hostMemoryPolicy: "guarded-available-v1" } });
 let now = 2000;
 await expect(collectCapacity(file, { ...deps, now: () => now, linux: async () => {
  await Promise.resolve();
  now = 9000;
  return deps.linux();
 } })).rejects.toThrow("Invalid capacity proof window");
}));
