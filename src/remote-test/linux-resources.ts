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

export function linuxResources({ platform, arch, uid, cores, read }: LinuxResourceDeps = {
 platform: process.platform, arch: process.arch, uid: process.geteuid?.(), cores: availableParallelism(),
 read: path => readFileSync(path, "utf8"),
}) {
 if (platform !== "linux" || arch !== "arm64" || !uid || uid < 1 || !Number.isSafeInteger(uid) ||
     !Number.isSafeInteger(cores) || cores < 1) throw Error("Unsupported Linux worker host");
 const leaf = group(read);
 const entries = read("/proc/meminfo").split("\n").filter(line => line.startsWith("MemAvailable:"));
 const memory = /^MemAvailable:\s+(\d+) kB$/.exec(entries[0]);
 const load = /^(\d+\.\d+) \d+\.\d+ \d+\.\d+ \d+\/\d+ \d+\n?$/.exec(read("/proc/loadavg"));
 if (entries.length !== 1 || !memory || !load) throw Error("Invalid Linux memory or load reading");
 let bytes = integer(memory[1]) * 1024;
 const busy = Math.ceil(Number(load[1]));
 if (!Number.isSafeInteger(bytes) || !Number.isSafeInteger(busy)) throw Error("Invalid Linux headroom");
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
 if (leaf !== group(read)) throw Error("Linux cgroup changed during sampling");
 return { freeCores: Math.max(0, cores - busy), freeMemoryBytes: Math.max(0, bytes) };
}
