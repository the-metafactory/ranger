import { expect, test } from "bun:test";
import { checkLinuxReclaim } from "./probes/linux-reclaim.ts";

const gib = 1024 ** 3;
const page = 4096;
const now = 50000;

function trace() {
 return [0, 1, 2].map(i => ({
  measuredAt: now - 2000 + i * 1000, hostId: "worker", bootId: "b540c802-fd76-47ff-bcf9-abaf48d26c04", workerCgroup: "/worker",
  pageBytes: page, hostOverheadBytes: gib / 2, totalBytes: 8 * gib,
  freeBytes: (i ? 3 : 1) * gib, availableBytes: 5 * gib,
  pgsteal_file: 7 + (i ? 2 * gib / page : 0), pswpin: 5, pswpout: 3, oom_kill: 1, pgscan_direct: 9,
  sample: {
   observedAt: now - 3000, validUntil: now + 1000,
   healthy: true, isolated: true, available: true, testsIdle: true, cleanupConfirmed: true,
   freeMemoryBytes: (i ? 2.5 : 0.5) * gib, freeCores: 2,
   linux: { proofDigest: "sha256:" + "a".repeat(64), workerFreeCores: 2, workerFreeMemoryBytes: 1.5 * gib },
  },
 }));
}

test("observed reclaim covers the exact deficit and both readings pass placement", () => {
 expect(checkLinuxReclaim(trace(), now)).toEqual({ deficitBytes: 2 * gib, reclaimedPages: 2 * gib / page });
});

test("refuse unrelated frees, late steals, counter resets, pressure and unsafe inputs", () => {
 for (const change of [
  { pgsteal_file: 7 }, { pgsteal_file: 6 }, { pgsteal_file: 7 + 2 * gib / page - 1 },
  { pgsteal_file: undefined }, { pgsteal_file: 2 ** 53 }, { pswpin: 4 }, { pswpout: 4 },
  { pgscan_direct: 10 }, { oom_kill: 2 }, { pageBytes: 1 }, { totalBytes: gib },
  { hostId: "other" }, { workerCgroup: "/other" }, { hostOverheadBytes: 0 },
  { bootId: "a540c802-fd76-47ff-bcf9-abaf48d26c04" },
 ]) {
  const rows = trace();
  Object.assign(rows[1], change);
  expect(() => checkLinuxReclaim(rows, now)).toThrow();
 }
});

test("require fresh ordered evidence from the same policy across the whole window", () => {
 for (const change of [
  { observedAt: now - 30000 }, { observedAt: now - 1000 }, { observedAt: now + 1 },
  { validUntil: now }, { validUntil: now + 30000 }, { linux: undefined },
 ]) {
  const rows = trace();
  for (const row of rows) Object.assign(row.sample, change);
  expect(() => checkLinuxReclaim(rows, now)).toThrow();
 }
 const rows = trace();
 rows[2].sample.linux.proofDigest = "sha256:" + "b".repeat(64);
 expect(() => checkLinuxReclaim(rows, now)).toThrow();
 expect(() => checkLinuxReclaim(trace().slice(0, 2), now)).toThrow();
});

test("no credit for lost headroom, estimated availability, or an inconsistent deduction", () => {
 for (const i of [1, 2]) {
  for (const field of ["freeBytes", "availableBytes"] as const) {
   const rows = trace();
   rows[i][field] = 3 * gib - page;
   expect(() => checkLinuxReclaim(rows, now)).toThrow();
   rows[i].sample.freeMemoryBytes -= page;
   expect(() => checkLinuxReclaim(rows, now)).toThrow();
  }
 }
});

test("worker headroom, CPU and test exclusion remain independent vetoes", () => {
 for (const i of [0, 1, 2]) {
  const rows = trace();
  const sample = rows[i].sample;
  sample.linux.workerFreeMemoryBytes--;
  expect(() => checkLinuxReclaim(rows, now)).toThrow();
  sample.linux.workerFreeMemoryBytes++;
  sample.freeCores--;
  expect(() => checkLinuxReclaim(rows, now)).toThrow();
  sample.freeCores++;
  sample.testsIdle = false;
  expect(() => checkLinuxReclaim(rows, now)).toThrow();
 }
});

test("measurements must be ordered inside a single proof window", () => {
 for (const [index, measuredAt] of [[0, now - 3001], [1, now - 2000], [1, now - 2001], [2, now + 1]]) {
  const rows = trace();
  rows[index].measuredAt = measuredAt;
  expect(() => checkLinuxReclaim(rows, now)).toThrow();
 }
});

test("a clamped baseline still requires reclaim for the full overhead", () => {
 const rows = trace();
 rows[0].freeBytes = gib / 4;
 rows[0].sample.freeMemoryBytes = 0;
 expect(() => checkLinuxReclaim(rows, now)).toThrow();
 for (const row of rows.slice(1)) row.pgsteal_file = 7 + 2.75 * gib / page;
 expect(checkLinuxReclaim(rows, now).deficitBytes).toBe(2.75 * gib);
});
