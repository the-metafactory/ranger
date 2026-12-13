import { existsSync } from "node:fs";
import { link, mkdir, mkdtemp, rename, rm, symlink, writeFile, readFile, stat } from "node:fs/promises";
import { tmpdir } from "node:os";
import { withProbeSockets } from "./probes/apple-sockets.ts";
import { appleProbeCapacity } from "./probes/apple-capacity.ts";
import { checkGuestLimits, guardedAppleProgram, verifyMarker } from "../src/remote-test/apple-guest.ts";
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
  await withProbeSockets(empty, async () => ({ code: 0, stderr: "", stdout: "", cleanupConfirmed: true }));
  await expect(stat(empty)).rejects.toMatchObject({ code: "ENOENT" });
 } finally {
  await rm(parent, { recursive: true, force: true });
 }
});

test("occupied Apple socket directory is preserved and the setup error omits the private path", async () => {
 const root = await mkdtemp(join(tmpdir(), "private-probe-"));
 let called = false;
 try {
  await expect(withProbeSockets(root, async () => {
   called = true;
   throw Error("unexpected launch");
  })).rejects.toThrow(/^Apple socket setup failed, worker not launched$/);
  expect(called).toBe(false);
  expect((await stat(root)).isDirectory()).toBe(true);
 } finally { await rm(root, { recursive: true, force: true }); }
});

test("Apple probe distinguishes clean failure, preflight refusal and missing cleanup proof", async () => {
 const root = await mkdtemp(join(tmpdir(), "probe-status-"));
 try {
  const run = (status: object) => withProbeSockets(join(root, "sockets"), async () => ({
   code: 1, stdout: "", stderr: "container engine start exited 2", ...status,
  }));
  await expect(run({ cleanupConfirmed: true })).rejects.toThrow("container engine start exited 2, cleanup confirmed");
  await expect(run({ code: 0, cleanupConfirmed: true, cleanupFailed: true })).rejects.toThrow("cleanup uncertain");
  await expect(run({ code: 0 })).rejects.toThrow("cleanup uncertain");
  await expect(run({ stderr: "Apple runtime unavailable: Apple artifact check failed", notLaunched: true }))
   .rejects.toThrow("Apple artifact check failed, worker not launched");
  await expect(run({ stderr: "secret", cleanupFailed: true })).rejects.toThrow(/^Apple worker probe failed, cleanup uncertain/);
 } finally {
  await rm(root, { recursive: true, force: true });
 }
});

test("Apple CLI preserves the timeout on a failed result with retained work and prints no private diagnostics", async () => {
 const root = await mkdtemp(join(tmpdir(), "private-operator-"));
 try {
  const directory = join(root, "sockets");
  const script = `
   import { withProbeSockets, reportAppleProbeFailure } from "./probes/apple-sockets.ts";
   import { writeFile } from "node:fs/promises";
   await withProbeSockets(${JSON.stringify(directory)}, async () => {
    await writeFile(${JSON.stringify(join(directory, "foreign"))}, "keep");
    return { code: 1, stdout: "private-output", cleanupFailed: true,
     stderr: "container worker failed: Apple subprocess timeout\\ncontainer worker cleanup failed: unconfirmed container creation\\nprivate-diagnostics" };
   }).catch(reportAppleProbeFailure);
  `;
  const result = Bun.spawnSync([process.execPath, "-e", script], { cwd: import.meta.dir, env: { PATH: "/usr/bin:/bin" } });
  expect(result.exitCode).toBe(1);
  const diagnostic = result.stderr.toString();
  expect(diagnostic).toContain("Apple subprocess timeout");
  expect(diagnostic).toContain("cleanup uncertain");
  expect(diagnostic).not.toContain(root);
  expect(diagnostic).not.toContain("private-diagnostics");
  expect(diagnostic).not.toContain("private-output");
  expect(await readFile(join(directory, "foreign"), "utf8")).toBe("keep");
 } finally {
  await rm(root, { recursive: true, force: true });
 }
});

const fixture: Record<string, string> = {
  "/proc/self/status": "Uid:\t10001\t10001\t10001\t10001\nGid:\t10001\t10001\t10001\t10001\nCapInh:\t0000000000000000\nCapPrm:\t0000000000000000\nCapEff:\t0000000000000000\nCapBnd:\t0000000000000000\nCapAmb:\t0000000000000000\nNoNewPrivs:\t1\n",
  "/proc/self/mounts": "/dev/root / ext4 ro,nosuid 0 0\nwork /work virtiofs rw 0 0\ntmpfs /tmp tmpfs rw,nosuid,nodev,size=65536k 0 0\ntmpfs /run/ranger-egress.sock tmpfs rw 0 0\n",
  "/proc/net/dev": "Inter-| Receive | Transmit\n face |bytes |bytes\n lo: 0 0 0 0\n",
  "/sys/fs/cgroup/cpu.max": "200000 100000",
  "/sys/fs/cgroup/memory.max": "1610612736",
  "/sys/fs/cgroup/memory.swap.max": "0",
  "/sys/fs/cgroup/pids.max": "256",
 };
test("Apple guest verification rejects missing evidence and weaker resource limits", () => {
 const limits = { cpuCores: 2, memoryBytes: 1610612736, pids: 256, uid: 10001, gid: 10001 };
 const verify = (changes: Record<string, string>) => checkGuestLimits(path => changes[path] ?? fixture[path], limits);
 expect(() => verify({})).not.toThrow();
 for (const file of Object.keys(fixture)) expect(() => verify({ [file]: "" })).toThrow();
 for (const capability of ["CapInh", "CapPrm", "CapEff", "CapBnd", "CapAmb"]) {
  const status = fixture["/proc/self/status"];
  expect(() => verify({ "/proc/self/status": status.replace(capability + ":\t0", capability + ":\t1") })).toThrow();
  expect(() => verify({ "/proc/self/status": status.replace(capability, "unknown") })).toThrow();
 }
 const mounts = fixture["/proc/self/mounts"];
 for (const size of ["64m", "67108864", "65536K", "64M"]) {
  expect(() => verify({ "/proc/self/mounts": mounts.replace("65536k", size) })).not.toThrow();
 }
 const tmp = mounts.split("\n").find(line => line.includes(" /tmp "))!;
 for (const invalid of [
  mounts.replace(tmp + "\n", ""),
  mounts + tmp + "\n",
  mounts + "extra /tmp/shadow tmpfs rw 0 0\n",
  mounts.replace("/tmp tmpfs", "/tmp proc"),
  mounts.replace("rw,nosuid", "ro,nosuid"),
  mounts.replace("rw,nosuid", "rw"),
  mounts.replace(",nodev", ""),
  mounts.replace(",size=65536k", ""),
  ...["65537k", "65535k", "64", "64%", "64m,size=65536k", "64m,ro", "64m,dev", "64m,suid"].map(size => mounts.replace("65536k", size)),
  mounts.replace("/run/ranger-egress.sock", "/run/other.sock"),
  mounts.replace("virtiofs rw", "virtiofs ro"),
  mounts.replace("virtiofs", "ext4"),
  mounts.replace("/work", "/home"),
  mounts + "extra /home virtiofs rw 0 0\n",
  mounts + "extra /work/sources virtiofs rw 0 0\n",
  mounts + "extra /etc/file ext4 rw 0 0\n",
 ]) expect(() => verify({ "/proc/self/mounts": invalid })).toThrow();
 expect(() => verify({ "/proc/net/dev": fixture["/proc/net/dev"] + " eth0: 0 0 0 0" })).toThrow();
 for (const [file, value] of [["cpu.max", "200001 100000"], ["memory.max", "1610612737"], ["memory.swap.max", "1"], ["pids.max", "max"]]) {
  expect(() => verify({ ["/sys/fs/cgroup/" + file]: value })).toThrow();
 }
 expect(() => verify({ "/proc/self/status": fixture["/proc/self/status"].replace("NoNewPrivs:\t1", "NoNewPrivs:\t0") })).toThrow();
});

test("Apple markers require a single regular file with exactly the challenge bytes", async () => {
 const root = await mkdtemp(join(tmpdir(), "guest-marker-"));
 try {
  const path = join(root, "marker");
  const nonce = "challenge";
  expect(verifyMarker(path, nonce)).toBe(false);
  expect(() => verifyMarker(root, nonce)).toThrow();
  for (const invalid of ["", nonce.slice(1), nonce + "\n", "CHALLENGE", Buffer.alloc(nonce.length, 0xff)]) {
   await writeFile(path, invalid);
   expect(() => verifyMarker(path, nonce)).toThrow();
  }
  await writeFile(path, nonce);
  expect(verifyMarker(path, nonce)).toBe(true);
  const alias = join(root, "alias");
  await symlink(path, alias);
  expect(() => verifyMarker(alias, nonce)).toThrow();
  await link(path, join(root, "other"));
  expect(() => verifyMarker(path, nonce)).toThrow();
 } finally {
  await rm(root, { recursive: true, force: true });
 }
});

const scenarios = ["ready", "mismatch", "occupied", "limits", "link", "timeout"] as const;

async function runGuest(scenario: (typeof scenarios)[number]) {
 const root = await mkdtemp(join(tmpdir(), "guest-gate-"));
 await mkdir(join(root, "run"));
 const socket = Bun.serve({ unix: join(root, "run/ranger-egress.sock"), fetch: () => new Response() });
 try {
  const work = join(root, "work");
  await mkdir(work);
  await mkdir(join(root, "tmp"));
  for (const [path, data] of Object.entries(fixture)) {
   const file = join(root, path);
   await mkdir(join(file, ".."), { recursive: true });
   await writeFile(file, scenario === "limits" && path.endsWith("cpu.max") ? "max 100000" : data);
  }
  if (scenario === "occupied") await writeFile(join(work, "unexpected"), "foreign");
  const nonce = crypto.randomUUID();
  const worker = 'import { readFileSync } from "node:fs"; console.log(readFileSync("staged", "utf8"));' + " ".repeat(16_384);
  const guard = guardedAppleProgram(worker, nonce);
  const source = guard.replace('const guestRoot = "";', "const guestRoot = " + JSON.stringify(root) + ";");
  expect(source).not.toBe(guard);
  const clock = scenario === "timeout" ?
   'let tick = 0; Object.defineProperty(performance, "now", { value: () => tick += 10000 });' : "";
  const child = Bun.spawn([process.execPath, "--config=/dev/null", "--no-env-file", "-e", clock + source], {
   cwd: root, stdout: "pipe", stderr: "pipe", env: { HOME: "/nonexistent", PATH: "/nonexistent" },
  });
  try {
   const ready = join(work, ".guest-ready");
   if (scenario === "ready" || scenario === "mismatch" || scenario === "link") {
    const end = performance.now() + 2000;
    while (!existsSync(ready) && child.exitCode === null && performance.now() < end) await Bun.sleep(5);
    if (child.exitCode !== null) throw Error(await new Response(child.stderr).text());
    expect(await readFile(ready, "utf8")).toBe(nonce);
    expect(child.exitCode).toBeNull();
    await writeFile(join(root, "staged"), "admitted");
    const marker = join(work, ".host-ready");
    const staged = join(root, "marker");
    await writeFile(staged, scenario === "mismatch" ? "x".repeat(nonce.length) : nonce);
    if (scenario === "link") await symlink(staged, marker);
    else await rename(staged, marker);
   }
   const [code, output, errors] = await Promise.all([child.exited, new Response(child.stdout).text(), new Response(child.stderr).text()]);
   if (scenario === "ready") {
    expect(errors).toBe("");
    expect(code).toBe(0);
    expect(output.trim()).toBe("admitted");
    expect(existsSync(join(root, "tmp", "ranger-" + nonce + ".mjs"))).toBe(false);
   } else {
    expect(code).not.toBe(0);
    expect(output).toBe("");
    if (scenario === "timeout") expect(errors).toContain("Guest release timed out");
    if (scenario === "occupied" || scenario === "limits") expect(existsSync(ready)).toBe(false);
   }
  } finally {
   if (child.exitCode === null) child.kill();
   await child.exited;
  }
 } finally {
  await socket.stop(true);
  await rm(root, { recursive: true, force: true });
 }
}

for (const scenario of scenarios) {
 test(`generated guest gate checks before staging and defers the worker (${scenario})`, () => runGuest(scenario));
}

test("compiled Ranger embeds the same Apple guest checks without a checkout", async () => {
 const root = await mkdtemp(join(tmpdir(), "apple-compile-"));
 try {
  const entry = join(root, "entry.ts");
  const executable = join(root, "worker");
  const module = join(import.meta.dir, "../src/remote-test/apple-guest.ts");
  await writeFile(entry, `import { guardedAppleProgram } from ${JSON.stringify(module)};
process.stdout.write(guardedAppleProgram("worker", "nonce"));`);
  const built = Bun.spawnSync([process.execPath, "build", "--compile", "--minify", entry, "--outfile", executable], { cwd: root });
  expect(built.stderr.toString()).not.toContain("error:");
  expect(built.exitCode).toBe(0);
  const result = Bun.spawnSync([executable], { cwd: root, env: { HOME: root } });
  expect(result.stderr.toString()).toBe("");
  expect(result.exitCode).toBe(0);
  expect(result.stdout.toString()).toBe(guardedAppleProgram("worker", "nonce"));
 } finally {
  await rm(root, { recursive: true, force: true });
 }
});
