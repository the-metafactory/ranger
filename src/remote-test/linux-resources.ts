import { cpuList } from "./linux-cpu-list.ts";
import { readFileSync } from "node:fs";
import { availableParallelism } from "node:os";
import { dirname } from "node:path";

interface LinuxResourceDeps {
 platform: string;
 arch: string;
 uid?: number;
 cores: number;
 read: (path: string) => string;
}

const root = "/sys/fs/cgroup";

function integer(text: string) {
 const value = Number(text);
 if (!/^\d+$/.test(text) || !Number.isSafeInteger(value)) throw Error("Invalid Linux resource count");
 return value;
}

function limit(text: string) {
 return text === "max" ? Infinity : integer(text);
}

function group(read: LinuxResourceDeps["read"]) {
 const mounts = read("/proc/self/mountinfo").split("\n").map(line => line.split(" "))
  .filter(fields => fields[4] === root || fields[4]?.startsWith(root + "/"));
 const mount = mounts[0];
 if (mounts.length !== 1 || mount[3] !== "/" || mount[4] !== root || mount[mount.indexOf("-") + 1] !== "cgroup2") {
  throw Error("Expected full cgroup v2 mount");
 }
 const match = /^0::(\/[\w.@:-]+(?:\/[\w.@:-]+)*)\n?$/.exec(read("/proc/self/cgroup"));
 if (!match || match[1].split("/").some(name => name === "." || name === "..")) throw Error("Invalid Linux cgroup");
 return root + match[1];
}

export interface LinuxResourcePolicy {
 workerCgroup: string;
 hostOverheadBytes: number;
 workerOverheadBytes: number;
 workerBusyCores: number;
}

function field(data: string, key: string) {
 const entries = data.split("\n").filter(line => line.startsWith(key + ":"));
 if (entries.length !== 1) throw Error("Missing or repeated Linux resource field");
 return entries[0].slice(key.length + 1).trim();
}

function memory(data: string, key: string) {
 const value = field(data, key);
 if (!value.endsWith(" kB")) throw Error("Missing Linux memory units");
 const bytes = integer(value.slice(0, -3)) * 1024;
 if (!Number.isSafeInteger(bytes)) throw Error("Invalid Linux memory reading");
 return bytes;
}

function cpuCounts(read: LinuxResourceDeps["read"]) {
 const state = () => [read("/sys/devices/system/cpu/online").trim(), field(read("/proc/self/status"), "Cpus_allowed_list")];
 const initial = state();
 const [online, allowed] = initial.map(cpuList);
 if (allowed.some(range => !online.some(cpu => cpu.first <= range.first && range.end <= cpu.end))) {
  throw Error("Worker CPU affinity outside online set");
 }
 const count = (ranges: typeof online) => ranges.reduce((n, range) => n + range.end - range.first + 1, 0);
 return { host: count(online), worker: count(allowed), changed: () => state().some((value, i) => value !== initial[i]) };
}

export function linuxResources(policy: LinuxResourcePolicy, { platform, arch, uid, cores, read }: LinuxResourceDeps = {
 platform: process.platform, arch: process.arch, uid: process.geteuid?.(), cores: availableParallelism(),
 read: path => readFileSync(path, "utf8"),
}) {
 if (platform !== "linux" || arch !== "arm64" || !uid || uid < 1 || !Number.isSafeInteger(uid) ||
     !Number.isSafeInteger(cores) || cores < 1) throw Error("Unsupported Linux worker host");
 const { workerCgroup, hostOverheadBytes, workerOverheadBytes, workerBusyCores } = policy;
 if (![hostOverheadBytes, workerOverheadBytes].every(n => Number.isSafeInteger(n) && n >= 0) ||
     !Number.isFinite(workerBusyCores) || workerBusyCores < 0) throw Error("Invalid Linux worker overhead");
 const leaf = group(read);
 if (workerCgroup !== leaf.slice(root.length)) throw Error("Unexpected Linux worker cgroup");
 const { host, worker, changed } = cpuCounts(read);
 cores = Math.min(cores, worker);
 const mem = read("/proc/meminfo");
 let bytes = memory(mem, "MemTotal");
 const free = memory(mem, "MemFree"), available = memory(mem, "MemAvailable");
 const load = /^(\d+\.\d+) \d+\.\d+ \d+\.\d+ \d+\/\d+ \d+\n?$/.exec(read("/proc/loadavg"));
 const busy = Math.ceil(Number(load?.[1]));
 if (!bytes || Math.max(free, available) > bytes || !Number.isSafeInteger(busy)) throw Error("Invalid Linux headroom");
 for (let dir = leaf; dir !== root; dir = dirname(dir)) {
  const control = (name: string) => read(dir + "/" + name).replace(/\n$/, "");
  const cpu = /^(max|\d+) (\d+)$/.exec(control("cpu.max"));
  if (!cpu) throw Error("Invalid Linux CPU quota");
  const quota = limit(cpu[1]), period = integer(cpu[2]);
  if (!quota || !period) throw Error("Invalid Linux CPU period or quota");
  cores = Math.min(cores, Math.floor(quota / period));
  const ceiling = Math.min(limit(control("memory.max")), limit(control("memory.high")));
  bytes = Math.min(bytes, ceiling - integer(control("memory.current")));
 }
 if (changed() || leaf !== group(read)) throw Error("Linux CPU set or cgroup changed during sampling");
 return {
  freeCores: Math.max(0, host - busy),
  freeMemoryBytes: Math.max(0, Math.min(free, available) - hostOverheadBytes),
  workerFreeCores: Math.max(0, cores - Math.ceil(workerBusyCores)),
  workerFreeMemoryBytes: Math.max(0, bytes - workerOverheadBytes),
 };
}
