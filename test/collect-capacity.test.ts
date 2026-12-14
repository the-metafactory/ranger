import { expect, test } from "bun:test";
import { mkdtemp, realpath, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { acquireCapacity } from "../src/remote-test/capacity.ts";
import { collectCapacity } from "../src/remote-test/collect-capacity.ts";
import { sampleRefusal } from "../src/remote-test/placement.ts";

const identity = { hostId: "one", executorId: "worker", repository: "github:github.com/example/repo" };
const urls = ["http://127.0.0.1:4011/", "http://127.0.0.1:4011/ready"];
const resources = { freeCores: 2, freeMemoryBytes: 3 * 1024 ** 3 };
const deps = {
 now: () => 2000,
 apple: async (healthUrls: readonly string[]) => ({ ...resources, healthy: JSON.stringify(healthUrls) === JSON.stringify(urls) }),
 linux: () => resources,
};

async function fixture(run: (file: string, directory: string, change: (delta: object) => Promise<void>) => Promise<void>) {
 const directory = await mkdtemp(join(await realpath(tmpdir()), "capacity-"));
 const file = join(directory, "proof.json");
 const change = (delta: object) => writeFile(file, JSON.stringify({
  ...identity, capacityDirectory: directory, observedAt: 1000, validUntil: 9000, healthy: true,
  isolated: true, cleanupConfirmed: true, topology: "linux-shared", sharedTestSlotVerified: true, ...delta,
 }), { mode: 0o600 });
 try { await change({}); await run(file, directory, change); }
 finally { await rm(directory, { recursive: true, force: true }); }
}

test("Linux preserves proof expiry and the test slot", () => fixture(async (file, directory) => {
 const result = await collectCapacity(file, deps);
 expect(result).toEqual({ ...identity, sample: { ...resources, observedAt: 1000, validUntil: 9000, healthy: true,
  isolated: true, cleanupConfirmed: true, testsIdle: true, available: true } });
 const slot = await acquireCapacity(directory);
 expect(sampleRefusal((await collectCapacity(file, deps)).sample, 2000)).toBe("busy");
 expect(await acquireCapacity(directory)).toBeNull();
 await slot!.release();
}));

test("Apple requires exclusion, health and stable capacity", () => fixture(async (file, directory, change) => {
 const apple = { topology: "apple-worker-only", healthUrls: urls, sharedTestSlotVerified: undefined };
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
 await expect(collectCapacity(file, { ...deps, now: () => now, linux: () => { now = 9000; return resources; } })).rejects.toThrow();
}));
