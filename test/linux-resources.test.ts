import { expect, test } from "bun:test";
import { linuxResources, measureLinuxResources } from "../src/remote-test/linux-resources.ts";

const root = "/sys/fs/cgroup";
const parent = root + "/user.slice";
const leaf = parent + "/worker.scope";
const mount = "38 28 0:31 / /sys/fs/cgroup rw,nosuid,nodev - cgroup2 cgroup rw\n";
const membership = "0::/user.slice/worker.scope\n";
const gib = 1024 ** 3;

const policy = { workerCgroup: "/user.slice/worker.scope", hostOverheadBytes: gib / 2, workerOverheadBytes: gib / 4, workerBusyCores: 0 };

function fixture() {
 const files = new Map([
  ["/proc/self/cgroup", membership],
  ["/proc/self/mountinfo", mount],
  ["/proc/meminfo", "MemTotal: 16777216 kB\nMemFree: 4194304 kB\nMemAvailable:    8388608 kB\n"],
  ["/sys/devices/system/cpu/online", "0-7\n"],
  ["/proc/self/status", "Name:\tbun\nCpus_allowed_list:\t0-1,4,6-7\n"],
  ["/proc/loadavg", "1.02 0.59 0.38 1/185 1031\n"],
 ]);
 for (const dir of [parent, leaf]) {
  files.set(dir + "/cpu.max", "max 100000\n");
  files.set(dir + "/memory.max", "max\n");
  files.set(dir + "/memory.high", "max\n");
  files.set(dir + "/memory.current", String(gib) + "\n");
 }
 const deps = { platform: "linux", arch: "arm64", uid: 1001, cores: 8, read(path: string) {
  const value = files.get(path);
  if (value === undefined) throw Error("Missing reading");
  return value;
 } };
 return { files, deps };
}

test("host load and reserve stay separate from a two-core worker with sufficient charged headroom", () => {
 const { files, deps } = fixture();
 files.set(leaf + "/cpu.max", "200000 100000");
 files.set(leaf + "/memory.max", String(2.75 * gib));
 expect(linuxResources(policy, deps)).toEqual({
  freeCores: 6, freeMemoryBytes: 3.5 * gib, workerFreeCores: 2, workerFreeMemoryBytes: 1.5 * gib,
 });
 files.set("/proc/meminfo", "MemTotal: 16777216 kB\nMemFree: 4194304 kB\nMemAvailable: 2097152 kB\n");
 expect(linuxResources(policy, deps).freeMemoryBytes).toBe(1.5 * gib);
 files.set("/proc/loadavg", "9.00 0.59 0.38 1/185 1031");
 expect(linuxResources(policy, deps).freeCores).toBe(0);
});

test("independent cpuset, affinity, competition and host overhead constraints", () => {
 const { deps } = fixture();
 expect(linuxResources(policy, deps).workerFreeCores).toBe(5);
 expect(linuxResources({ ...policy, workerBusyCores: 0.1 }, { ...deps, cores: 3 }).workerFreeCores).toBe(2);
 expect(linuxResources({ ...policy, workerBusyCores: 8, hostOverheadBytes: 5 * gib }, deps))
  .toMatchObject({ workerFreeCores: 0, freeMemoryBytes: 0 });
});

test("reject missing, untrusted or unmatched policy evidence", () => {
 const { deps } = fixture();
 for (const change of [{ workerCgroup: "/other.scope" }, { workerCgroup: "/" }, { workerCgroup: undefined },
  { workerBusyCores: undefined }, { workerBusyCores: NaN }, { workerBusyCores: -0.1 }, { hostOverheadBytes: -1 },
  { workerOverheadBytes: Infinity }, { workerOverheadBytes: 1.2 }]) {
  expect(() => linuxResources({ ...policy, ...change } as typeof policy, deps)).toThrow();
 }
});

test("the tightest CPU quota and memory headroom apply across the entire hierarchy", () => {
 const { files, deps } = fixture();
 files.set(parent + "/cpu.max", "490000 100000\n");
 files.set(leaf + "/cpu.max", "150000 25000\n");
 files.set(parent + "/memory.max", String(5 * gib));
 files.set(parent + "/memory.current", String(2 * gib));
 files.set(leaf + "/memory.high", String(5 * gib));
 expect(linuxResources(policy, deps)).toMatchObject({ workerFreeCores: 4, workerFreeMemoryBytes: 2.75 * gib });
 files.set(leaf + "/memory.high", String(3 * gib));
 expect(linuxResources(policy, deps).workerFreeMemoryBytes).toBe(1.75 * gib);
 files.set(leaf + "/cpu.max", "150000 100000");
 files.set(parent + "/memory.current", String(6 * gib));
 expect(linuxResources(policy, deps)).toMatchObject({ workerFreeCores: 1, workerFreeMemoryBytes: 0 });
});

test("unsupported host identities and invalid parallelism fail closed", () => {
 const { deps } = fixture();
 for (const change of [{ platform: "darwin" }, { arch: "x64" }, { uid: 0 }, { uid: undefined }, { uid: -1 }, { cores: 0 }, { cores: NaN }]) {
  expect(() => linuxResources(policy, { ...deps, ...change })).toThrow();
 }
});

test.each([
 ["/sys/devices/system/cpu/online", "0-2,2-4"],
 ["/proc/self/status", "Cpus_allowed_list: 3-0"],
 ["/proc/self/status", "Cpus_allowed_list: 0-5,7-10"],
 ["/proc/self/status", "Cpus_allowed_list: 1\nCpus_allowed_list: 2"],
 ["/proc/self/cgroup", "0::/\n"],
 ["/proc/self/cgroup", "0::/user.slice/../escape\n"],
 ["/proc/self/cgroup", membership + "1:cpu:/legacy\n"],
 ["/proc/self/mountinfo", mount.replace("cgroup2", "cgroup")],
 ["/proc/self/mountinfo", mount.replace(" / ", " /delegated ")],
 ["/proc/self/mountinfo", mount + mount.replace(root, leaf)],
 ["/proc/meminfo", "MemAvailable: 1024 MB\n"],
 ["/proc/meminfo", "MemAvailable: 1 kB\nMemAvailable: 2 kB\n"],
 ["/proc/meminfo", "MemAvailable: 9007199254740991 kB\n"],
 ["/proc/loadavg", "NaN 1 1 1/1 1"],
 [parent + "/cpu.max", "max 0"],
 [leaf + "/cpu.max", "0 100000"],
 [parent + "/cpu.max", "max 100000 extra"],
 [parent + "/memory.max", "-1"],
 [leaf + "/memory.high", "1.5"],
 [parent + "/memory.current", "max"],
])("invalid evidence at %s fails closed", (path, value) => {
 const { files, deps } = fixture();
 files.set(path, value);
 expect(() => linuxResources(policy, deps)).toThrow();
});

test("missing ancestor controls and cgroup migration invalidate the reading", () => {
 const { files, deps } = fixture();
 files.delete(parent + "/memory.max");
 expect(() => linuxResources(policy, deps)).toThrow("Missing reading");
 files.set(parent + "/memory.max", "max");
 let reads = 0;
 expect(() => linuxResources(policy, { ...deps, read(path) {
  if (path === "/proc/self/cgroup" && ++reads === 2) return "0::/other";
  return deps.read(path);
 } })).toThrow();
});

test("changed effective affinity within a sample is refused", () => {
 const { deps } = fixture();
 let reads = 0;
 expect(() => linuxResources(policy, { ...deps, read(path) {
  if (path === "/proc/self/status" && ++reads === 2) return "Cpus_allowed_list: 0-4";
  return deps.read(path);
 } })).toThrow();
});

test("reject impossible host memory readings even if the smaller value fits", () => {
 const { deps, files } = fixture();
 files.set("/proc/meminfo", "MemTotal: 4096 kB\nMemFree: 2048 kB\nMemAvailable: 8192 kB\n");
 expect(() => linuxResources(policy, deps)).toThrow();
});

const guarded = { ...policy, hostMemoryPolicy: "guarded-available-v1" as const };
const counters = ["pgscan_direct", "pgscan_kswapd", "pswpin", "pswpout", "oom_kill"];
const vmstat = counters.map(k => k + " 10\n").join("");

function guardedFixture() {
 const { files, deps } = fixture();
 files.set("/proc/vmstat", vmstat);
 files.set("/proc/meminfo", "MemTotal: 8388608 kB\nMemFree: 1048576 kB\nMemAvailable: 5242880 kB\n");
 let clock = 0;
 return { files, measure: (during = () => {}, elapsed = 1000) => measureLinuxResources(guarded, deps, {
  now: () => clock, wait: async ms => { expect(ms).toBeGreaterThanOrEqual(1000); clock += elapsed; during(); },
 }) };
}

test("guarded availability credits half the gap only on the host and keeps both overhead deductions", async () => {
 const { files, measure } = guardedFixture();
 files.set(parent + "/memory.max", String(1.5 * gib));
 expect(await measure()).toMatchObject({ freeMemoryBytes: 2.5 * gib, workerFreeMemoryBytes: gib / 4 });
 const plain = fixture();
 plain.files.set("/proc/meminfo", files.get("/proc/meminfo")!);
 expect((await measureLinuxResources(policy, plain.deps)).freeMemoryBytes).toBe(gib / 2);
});

test("guarded readings retain the lower headroom on each axis and cap credit at available", async () => {
 const { files, measure } = guardedFixture();
 files.set(parent + "/cpu.max", "100000 100000");
 files.set(parent + "/memory.high", String(3 * gib));
 expect(await measure(() => {
  files.set("/proc/meminfo", "MemTotal: 8388608 kB\nMemFree: 4194304 kB\nMemAvailable: 2097152 kB\n");
  files.set(parent + "/cpu.max", "max 100000");
  files.set(parent + "/memory.high", "max");
  files.set("/proc/loadavg", "5.01 0.59 0.38 1/185 1031");
 })).toEqual({ freeCores: 2, workerFreeCores: 1, freeMemoryBytes: 1.5 * gib, workerFreeMemoryBytes: 1.75 * gib });
});

test("new scans, swap, OOM kills, resets and malformed vmstat refuse guarded measurements", async () => {
 for (const key of counters) {
  for (const value of ["11", "9", "-1", "1.0", "9007199254740992", "10\n" + key + " 10", ""]) {
   const { files, measure } = guardedFixture();
   await expect(measure(() => { files.set("/proc/vmstat", vmstat.replace(key + " 10", key + " " + value)); })).rejects.toThrow();
  }
 }
 const { files, measure } = guardedFixture();
 files.delete("/proc/vmstat");
 await expect(measure()).rejects.toThrow();
});

test("refuse uncertain measurement duration and changed physical memory", async () => {
 for (const elapsed of [999, 3001, NaN]) await expect(guardedFixture().measure(undefined, elapsed)).rejects.toThrow();
 const { files, measure } = guardedFixture();
 await expect(measure(() => { files.set("/proc/meminfo", files.get("/proc/meminfo")!.replace("8388608", "8388609")); })).rejects.toThrow();
});
