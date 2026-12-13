export function checkGuestLimits(
 read: (path: string) => string,
 limits: { cpuCores: number; memoryBytes: number; pids: number; uid: number; gid: number },
) {
 const status = read("/proc/self/status").split("\n");
 const field = (name: string) => status.find(line => line.startsWith(name + ":"))?.split(":")[1].trim() ?? "";
 const identity = (id: number) => Array(4).fill(String(id)).join(" ");
 if (field("Uid").split(/\s+/).join(" ") !== identity(limits.uid) ||
     field("Gid").split(/\s+/).join(" ") !== identity(limits.gid) ||
     field("NoNewPrivs") !== "1" || !/^0+$/.test(field("CapEff"))) throw Error("Guest identity or privilege mismatch");
 const devices = read("/proc/net/dev").split("\n").slice(2).filter(line => line.trim());
 if (devices.length !== 1 || !/^\s*lo:/.test(devices[0])) throw Error("Expected only guest loopback");
 const root = read("/proc/self/mounts").split("\n").map(line => line.split(" ")).filter(fields => fields[1] === "/");
 if (root.length !== 1 || !root[0][3]?.split(",").includes("ro")) throw Error("Expected a read-only root");
 const limit = (name: string) => read("/sys/fs/cgroup/" + name).trim();
 const cpu = limit("cpu.max").split(/\s+/).map(Number);
 if (cpu.length !== 2 || !cpu.every(value => Number.isSafeInteger(value) && value > 0) ||
     cpu[0] !== limits.cpuCores * cpu[1]) throw Error("Guest CPU limit mismatch");
 if (limit("memory.max") !== String(limits.memoryBytes) || limit("memory.swap.max") !== "0" ||
     limit("pids.max") !== String(limits.pids)) throw Error("Guest memory, swap or process limit mismatch");
}
