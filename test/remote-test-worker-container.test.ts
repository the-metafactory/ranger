import type { WorkerPassMeasurements } from "../src/remote-test/worker-pass-receipt.ts";
import { afterEach, describe, expect, test } from "bun:test";
import { existsSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import * as fs from "node:fs";
import { BLOCKED_REPORT_FILE } from "../src/blocked-report.ts";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { runInNewContext } from "node:vm";
import { loadConfig, type RangerConfig } from "../src/config.ts";
import type { ContainerWorkerTransportResult } from "../src/remote-test/worker-bundle.ts";
import { startWorkerEgress } from "../src/remote-test/worker-egress.ts";
import { acquireCapacity } from "../src/remote-test/capacity.ts";
import type { ExecutorLauncher } from "../src/remote-test/executor.ts";
import { createContainerWorkerTransport, workerContainerProgram, WORKER_RESULT_MARKER, type ContainerWorkerOptions, type ContainerWorkerSelection } from "../src/remote-test/worker-container.ts";

const roots: string[] = [];
afterEach(() => { for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true }); });
const tmp = () => { const dir = mkdtempSync(join(tmpdir(), "worker-container-")); roots.push(dir); return dir; };

const NOW = 1_900_000_000_000;
const RECORDED_BASE = "b".repeat(40);
const DIGEST = "sha256:" + "a".repeat(64);
const IMAGE = `localhost/worker@${DIGEST}`;

function config(): RangerConfig {
 const dir = tmp();
 writeFileSync(join(dir, "ranger.yaml"), "bot:\n  identity: ivy-agent\nmaps:\n  - repo: acme/widgets\n    root: 1\n");
 return loadConfig(join(dir, "ranger.yaml"), {}).config;
}

const budget = () => ({ projectId: "proj_worker", hardLimitEnforced: true, limitUsd: 20, spentUsd: 4, readAt: NOW, periodStart: NOW - 86_400_000, resetsAt: NOW + 86_400_000 });

interface EngineState { Status?: string; ExitCode?: number; OOMKilled?: boolean }

interface Rig {
 root: string;
 calls: string[][];
 work: string;
 setMarker: (marker: string | null) => void;
 setStartFailure: (failure: boolean) => void;
 setState: (state: EngineState) => void;
 setMounts: (mounts: { Type: string; Source?: string; Destination?: string }[]) => void;
 setDigest: (digest: string) => void;
 launcher: ExecutorLauncher;
 run: (options?: Pick<ContainerWorkerOptions, "launcher" | "appleLauncher" | "appleFramework" | "startEgress" | "deadlineMs" | "capacityValidUntil" | "now">) => Promise<ContainerWorkerTransportResult>;
}

function rig(privateConfig: Record<string, unknown> = {}): Rig {
 const root = tmp();
 const secrets = join(root, "private");
 mkdirSync(secrets, { recursive: true, mode: 0o700 });
 const socketDirectory = join(secrets, "egress");
 mkdirSync(socketDirectory, { mode: 0o700 });
 const credentialFile = join(secrets, "credential");
 writeFileSync(credentialFile, "sk-operator-only\n", { mode: 0o600 });
 const configFile = join(secrets, "worker.json");
 writeFileSync(configFile, JSON.stringify({
  version: 1, imageReference: IMAGE, projectId: "proj_worker", credentialFile, socketDirectory,
  budgetCommand: [process.execPath, "-e", `console.log(JSON.stringify(${JSON.stringify(budget())}))`],
  timeoutSeconds: 600, ...privateConfig,
 }), { mode: 0o600 });
 const work = join(root, "work");
 mkdirSync(work, { mode: 0o700 });
 writeFileSync(join(work, "source.bundle"), "bundle");
 const calls: string[][] = [];
 let marker: string | null = `${WORKER_RESULT_MARKER} ${JSON.stringify({ status: "ran", exitCode: 0, head: RECORDED_BASE, probe: readyProbe() })}`;
 let startFailure = false;
 let state: EngineState = { Status: "exited", ExitCode: 0, OOMKilled: false };
 let mounts: { Type: string; Source?: string; Destination?: string }[] = [];
 let digest = DIGEST;
 const launcher: ExecutorLauncher = async (argv) => {
  calls.push([...argv]);
  const command = argv[1];
  if (command === "image") return { code: 0, stdout: JSON.stringify([{ Digest: digest, Os: "linux", Architecture: "arm64" }]) };
  if (command === "create") {
   const cidfile = argv[argv.indexOf("--cidfile") + 1];
   writeFileSync(cidfile, "c".repeat(64));
   mounts = argv.flatMap((value) => {
    if (value === "--mount") return [];
    if (!value.startsWith("type=bind,")) return [];
    const source = /source=([^,]+)/.exec(value)?.[1];
    const destination = /destination=([^,]+)/.exec(value)?.[1];
    return [{ Type: "bind", Source: source, Destination: destination }];
   });
   mounts.push({ Type: "tmpfs", Destination: "/tmp" });
   return { code: 0, stdout: "c".repeat(64) };
  }
  if (command === "inspect") return { code: 0, stdout: JSON.stringify([{ Mounts: mounts, State: state }]) };
  if (command === "start") {
   if (startFailure) return { code: 1, stdout: "", logsAvailable: true };
   return { code: 0, stdout: marker === null ? "worker output\n" : `worker output\n${marker}\n`, logsAvailable: true };
  }
  return { code: 0, stdout: "" };
 };
 const selection: ContainerWorkerSelection = { kind: "container", configFile, stateRoot: join(secrets, "state") };
 const run: Rig["run"] = (options) => createContainerWorkerTransport(selection, { config: config(), launcher, now: () => NOW, ...options }).run({
  prompt: "do the node", sourceBundle: join(work, "source.bundle"), returnBundle: join(work, "out.bundle"), base: "main",
  recordedBase: RECORDED_BASE, fetchedBaseTip: "a".repeat(40), author: { name: "ivy-agent", email: "ivy-agent@users.noreply.github.com" }, opts: {},
 });
 return { root, calls, work, launcher, run,
  setMarker: (value) => { marker = value; },
  setStartFailure: (value) => { startFailure = value; },
  setState: (value) => { state = value; },
  setMounts: (value) => { mounts = value; },
  setDigest: (value) => { digest = value; } };
}

function readyProbe() {
 return { agent: "codex", checks: { dns: { observed: "fail", detail: "refused" }, tcp: { observed: "fail", detail: "refused" }, forge: { observed: "fail", detail: "refused" }, model: { observed: "succeed", detail: null } } };
}

type ProgramInput = Parameters<typeof workerContainerProgram>[0];

const PROGRAM_INPUT: ProgramInput = {
 sourceFile: "source.bundle", returnFile: "out.bundle", base: "main", recordedBase: RECORDED_BASE, fetchedBaseTip: "a".repeat(40),
 agentArgv: ["codex", "exec"], env: { PATH: "/usr/local/bin:/usr/bin:/bin", HOME: "/tmp" }, model: "gpt-5",
};

const programFor = (over: Partial<ProgramInput> = {}) => workerContainerProgram({ ...PROGRAM_INPUT, ...over });

const workerControls = (changes: Record<string, string | undefined> = {}) => {
 const files: Record<string, string | undefined> = {
  "/proc/self/status": "Name:\tbun\nCpus_allowed_list:\t1,4",
  "cpu.max": "100000 50000", "memory.max": "1610612736", "memory.swap.max": "0", "pids.max": "256", ...changes,
 };
 return { ...fs, promises: { readFile: async (path: string) => {
  const value = files[path.replace(/^\/sys\/fs\/cgroup\//, "")];
  if (value === undefined) throw Error("Missing controller");
  return value + "\n";
 } } };
};

describe("container worker program", () => {
 test("invalid effective limits prevent even the first clone", async () => {
  const program = programFor().replace(/^import .*$/gm, "");
  for (const [key, value] of [
   ["/proc/self/status", "Cpus_allowed_list: 7"], ["/proc/self/status", "Cpus_allowed_list: 1,1"],
   ["/proc/self/status", "Cpus_allowed_list: 1-2\nCpus_allowed_list: 1-2"],
   ["/proc/self/status", "Cpus_allowed_list: 1-3,bad"], ["/proc/self/status"],
   ["cpu.max", "max 100000"], ["cpu.max", "200001 100000"], ["cpu.max", "199999 100000"],
   ["cpu.max", "0 0"], ["cpu.max", "2e5 100000"], ["cpu.max", "200000 100000 extra"],
   ["memory.max", "max"], ["memory.max", "1610612735"], ["memory.swap.max", "1"], ["pids.max", "257"],
   ["cpu.max"], ["memory.max"], ["memory.swap.max"], ["pids.max"],
  ]) {
   let spawned = false, report = "";
   await runInNewContext(program, {
    fs: workerControls({ [key]: value }), performance,
    Bun: {
     spawn: () => { spawned = true; throw Error("Unexpected clone"); },
     file: () => ({ text: async () => "0" }),
     write: (_stream: unknown, text: string) => { report = text; },
    },
    process: { getuid: () => 10001, exit: () => {} },
   });
   expect(spawned).toBe(false);
   expect(JSON.parse(report.trim().slice(WORKER_RESULT_MARKER.length)).status).toBe("infra_failed");
  }
 });

 test("the generated in-container program parses", () => {
  const program = programFor();
  expect(() => new Bun.Transpiler({ loader: "ts" }).transformSync(program)).not.toThrow();
  expect(program).toContain("ranger_egress_bridge_ready");
  expect(program).toContain(JSON.stringify(WORKER_RESULT_MARKER));
  expect(program).toContain(JSON.stringify(`${RECORDED_BASE}..HEAD`));
  expect(program).toContain("refs/remotes/origin/main");
  expect(program).toContain(JSON.stringify("a".repeat(40)));
 });

 test("the program materializes the base ref only when the supervisor fetched a tip", () => {
  const build = (fetchedBaseTip: string | null) => programFor({ fetchedBaseTip });
  expect(build("a".repeat(40))).toContain("update-ref");
  expect(build(null)).not.toContain("update-ref");
 });
});

function appleRig(fault?: "image" | "proxy" | "dns" | "publication" | "network" | "mount" | "identity" | "expiry" | "cleanup" | "interrupt") {
 const capacityDirectory = fs.realpathSync(tmp());
 const f = rig({ runtime: "apple", capacityDirectory, credentialFile: "/missing/secret" });
 const calls: string[][] = [];
 let time = NOW;
 let created: readonly string[] = [];
 const value = (key: string) => created[created.indexOf(key) + 1];
 const platform = { os: "linux", architecture: "arm64" };
 const descriptor = { digest: DIGEST };
 const appleLauncher: ExecutorLauncher = async (args) => {
  calls.push([...args]);
  if (args[0] === "image") return { code: 0, stdout: JSON.stringify([{
   configuration: { name: IMAGE, descriptor: fault === "image" ? { digest: "other" } : descriptor }, variants: [{ platform }],
  }]) };
  if (args[0] === "create") created = args;
  const id = value("--name");
  if (args[0] === "create" || args[0] === "delete") return { code: 0, stdout: id };
  if (args[0] === "list") return { code: 0, stdout: fault === "cleanup" ? id : "other-worker\n" };
  if (args[0] === "inspect") {
   if (fault === "expiry") time += 30_000;
   const [hostPath, containerPath] = value("--publish-socket").split(":");
   return { code: 0, stdout: JSON.stringify([{ id, configuration: {
    id, labels: { "ranger.job": fault === "identity" ? "other" : value("--label").split("=")[1] },
    image: { reference: IMAGE, descriptor }, platform, resources: { cpus: 2, memoryInBytes: 1610612736, cpuOverhead: 1 },
    readOnly: true, ssh: false, virtualization: false, rosetta: false, capAdd: [], capDrop: ["ALL"],
    dns: fault === "dns" ? { nameservers: ["127.0.0.1"] } : undefined,
    runtimeHandler: "container-runtime-linux", networks: fault === "network" ? [{}] : [], publishedPorts: [],
    publishedSockets: [{ hostPath, containerPath }],
    mounts: [
     { type: { tmpfs: {} }, source: "tmpfs", destination: "/tmp", options: value("--tmpfs").split(":")[1].split(",") },
     { type: { virtiofs: {} }, source: fault === "mount" ? "/other" : f.work, destination: "/work", options: [] },
    ],
    initProcess: { executable: "bun", terminal: false, arguments: created.slice(created.indexOf(IMAGE) + 1),
     user: { id: { uid: 10001, gid: 10001 } }, supplementalGroups: [], rlimits: [{ limit: "RLIMIT_NPROC", soft: 256, hard: 256 }] },
   }, status: { state: "stopped", networks: [] } }]) };
  }
  if (fault === "publication") writeFileSync(value("--publish-socket").split(":")[0], "replacement");
  if (args[0] !== "start" || fault === "interrupt") throw Error("interrupted");
  return { code: 0, stdout: WORKER_RESULT_MARKER + " " + JSON.stringify({ status: "ran", exitCode: 0, head: RECORDED_BASE, probe: readyProbe() }) };
 };
 const run = (capacityValidUntil = NOW + 30_000) => f.run({ appleLauncher, now: () => time, deadlineMs: NOW + 60_000, capacityValidUntil,
  startEgress: fault === "proxy" ? () => { throw Error("private startup detail"); }
   : input => startWorkerEgress({ ...input, dial: "http://127.0.0.1:1" }) });
 return { f, run, value, calls, slot: join(capacityDirectory, "ranger-active") };
}

test.each(["normal", "unconfirmed", "stale", "preflight"] as const)("framework probe handles %s without an engine fallback", async fault => {
 const { f, slot } = appleRig();
 let called = false;
 let time = NOW;
 const result = await f.run({
  now: () => time, capacityValidUntil: NOW + 30_000, deadlineMs: NOW + 60_000,
  startEgress: input => startWorkerEgress({ ...input, dial: "http://127.0.0.1:1" }),
  appleFramework: {
   async preflight(image) {
    expect(image).toBe(IMAGE);
    if (fault === "preflight") throw Error("missing kernel");
    if (fault === "stale") time += 30_000;
   },
   async run(input) {
    called = true;
    expect(existsSync(slot)).toBe(true);
    expect(input.timeoutMs).toBe(60_000);
    expect(input.program).not.toContain("do the node");
    expect(input.workDir).toEqual(f.work);
    if (fault === "unconfirmed") throw Error("interrupted");
    return { code: 0, stdout: WORKER_RESULT_MARKER + " " + JSON.stringify({ status: "ran", exitCode: 0, head: RECORDED_BASE, probe: readyProbe() }) };
   },
  },
 });
 expect(f.calls).toEqual([]);
 expect(called).toBe(fault === "normal" || fault === "unconfirmed");
 expect(existsSync(slot)).toBe(fault === "unconfirmed");
 if (fault === "unconfirmed") expect(result.cleanupFailed).toBe(true);
 if (fault === "normal") expect(result).toMatchObject({ code: 0, cleanupConfirmed: true, workerHead: RECORDED_BASE });
 else expect(result.code).toBe(1);
});

describe("Apple worker isolation", () => {
 test("a synthetic worker runs only after verification and releases capacity after confirmed deletion", async () => {
  const { f, run, value, calls, slot } = appleRig();
  expect(await run()).toMatchObject({ code: 0, cleanupConfirmed: true, workerHead: RECORDED_BASE });
  expect(f.calls).toEqual([]);
  expect(calls.map(args => args[0])).toEqual(["image", "create", "inspect", "start", "inspect", "inspect", "delete", "list"]);
  expect(value("--network")).toBe("none");
  expect(value("--mount")).toBe(`type=bind,source=${f.work},target=/work`);
  expect(value("--publish-socket")).toMatch(/\.sock\.vm:\/tmp\/ranger-guest\.sock$/);
  expect(value("--cpus")).toBe("2");
  expect(value("--memory")).toBe("1536M");
  expect(value("--ulimit")).toBe("nproc=256");
  expect(value("--cap-drop")).toBe("ALL");
  expect(value("--uid")).toBe("10001");
  expect(value("--gid")).toBe("10001");
  expect(calls[1]).toContain("--read-only");
  expect(calls[1]).toContain("--no-dns");
  expect(calls[1]).not.toContain("--ssh");
  expect(existsSync(slot)).toBe(false);
 });

 test.each(["image", "dns", "network", "mount", "identity", "expiry", "cleanup", "interrupt"] as const)("fails closed for %s", async fault => {
  const { run, f, calls, slot } = appleRig(fault);
  const result = await run();
  expect(result.code).toBe(1);
  expect(f.calls).toEqual([]);
  expect(calls.some(([cmd]) => cmd === "start")).toBe(fault === "cleanup" || fault === "interrupt");
  expect(calls.some(([cmd]) => cmd === "delete")).toBe(fault !== "identity" && fault !== "image");
  if (fault === "image") expect(existsSync(join(f.work, "prompt.txt"))).toBe(false);
  if (fault === "expiry") expect(result.refusal).toBe("expired");
  const held = fault === "identity" || fault === "cleanup";
  expect(Boolean(result.cleanupFailed)).toBe(held);
  expect(existsSync(slot)).toBe(held);
 });

 test("interrupted proxy startup yields an uncertain cleanup receipt and holds capacity", async () => {
  const { run, calls, slot } = appleRig("proxy");
  const result = await run();
  expect(result).toMatchObject({ code: 1, cleanupFailed: true });
  expect(result.stderr).not.toContain("private startup detail");
  expect(calls.map(args => args[0])).toEqual(["image"]);
  expect(existsSync(slot)).toBe(true);
 });

 test("a foreign publication survives cleanup and holds the shared slot", async () => {
  const { run, slot, value } = appleRig("publication");
  expect(await run()).toMatchObject({ code: 1, cleanupFailed: true });
  expect(fs.readFileSync(value("--publish-socket").split(":")[0], "utf8")).toBe("replacement");
  expect(existsSync(slot)).toBe(true);
 });

 test("a non-private work directory is rejected before disclosure", async () => {
  const { run, f, calls } = appleRig();
  fs.chmodSync(f.work, 0o755);
  expect(await run()).toMatchObject({ notLaunched: true, refusal: "policy" });
  expect(calls).toEqual([]);
  expect(existsSync(join(f.work, "prompt.txt"))).toBe(false);
 });

 test("stale capacity refuses before image inspection", async () => {
  const { run, calls } = appleRig();
  expect(await run(NOW)).toMatchObject({ refusal: "expired", notLaunched: true });
  expect(calls).toEqual([]);
 });
 test("an unverified Apple runtime refuses before budget, prompt, credential or Podman access", async () => {
  const f = rig({ runtime: "apple", credentialFile: "/missing/secret", capacityDirectory: fs.realpathSync(tmp()) });
  const result = await f.run({ capacityValidUntil: NOW + 30_000 });
  expect(result).toMatchObject({ code: 1, notLaunched: true, refusal: "policy" });
  expect(result.stderr).toContain("Apple");
  expect(f.calls).toEqual([]);
  expect(existsSync(join(f.work, "prompt.txt"))).toBe(false);
 });
});

describe("shared worker capacity", () => {
 test.each([true, false])("expiry during inspection prevents launch and only confirmed cleanup releases capacity (removed=%j)", async removed => {
  const capacityDirectory = fs.realpathSync(tmp());
  const f = rig({ capacityDirectory });
  const capacityValidUntil = NOW + 1000;
  let clock = NOW;
  const result = await f.run({ capacityValidUntil, now: () => clock, launcher: async (argv, options) => {
   const reply = await f.launcher(argv, options);
   if (argv[1] === "inspect") clock = capacityValidUntil;
   return argv[1] === "rm" && !removed ? { code: 1, stdout: "" } : reply;
  } });
  expect(f.calls.map(call => call[1])).toEqual(["image", "create", "inspect", "rm"]);
  const slot = await acquireCapacity(capacityDirectory);
  if (removed) {
   expect(result).toMatchObject({ code: 1, notLaunched: true, refusal: "expired", cleanupConfirmed: true });
   expect(slot).not.toBeNull();
   await slot?.release();
  } else {
   expect(result).toMatchObject({ code: 1, cleanupFailed: true });
   expect(result.cleanupConfirmed).toBeUndefined();
   expect(result.notLaunched).toBeUndefined();
   expect(slot).toBeNull();
  }
 });

 test("a pooled request needs a live shared slot and proves cleanup after release", async () => {
  const capacityValidUntil = NOW + 60_000;
  const capacityDirectory = fs.realpathSync(tmp());
  const missing = rig();
  expect(await missing.run({ capacityValidUntil })).toMatchObject({ notLaunched: true, refusal: "policy" });
  expect(missing.calls).toEqual([]);
  const stale = rig({ capacityDirectory });
  expect(await stale.run({ capacityValidUntil: NOW })).toMatchObject({ notLaunched: true, refusal: "expired" });
  expect(stale.calls).toEqual([]);
  const held = await acquireCapacity(capacityDirectory);
  expect(await rig({ capacityDirectory }).run({ capacityValidUntil })).toMatchObject({ notLaunched: true, refusal: "busy" });
  await held!.release();
  expect(await rig({ capacityDirectory }).run({ capacityValidUntil })).toMatchObject({ code: 0, cleanupConfirmed: true });
 });

 test("an occupied slot prevents credential reads and engine startup", async () => {
  const capacityDirectory = fs.realpathSync(tmp());
  const occupied = await acquireCapacity(capacityDirectory);
  expect(occupied).not.toBeNull();
  const f = rig({ capacityDirectory, credentialFile: join(tmp(), "absent") });
  expect(await f.run()).toMatchObject({ code: 1, notLaunched: true });
  expect(f.calls).toEqual([]);
  await occupied!.release();
  await expect(f.run()).rejects.toThrow();
  expect((await rig({ capacityDirectory }).run()).code).toBe(0);
 });

 test("a second worker is refused before proxy startup until the first proxy finishes closing", async () => {
  const capacityDirectory = fs.realpathSync(tmp());
  const first = rig({ capacityDirectory });
  const second = rig({ capacityDirectory });
  let refused: ContainerWorkerTransportResult | undefined;
  let proxyStarted = false;
  const result = await first.run({ startEgress: async input => {
   const proxy = await startWorkerEgress(input);
   return { ...proxy, close: async () => {
    await proxy.close();
    refused = await second.run({ startEgress: options => {
     proxyStarted = true;
     return startWorkerEgress(options);
    } });
   } };
  } });
  expect(result.code).toBe(0);
  expect(refused).toMatchObject({ code: 1, notLaunched: true });
  expect(refused?.stderr).toContain("busy");
  expect(proxyStarted).toBe(false);
  expect(second.calls).toEqual([]);
  expect((await second.run()).code).toBe(0);
 });

 test.each(["create", "invalid id", "rm"])("retains capacity after uncertain %s", async fault => {
  const capacityDirectory = fs.realpathSync(tmp());
  const f = rig({ capacityDirectory });
  const result = await f.run({ launcher: async (argv, options) => {
   if (argv[1] === fault) throw Error("engine unavailable");
   if (argv[1] === "create" && fault === "invalid id") return { code: 0, stdout: "--all" };
   return f.launcher(argv, options);
  } });
  expect(result).toMatchObject({ code: 1, cleanupFailed: true });
  if (fault !== "rm") expect(f.calls.some(call => call[1] === "rm")).toBe(false);
  expect(await rig({ capacityDirectory }).run()).toMatchObject({ code: 1, notLaunched: true });
 });

 test("ambiguous proxy startup retains capacity without calling the engine", async () => {
  const capacityDirectory = fs.realpathSync(tmp());
  const f = rig({ capacityDirectory });
  await expect(f.run({ startEgress: async () => { throw Error("proxy startup interrupted"); } })).rejects.toThrow("proxy startup interrupted");
  expect(f.calls).toEqual([]);
  expect(await acquireCapacity(capacityDirectory)).toBeNull();
 });

 test("pre-create failure releases capacity after confirmed proxy cleanup", async () => {
  const capacityDirectory = fs.realpathSync(tmp());
  const f = rig({ capacityDirectory });
  f.setDigest("wrong");
  expect((await f.run()).code).toBe(1);
  expect((await rig({ capacityDirectory }).run()).code).toBe(0);
 });
});

describe("container worker transport", () => {
 test("launches the reviewed image with no network, two private mounts and the codex agent", async () => {
  const f = rig();
  const result = await f.run();
  expect(result.code).toBe(0);
  const create = f.calls.find(call => call[1] === "create");
  expect(create).toBeDefined();
  expect(create).toContain("--network=none");
  expect(create).toContain("--userns=keep-id:uid=10001,gid=10001");
  expect(create).toContain("--user=10001:10001");
  expect(create).toContain("--pull=never");
  expect(create).toContain("--read-only");
  expect(create).toContain("--cap-drop=ALL");
  expect(create).toContain("--cpus=2");
  expect(create).toContain("--memory=1610612736");
  expect(create).toContain(`--mount`);
  expect(create?.join(" ")).toContain(`type=bind,source=${f.work},destination=/work,rw`);
  expect(create?.lastIndexOf(IMAGE)).toBeGreaterThan(create!.indexOf("--entrypoint=bun") - 1);
  expect(create?.join(" ")).not.toMatch(/network=host|--privileged|--publish|GH_TOKEN/);
  expect(f.calls.some(call => call[1] === "start" && call.includes("--attach"))).toBe(true);
  expect(f.calls.some(call => call[1] === "rm" && call.includes("--force"))).toBe(true);
  expect(existsSync(join(f.root, "private", "egress"))).toBe(true);
  expect(f.calls.filter(call => call[1] === "rm")).toHaveLength(1);
  expect(result.workerHead).toBe(RECORDED_BASE);
 });

 test("accounts only for each pass's forwarded and refused requests even after failure", async () => {
  const f = rig();
  const upstream = Bun.serve({ hostname: "127.0.0.1", port: 0, fetch: () => new Response("ok") });
  let socket = "";
  let body = "payload";
  const startEgress: NonNullable<ContainerWorkerOptions["startEgress"]> = (input) => {
   socket = input.socketPath;
   return startWorkerEgress({ ...input, dial: `http://127.0.0.1:${upstream.port}` });
  };
  const launcher: ExecutorLauncher = async (argv, options) => {
   if (argv[1] === "start") {
    const accepted = await fetch("http://127.0.0.1/v1/responses", { unix: socket, method: "POST", body });
    expect(await accepted.text()).toBe("ok");
    const refused = await fetch("http://127.0.0.1/forbidden", { unix: socket });
    expect(refused.status).toBe(403);
    await refused.text();
   }
   return f.launcher(argv, options);
  };
  try {
   for (const failure of [false, true]) {
    body = failure ? "second payload" : "payload";
    f.setStartFailure(failure);
    const result = await f.run({ startEgress, launcher });
    expect(result.code).toBe(failure ? 1 : 0);
    expect(result.egress).toEqual({ upstreamHost: "api.openai.com", requests: 1, bytes: body.length + 2, refused: 1 });
    expect(JSON.stringify(result)).not.toMatch(/sk-operator-only|payload|forbidden/);
    expect(existsSync(socket)).toBe(false);
   }
  } finally { await upstream.stop(true); }
 });

 test("preserves accounting when container cleanup fails", async () => {
  const f = rig();
  const result = await f.run({ launcher: (argv, options) => argv[1] === "rm" ? Promise.resolve({ code: 1, stdout: "" }) : f.launcher(argv, options) });
  expect(result.code).toBe(1);
  expect(result.stderr).toContain("container worker cleanup failed");
  expect(result.egress).toEqual({ upstreamHost: "api.openai.com", requests: 0, bytes: 0, refused: 0 });
 });

 test("fails the pass when the engine start fails", async () => {
  const f = rig();
  f.setStartFailure(true);
  const result = await f.run();
  expect(result.code).toBe(1);
  expect(result.stderr).toContain("container engine start");
  expect(f.calls.some(call => call[1] === "rm")).toBe(true);
 });

 test("fails the pass when the container worker was OOM-killed", async () => {
  const f = rig();
  f.setState({ Status: "exited", ExitCode: 137, OOMKilled: true });
  const result = await f.run();
  expect(result.code).toBe(1);
  expect(result.stderr).toContain("OOM-killed");
 });

 test("fails the pass when the container worker printed no result", async () => {
  const f = rig();
  f.setMarker(null);
  const result = await f.run();
  expect(result.code).toBe(1);
  expect(result.stderr).toContain("printed no result");
 });

 test("reports the in-container reason when the container exits non-zero", async () => {
  const f = rig();
  f.setMarker(`${WORKER_RESULT_MARKER} ${JSON.stringify({ status: "infra_failed", reason: "checkout does not match the recorded base" })}`);
  f.setState({ Status: "exited", ExitCode: 3, OOMKilled: false });
  const result = await f.run();
  expect(result.code).toBe(1);
  expect(result.stderr).toContain("checkout does not match the recorded base");
 });

 test("reports the container exit code when the result line is unreadable", async () => {
  const f = rig();
  f.setMarker(`${WORKER_RESULT_MARKER} {"status": "ran", "exitCode"`);
  f.setState({ Status: "exited", ExitCode: 137, OOMKilled: false });
  const result = await f.run();
  expect(result.code).toBe(1);
  expect(result.stderr).toContain("container worker exited 137");
 });

 test("refuses a result line that does not match the worker outcome contract", async () => {
  const f = rig();
  f.setMarker(`${WORKER_RESULT_MARKER} ${JSON.stringify({ status: "ran", exitCode: "none" })}`);
  const result = await f.run();
  expect(result.code).toBe(1);
  expect(result.stderr).toContain("printed an unreadable result");
 });

 test("reports the container exit code and the reason a failed worker report carries", async () => {
  const f = rig();
  f.setMarker(`${WORKER_RESULT_MARKER} ${JSON.stringify({ status: "ran", exitCode: 1, head: RECORDED_BASE, reason: "agent gave up", probe: readyProbe() })}`);
  f.setState({ Status: "exited", ExitCode: 1, OOMKilled: false });
  const result = await f.run();
  expect(result.code).toBe(1);
  expect(result.stderr).toContain("agent gave up");
 });

 test("refuses a container that adds a mount the worker pass never asked for", async () => {
  const f = rig();
  const original = f.launcher;
  const launcher: ExecutorLauncher = async (argv, options) => {
   const result = await original(argv, options);
   if (argv[1] === "create") f.setMounts([{ Type: "bind", Source: "/private/credentials", Destination: "/secret" }, { Type: "tmpfs", Destination: "/tmp" }]);
   return result;
  };
  const result = await f.run({ launcher });
  expect(result.code).toBe(1);
  expect(result.stderr).toContain("mount policy");
  expect(f.calls.some(call => call[1] === "start")).toBe(false);
 });

 test("refuses an egress probe that reached anything, even when the agent passed", async () => {
  const f = rig();
  f.setMarker(`${WORKER_RESULT_MARKER} ${JSON.stringify({ status: "ran", exitCode: 0, probe: { ...readyProbe(), checks: { ...readyProbe().checks, dns: { observed: "succeed", detail: null } } } })}`);
  const result = await f.run();
  expect(result.code).toBe(1);
  expect(result.stderr).toContain("egress probe is not ready");
 });

 test("refuses before any engine call when the codex project budget is not eligible", async () => {
  const f = rig({ budgetCommand: undefined });
  const result = await f.run();
  expect(result.code).toBe(1);
  expect(result.stderr).toContain("codex project budget unavailable");
  expect(result.egress).toBeUndefined();
  expect(f.calls).toEqual([]);
 });

 test("refuses an image whose digest is not the pinned one", async () => {
  const f = rig();
  f.setDigest(`sha256:${"f".repeat(64)}`);
  const result = await f.run();
  expect(result.code).toBe(1);
  expect(result.stderr).toContain("Pinned worker image is unavailable");
  expect(f.calls.some(call => call[1] === "create")).toBe(false);
 });

 test("refuses a private configuration that is not pinned and validated", async () => {
  const f = rig({ imageReference: "localhost/worker:latest" });
  await expect(f.run()).rejects.toThrow(/sha256/);
 });

 test("reports an agent failure instead of success", async () => {
  const f = rig();
  f.setMarker(`${WORKER_RESULT_MARKER} ${JSON.stringify({ status: "ran", exitCode: 2, probe: readyProbe() })}`);
  const result = await f.run();
  expect(result.code).toBe(2);
 });
});

function successfulMarker(measurements: WorkerPassMeasurements) {
 return `${WORKER_RESULT_MARKER} ${JSON.stringify({ status: "ran", exitCode: 0, head: RECORDED_BASE, probe: readyProbe(), measurements })}`;
}

describe("container measurements", () => {
 for (const code of [0, 1]) {
  test(`failed post-run inspection retains measurements without accepting the head (exit ${code})`, async () => {
   const f = rig();
   const measurements = { startMs: 2, cloneMs: 4, dependencyMs: null, workerMs: 8, returnMs: null, peakMemoryBytes: 64 };
   f.setMarker(successfulMarker(measurements));
   let attached = false;
   const result = await f.run({ launcher: async (argv, options) => {
    if (attached && argv[1] === "inspect") return { code, stdout: "invalid" };
    if (argv[1] === "start") attached = true;
    return f.launcher(argv, options);
   } });
   expect(result).toMatchObject({ code: 1, measurements });
   expect(result.workerHead).toBeUndefined();
  });
 }

 test("transports start, clone, bridge and probe readiness, worker, bundle and container-only peak", async () => {
  const f = rig();
  const measurements = { startMs: 10, cloneMs: 20, dependencyMs: null, readinessMs: 30, workerMs: 40, returnMs: 0, peakMemoryBytes: null };
  f.setMarker(successfulMarker(measurements));
  expect(await f.run()).toMatchObject({ code: 0, measurements });
 });

 for (const status of ["infra_failed", "ran"]) {
  test(`preserves measurements without accepting a ${status} marker after attach failure`, async () => {
   const f = rig();
   const measurements = { startMs: 5, cloneMs: 8, dependencyMs: null, workerMs: null, returnMs: null, peakMemoryBytes: 4096 };
   const marker = { status, exitCode: 0, head: RECORDED_BASE, probe: readyProbe(), measurements };
   const result = await f.run({ launcher: async (argv, options) => argv[1] === "start"
    ? { code: 3, stdout: `private log\n${WORKER_RESULT_MARKER} ${JSON.stringify(marker)}\n` }
    : f.launcher(argv, options) });
   expect(result).toMatchObject({ code: 1, measurements });
   expect(result.workerHead).toBeUndefined();
   expect(result.stderr).toContain("container engine start exited 3");
   expect(result.stderr).not.toContain("private log");
  });
 }

 test("proxy shutdown failure preserves counters, measurements and socket removal without leaking details", async () => {
  const f = rig();
  const measurements = { startMs: 10, cloneMs: 5, dependencyMs: null, workerMs: 9, returnMs: 0, peakMemoryBytes: null };
  f.setMarker(successfulMarker(measurements));
  const egress = { upstreamHost: "api.openai.com", requests: 1, bytes: 25, refused: 2 };
  let socket = "";
  const result = await f.run({ startEgress: async ({ socketPath, credential }) => {
   socket = socketPath;
   writeFileSync(socket, "");
   return { socketPath, accounting: () => egress, close: async () => { throw Error(credential); } };
  } });
  expect(result).toMatchObject({ code: 1, measurements, egress });
  expect(result.stderr).toContain("proxy");
  expect(result.stderr).not.toContain("sk-operator-only");
  expect(existsSync(socket)).toBe(false);
 });

 test("socket removal failure retains accounting and hides private paths", async () => {
  const f = rig();
  const egress = { upstreamHost: "api.openai.com", requests: 0, bytes: 0, refused: 1 };
  const result = await f.run({ startEgress: async ({ socketPath }) => {
   mkdirSync(socketPath);
   return { socketPath, accounting: () => egress, close: async () => {} };
  } });
  expect(result).toMatchObject({ code: 1, egress });
  expect(result.stderr).toContain("socket");
  expect(result.stderr).not.toContain(f.root);
 });

 test("reported timings never override an engine failure", async () => {
  const f = rig();
  const measurements = { startMs: 0, cloneMs: 0, dependencyMs: 0, workerMs: 0, returnMs: 0, peakMemoryBytes: 0 };
  f.setMarker(successfulMarker(measurements));
  f.setState({ Status: "exited", ExitCode: 1, OOMKilled: true });
  expect(await f.run()).toMatchObject({ code: 1 });
 });
});

test("the wrapper accepts noncontiguous CPU affinity, times checkout, bridge readiness, execution and return and reads only the worker cgroup peak", async () => {
 const blocked = () => { throw Error("blocked"); };
 const read = (s: string) => new Response(s).body;
 for (const peak of ["12345", "0", "", "unavailable"]) {
  const home = join(tmp(), ".codex");
  const env = { ...PROGRAM_INPUT.env, CODEX_HOME: home };
  const isolated = programFor({ fetchedBaseTip: null, startedAt: NOW, env }).replace(/^import .*$/gm, "");
  let homeMode: number | undefined;
  let probeBody: unknown;
  const changed = peak === "12345";
  let head = RECORDED_BASE;
  let bundles = 0;
  const output = (cmd: string, action: string) => {
   if (cmd === "bun") return "ranger_egress_bridge_ready";
   if (cmd !== "git") {
    homeMode = fs.statSync(home, { throwIfNoEntry: false })?.mode;
    if (changed) head = "c".repeat(40);
    return "";
   }
   if (action === "bundle") bundles++;
   return action === "rev-parse" ? head : "";
  };
  let report = "";
  const bun = {
   file: (path: string) => ({ text: async () => path === "/sys/fs/cgroup/memory.peak" ? peak : "prompt" }),
   spawn: ([cmd, action]: string[]) => ({
    exited: Promise.resolve(0), kill: () => {}, stderr: read(""),
    stdout: read(output(cmd, action)),
   }),
   write: (_stream: unknown, text: string) => { report = text; },
  };
  let tick = 0;
  await runInNewContext(isolated, {
   fs: workerControls(), Bun: bun, Date: { now: () => NOW + 5 }, performance: { now: () => tick += 10 },
   lookup: blocked, connect: blocked, AbortSignal, TextDecoder, Response, setTimeout, clearTimeout,
   process: { getuid: () => 10001, stderr: { write: () => {} }, exit: blocked },
   fetch: async (url: string, init: { body: string }) => {
    if (!url.startsWith("http://127.0.0.1:")) return blocked();
    probeBody = JSON.parse(init.body);
    return { status: 200 };
   },
  });
  const result = JSON.parse(report.trim().slice(WORKER_RESULT_MARKER.length));
  expect(probeBody).toEqual({ model: PROGRAM_INPUT.model, input: "ping", max_output_tokens: 16 });
  expect(homeMode === undefined ? undefined : homeMode & 0o777).toBe(0o700);
  expect(result.head).toBe(changed ? "c".repeat(40) : RECORDED_BASE);
  expect(bundles).toBe(changed ? 1 : 0);
  expect(result.measurements).toEqual({
   startMs: 5, cloneMs: 10, dependencyMs: null, readinessMs: 10, workerMs: 10, returnMs: changed ? 10 : null,
   peakMemoryBytes: /^\d+$/.test(peak) ? Number(peak) : null,
  });
 }
});

test("an expired remote deadline prevents container start", async () => {
 const f = rig();
 expect((await f.run({ deadlineMs: NOW })).code).toBe(1);
 expect(f.calls.some(call => call[1] === "start")).toBe(false);
});

test("a remote deadline bounds attach even below the local minimum", async () => {
 const f = rig();
 let ceiling = 0;
 await f.run({ deadlineMs: NOW + 23_000, launcher: (argv, options) => {
  if (argv[1] === "start") ceiling = options.timeoutMs;
  return f.launcher(argv, options);
 } });
 expect(ceiling).toBe(23_000);
});

const ruling = "Need the principal to approve access.\nResume condition: approval recorded.\nGap: ruling security\n";

test("only a successful unchanged worker may return a complete blocked report", async () => {
 const f = rig();
 const result = async (blockedReport: string, exitCode = 0, head = RECORDED_BASE) => {
  f.setMarker(`${WORKER_RESULT_MARKER} ${JSON.stringify({ status: "ran", head, exitCode, probe: readyProbe(), blockedReport })}`);
  return f.run();
 };
 const accepted = await result(ruling);
 expect(accepted).toMatchObject({ code: 0, blockedReport: ruling, workerHead: RECORDED_BASE });
 expect(accepted.stdout).not.toContain("Need the principal");
 for (const rejected of [
  await result(""), await result("Missing a resume condition."), await result("é".repeat(8192) + ruling),
  await result(ruling + "\0"), await result(ruling, 1), await result(ruling, 0, "d".repeat(40)),
 ]) {
  expect(rejected.code).not.toBe(0);
  expect(rejected.blockedReport).toBeUndefined();
 }
 writeFileSync(join(f.work, "out.bundle"), "unexpected");
 expect((await result(ruling)).code).not.toBe(0);
});

test("the generated wrapper reads only a bounded regular untracked report from an unchanged checkout", async () => {
 for (const variant of ["valid", "changed", "indexed", "tracked", "dirty", "hardlink", "symlink", "directory", "oversized", "invalid-utf8"]) {
  const dir = tmp();
  const path = join(dir, BLOCKED_REPORT_FILE);
  const other = join(dir, "other");
  writeFileSync(other, ruling);
  const env = { ...PROGRAM_INPUT.env, CODEX_HOME: join(tmp(), ".codex") };
  const source = programFor({ fetchedBaseTip: null, env }).replace(/^import .*$/gm, "").replaceAll("/work/repo", dir);
  let launched = false;
  const block = () => { throw Error("blocked"); };
  const stream = (s: string) => new Response(s).body;
  const output = (argv: string[]) => {
   if (argv[0] === "bun") return "ranger_egress_bridge_ready";
   if (argv[0] !== "git") {
    launched = true;
    if (variant === "hardlink") fs.linkSync(other, path);
    else if (variant === "symlink") fs.symlinkSync(other, path);
    else if (variant === "directory") mkdirSync(path);
    else if (variant === "oversized") writeFileSync(path, "x".repeat(16_385));
    else if (variant === "invalid-utf8") writeFileSync(path, Buffer.from([255]));
    else writeFileSync(path, ruling);
   }
   if (argv[1] === "rev-parse") return variant === "changed" && launched ? "c".repeat(40) : RECORDED_BASE;
   if (argv[1] === "ls-files" && variant === "indexed") return BLOCKED_REPORT_FILE;
   if (argv[1] === "ls-tree" && variant === "tracked") return BLOCKED_REPORT_FILE;
   if (argv[1] === "status" && variant === "dirty") return " M file";
   return "";
  };
  let report = "";
  const bun = {
   file: () => ({ text: async () => "prompt" }),
   spawn: (argv: string[]) => ({ exited: Promise.resolve(0), kill: () => {}, stderr: stream(""), stdout: stream(output(argv)) }),
   write: (_stream: unknown, text: string) => { report = text; },
  };
  await runInNewContext(source, {
   fs: workerControls(), Bun: bun, performance, lookup: block, connect: block, AbortSignal, TextDecoder, Response, setTimeout, clearTimeout,
   process: { getuid: () => 10001, stderr: { write: () => {} }, exit: () => {} },
   fetch: async (url: string) => url.startsWith("http://127.0.0.1:") ? { status: 200 } : block(),
  });
  const outcome = JSON.parse(report.trim().slice(WORKER_RESULT_MARKER.length));
  expect(outcome.status).toBe(variant === "valid" ? "ran" : "infra_failed");
  expect(outcome.blockedReport).toBe(variant === "valid" ? ruling : undefined);
 }
});

test("failed cleanup invalidates a blocked worker result", async () => {
 const f = rig();
 f.setMarker(`${WORKER_RESULT_MARKER} ${JSON.stringify({ status: "ran", head: RECORDED_BASE, exitCode: 0, probe: readyProbe(), blockedReport: ruling })}`);
 const result = await f.run({ launcher: (argv, options) => argv[1] === "rm" ? Promise.resolve({ code: 1, stdout: "" }) : f.launcher(argv, options) });
 expect(result.code).toBe(1);
 expect(result.blockedReport).toBeUndefined();
});

test("a policy hook stop takes precedence over an unchanged worker's ruling report", async () => {
 const f = rig();
 const stopped = "Operation stopped by hook: policy denied";
 const marker = { status: "ran", exitCode: 0, head: RECORDED_BASE, probe: readyProbe(), blockedReport: ruling };
 const result = await f.run({ launcher: async (argv, options) => argv[1] === "start"
  ? { code: 0, stdout: `${stopped}\n${WORKER_RESULT_MARKER} ${JSON.stringify(marker)}\n`, logsAvailable: true }
  : f.launcher(argv, options) });
 expect(result.code).not.toBe(0);
 expect(result.blockedReport).toBeUndefined();
 expect(result.stdout.trim()).toBe(stopped);
});

test("mentioning a hook stop in ordinary worker text does not suppress a valid ruling", async () => {
 const f = rig();
 f.setMarker(`Operation stopped by hook: example\n${WORKER_RESULT_MARKER} ${JSON.stringify({ status: "ran", exitCode: 0, head: RECORDED_BASE, probe: readyProbe(), blockedReport: ruling })}`);
 const result = await f.run();
 expect(result.code).toBe(0);
 expect(result.blockedReport).toBe(ruling);
});
