import { mkdtemp, rm, writeFile, readFile, stat } from "node:fs/promises";
import { tmpdir } from "node:os";
import { withProbeSockets } from "./probes/apple-sockets.ts";
import { appleProbeCapacity } from "./probes/apple-capacity.ts";
import { checkGuestLimits } from "./probes/apple-guest.ts";
import { expect, test } from "bun:test";
import { join } from "node:path";

test("the synthetic worker probe refuses ambiguous engine arguments before calling an engine", () => {
 for (const args of [["invalid", "--apple"], ["invalid", "--apple", "relative"], ["invalid", "--unknown"]]) {
  const result = Bun.spawnSync([process.execPath, join(import.meta.dir, "probes/worker-container.ts"), ...args], {
   env: { PATH: "/nonexistent", HOME: "/nonexistent" },
  });
  expect(result.exitCode).not.toBe(0);
  expect(result.stderr.toString()).toContain("Usage: worker-container");
 }
});

test("Apple probe requires a fresh reading for the shared slot with VM overhead already reserved", () => {
 const sample = { observedAt: 5000, validUntil: 90000, healthy: true, isolated: true, available: true,
  testsIdle: true, cleanupConfirmed: true, freeCores: 2, freeMemoryBytes: 2.5 * 1024 ** 3 };
 const capacityDirectory = "/private/slot";
 const input = { capacityDirectory, sample };
 expect(appleProbeCapacity(input, 6000)).toEqual({ capacityDirectory, capacityValidUntil: 35000 });
 expect(() => appleProbeCapacity(input, 35000)).toThrow();
 expect(() => appleProbeCapacity({ ...input, capacityDirectory: "relative" }, 6000)).toThrow();
 for (const change of [{ healthy: false }, { isolated: false }, { testsIdle: false }, { cleanupConfirmed: false },
  { freeCores: 1 }, { available: false }, { validUntil: 6000 }, { observedAt: 6001 }, { freeMemoryBytes: sample.freeMemoryBytes - 1 }]) {
  expect(() => appleProbeCapacity({ ...input, sample: { ...sample, ...change } }, 6000)).toThrow();
 }
});

test("probe teardown preserves a foreign socket replacement outside the disposable checkout", async () => {
 const parent = await mkdtemp(join(tmpdir(), "probe-test-"));
 try {
  const foreign = join(parent, "sockets", "foreign");
  await expect(withProbeSockets(join(parent, "sockets"), async () => {
   await writeFile(foreign, "foreign");
   throw Error("cleanup uncertain");
  })).rejects.toThrow("reconcile");
  expect(await readFile(foreign, "utf8")).toBe("foreign");
  const empty = join(parent, "empty");
  await withProbeSockets(empty, async () => {});
  await expect(stat(empty)).rejects.toMatchObject({ code: "ENOENT" });
 } finally {
  await rm(parent, { recursive: true, force: true });
 }
});

test("Apple guest verification rejects missing evidence and weaker resource limits", () => {
 const fixture: Record<string, string> = {
  "/proc/self/status": "Uid:\t10001\t10001\t10001\t10001\nGid:\t10001\t10001\t10001\t10001\nCapEff:\t0000000000000000\nNoNewPrivs:\t1\n",
  "/proc/self/mounts": "/dev/root / ext4 ro,nosuid 0 0\n",
  "/proc/net/dev": "Inter-| Receive | Transmit\n face |bytes |bytes\n lo: 0 0 0 0\n",
  "/sys/fs/cgroup/cpu.max": "200000 100000",
  "/sys/fs/cgroup/memory.max": "1610612736",
  "/sys/fs/cgroup/memory.swap.max": "0",
  "/sys/fs/cgroup/pids.max": "256",
 };
 const limits = { cpuCores: 2, memoryBytes: 1610612736, pids: 256, uid: 10001, gid: 10001 };
 const verify = (changes: Record<string, string>) => checkGuestLimits(path => changes[path] ?? fixture[path], limits);
 expect(() => verify({})).not.toThrow();
 for (const file of Object.keys(fixture)) expect(() => verify({ [file]: "" })).toThrow();
 expect(() => verify({ "/proc/net/dev": fixture["/proc/net/dev"] + " eth0: 0 0 0 0" })).toThrow();
 for (const [file, value] of [["cpu.max", "200001 100000"], ["memory.max", "1610612737"], ["memory.swap.max", "1"], ["pids.max", "max"]]) {
  expect(() => verify({ ["/sys/fs/cgroup/" + file]: value })).toThrow();
 }
 expect(() => verify({ "/proc/self/status": fixture["/proc/self/status"].replace("NoNewPrivs:\t1", "NoNewPrivs:\t0") })).toThrow();
});
