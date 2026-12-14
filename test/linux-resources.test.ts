import { expect, test } from "bun:test";
import { linuxResources } from "../src/remote-test/linux-resources.ts";

const root = "/sys/fs/cgroup";
const parent = root + "/user.slice";
const leaf = parent + "/worker.scope";
const mount = "38 28 0:31 / /sys/fs/cgroup rw,nosuid,nodev - cgroup2 cgroup rw\n";
const membership = "0::/user.slice/worker.scope\n";
const gib = 1024 ** 3;

function fixture() {
 const files = new Map([
  ["/proc/self/cgroup", membership],
  ["/proc/self/mountinfo", mount],
  ["/proc/meminfo", "MemTotal: 16777216 kB\nMemAvailable:    8388608 kB\n"],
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

test("Linux capacity subtracts rounded load from available cores and converts MemAvailable to bytes", () => {
 const { deps } = fixture();
 expect(linuxResources(deps)).toEqual({ freeCores: 6, freeMemoryBytes: 8 * gib });
});

test("the tightest CPU quota and memory headroom apply across the entire hierarchy", () => {
 const { files, deps } = fixture();
 files.set(parent + "/cpu.max", "490000 100000\n");
 files.set(leaf + "/cpu.max", "150000 25000\n");
 files.set(parent + "/memory.max", String(5 * gib));
 files.set(parent + "/memory.current", String(2 * gib));
 files.set(leaf + "/memory.high", String(5 * gib));
 expect(linuxResources(deps)).toEqual({ freeCores: 2, freeMemoryBytes: 3 * gib });
 files.set(leaf + "/memory.high", String(3 * gib));
 expect(linuxResources(deps).freeMemoryBytes).toBe(2 * gib);
 files.set(leaf + "/cpu.max", "150000 100000");
 files.set(parent + "/memory.current", String(6 * gib));
 expect(linuxResources(deps)).toEqual({ freeCores: 0, freeMemoryBytes: 0 });
});

test("unsupported host identities and invalid parallelism fail closed", () => {
 const { deps } = fixture();
 for (const change of [{ platform: "darwin" }, { arch: "x64" }, { uid: 0 }, { uid: undefined }, { uid: -1 }, { cores: 0 }, { cores: NaN }]) {
  expect(() => linuxResources({ ...deps, ...change })).toThrow();
 }
});

test.each([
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
 expect(() => linuxResources(deps)).toThrow();
});

test("missing ancestor controls and cgroup migration invalidate the reading", () => {
 const { files, deps } = fixture();
 files.delete(parent + "/memory.max");
 expect(() => linuxResources(deps)).toThrow("Missing reading");
 files.set(parent + "/memory.max", "max");
 let reads = 0;
 expect(() => linuxResources({ ...deps, read(path) {
  if (path === "/proc/self/cgroup" && ++reads === 2) return "0::/other";
  return deps.read(path);
 } })).toThrow();
});
