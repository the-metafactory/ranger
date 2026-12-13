import * as fs from "node:fs";
import { REMOTE_TEST_LIMITS } from "../../src/remote-test/profiles.ts";
import { WORKER_USER } from "../../src/remote-test/worker-contract.ts";

export function guardedAppleProgram(program: string, nonce: string): string {
 if (!/^[a-zA-Z0-9_-]{1,128}$/.test(nonce)) throw Error("Invalid guest nonce");
 const source = fs.readFileSync(new URL("./apple-guest.ts", import.meta.url), "utf8");
 const start = source.indexOf("\nexport function checkGuestLimits(");
 if (start < 0) throw Error("Guest checks unavailable");
 const limits = { ...REMOTE_TEST_LIMITS, ...WORKER_USER };
 return `import * as fs from "node:fs";
${source.slice(start)}
const guestRoot = "";
const nonce = ${JSON.stringify(nonce)};
checkGuestLimits(path => fs.readFileSync(guestRoot + path, "utf8"), ${JSON.stringify(limits)});
if (!fs.lstatSync(guestRoot + "/run/ranger-egress.sock").isSocket()) throw Error("Missing Apple proxy");
const work = guestRoot + "/work";
if (!fs.lstatSync(work).isDirectory() || fs.readdirSync(work).length) throw Error("Expected an empty work directory");
const challenge = work + "/.challenge";
fs.writeFileSync(challenge, nonce, { flag: "wx", mode: 0o600 });
fs.renameSync(challenge, work + "/.guest-ready");
const release = work + "/.host-ready";
const until = performance.now() + 10000;
for (;;) {
 if (performance.now() >= until) throw Error("Guest release timed out");
 if (verifyMarker(release, nonce)) {
  if (performance.now() >= until) throw Error("Guest release timed out");
  break;
 }
 await Bun.sleep(20);
}
const modulePath = guestRoot + "/tmp/ranger-" + nonce + ".mjs";
fs.writeFileSync(modulePath, ${JSON.stringify(program)}, { flag: "wx", mode: 0o600 });
try { await import(modulePath); }
finally { fs.unlinkSync(modulePath); }`;
}

export function checkGuestLimits(
 read: (path: string) => string,
 limits: { cpuCores: number; memoryBytes: number; pids: number; uid: number; gid: number },
) {
 const status = read("/proc/self/status").split("\n");
 const field = (name: string) => status.find(line => line.startsWith(name + ":"))?.split(":")[1].trim() ?? "";
 const identity = (id: number) => Array(4).fill(String(id)).join(" ");
 if (field("Uid").split(/\s+/).join(" ") !== identity(limits.uid) ||
     field("Gid").split(/\s+/).join(" ") !== identity(limits.gid) ||
     field("NoNewPrivs") !== "1" || !["CapInh", "CapPrm", "CapEff", "CapBnd", "CapAmb"].every(name => /^0{16}$/.test(field(name)))) throw Error("Guest identity or privilege mismatch");
 const devices = read("/proc/net/dev").split("\n").slice(2).filter(line => line.trim());
 if (devices.length !== 1 || !/^\s*lo:/.test(devices[0])) throw Error("Expected only guest loopback");
 const mounts = read("/proc/self/mounts").trim().split("\n").map(line => line.split(" "));
 const root = mounts.filter(fields => fields[1] === "/");
 if (root.length !== 1 || !root[0][3]?.split(",").includes("ro")) throw Error("Expected a read-only root");
 const work = mounts.filter(fields => fields[1] === "/work");
 if (work.length !== 1 || work[0][2] !== "virtiofs" || !work[0][3]?.split(",").includes("rw")) {
  throw Error("Expected a writable virtiofs work directory");
 }
 const tmp = mounts.filter(fields => fields[1] === "/tmp");
 const options = tmp[0]?.[3]?.split(",") ?? [];
 const sizes = options.filter(option => option.startsWith("size="));
 if (tmp.length !== 1 || tmp[0][2] !== "tmpfs" ||
     !["rw", "nosuid", "nodev"].every(flag => options.includes(flag)) ||
     ["ro", "suid", "dev"].some(flag => options.includes(flag)) ||
     sizes.length !== 1 || !/^size=(65536[kK]|64[mM]|67108864)$/.test(sizes[0])) {
  throw Error("Expected a writable 64 MiB nosuid nodev tmpfs at /tmp");
 }
 if (mounts.filter(fields => fields[1] === "/run/ranger-egress.sock").length !== 1) throw Error("Expected one proxy mount");
 for (const [, path, type] of mounts) {
  if (path === "/run/ranger-egress.sock" && type === "tmpfs") continue;
  if (path === "/work" || path === "/tmp") continue;
  if (path === "/" && ["ext4", "erofs", "squashfs", "overlay"].includes(type)) continue;
  if (/^\/(dev|proc|sys)(\/|$)/.test(path) &&
      ["proc", "sysfs", "tmpfs", "devtmpfs", "devpts", "cgroup2", "mqueue"].includes(type)) continue;
  throw Error("Unexpected guest mount " + path + " " + type);
 }
 const limit = (name: string) => read("/sys/fs/cgroup/" + name).trim();
 const cpu = limit("cpu.max").split(/\s+/).map(Number);
 if (cpu.length !== 2 || !cpu.every(value => Number.isSafeInteger(value) && value > 0) ||
     cpu[0] !== limits.cpuCores * cpu[1]) throw Error("Guest CPU limit mismatch");
 if (limit("memory.max") !== String(limits.memoryBytes) || limit("memory.swap.max") !== "0" ||
     limit("pids.max") !== String(limits.pids)) throw Error("Guest memory, swap or process limit mismatch");
}

export function verifyMarker(path: string, nonce: string): boolean {
 const marker = fs.lstatSync(path, { throwIfNoEntry: false });
 if (!marker) return false;
 const expected = Buffer.from(nonce);
 if (!marker.isFile() || marker.nlink !== 1 || marker.size !== expected.length) throw Error("Invalid Apple marker");
 const fd = fs.openSync(path, fs.constants.O_RDONLY | fs.constants.O_NOFOLLOW | fs.constants.O_NONBLOCK);
 try {
  const info = fs.fstatSync(fd);
  const bytes = Buffer.alloc(expected.length + 1);
  if (!info.isFile() || info.nlink !== 1 || info.dev !== marker.dev || info.ino !== marker.ino ||
      info.size !== expected.length || fs.readSync(fd, bytes) !== expected.length ||
      !bytes.subarray(0, expected.length).equals(expected)) throw Error("Apple marker challenge mismatch");
  return true;
 } finally {
  fs.closeSync(fd);
 }
}
