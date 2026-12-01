import { afterEach, describe, expect, test } from "bun:test";
import { existsSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { loadConfig, type RangerConfig } from "../src/config.ts";
import type { ExecutorLauncher } from "../src/remote-test/executor.ts";
import { createContainerWorkerTransport, workerContainerProgram, WORKER_RESULT_MARKER, type ContainerWorkerSelection } from "../src/remote-test/worker-container.ts";

const roots: string[] = [];
afterEach(() => { for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true }); });
const tmp = () => { const dir = mkdtempSync(join(tmpdir(), "worker-container-")); roots.push(dir); return dir; };

const NOW = 1_900_000_000_000;
const DIGEST = "sha256:" + "a".repeat(64);
const IMAGE = `localhost/worker@${DIGEST}`;

function config(): RangerConfig {
 const dir = tmp();
 writeFileSync(join(dir, "ranger.yaml"), "bot:\n  identity: ivy-agent\nmaps:\n  - repo: acme/widgets\n    root: 1\n");
 return loadConfig(join(dir, "ranger.yaml"), {}).config;
}

const budget = () => ({ projectId: "proj_worker", hardLimitEnforced: true, limitUsd: 20, spentUsd: 4, readAt: NOW, periodStart: NOW - 86_400_000, resetsAt: NOW + 86_400_000 });

interface Rig {
 root: string;
 selection: ContainerWorkerSelection;
 calls: string[][];
 work: string;
 setMarker: (marker: string | null) => void;
 setMounts: (mounts: { Type: string; Source?: string; Destination?: string }[]) => void;
 setDigest: (digest: string) => void;
 launcher: ExecutorLauncher;
 run: () => Promise<{ code: number; stdout: string; stderr: string }>;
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
 let marker: string | null = `${WORKER_RESULT_MARKER} ${JSON.stringify({ status: "ran", exitCode: 0, probe: readyProbe() })}`;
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
  if (command === "inspect") return { code: 0, stdout: JSON.stringify([{ Mounts: mounts, State: { Status: "exited", ExitCode: 0, OOMKilled: false } }]) };
  if (command === "start") {
   if (marker === null) return { code: 1, stdout: "", logsAvailable: true };
   return { code: 0, stdout: `worker output\n${marker}\n`, logsAvailable: true };
  }
  return { code: 0, stdout: "" };
 };
 const selection: ContainerWorkerSelection = { kind: "container", configFile, stateRoot: join(secrets, "state") };
 const run = () => createContainerWorkerTransport(selection, { config: config(), launcher, now: () => NOW }).run({
  prompt: "do the node", sourceBundle: join(work, "source.bundle"), returnBundle: join(work, "out.bundle"), base: "main",
  recordedBase: "b".repeat(40), fetchedBaseTip: "a".repeat(40), author: { name: "ivy-agent", email: "ivy-agent@users.noreply.github.com" }, opts: {},
 });
 return { root, selection, calls, work, launcher, run,
  setMarker: (value) => { marker = value; }, setMounts: (value) => { mounts = value; }, setDigest: (value) => { digest = value; } };
}

function readyProbe() {
 return { agent: "codex", checks: { dns: { observed: "fail", detail: "refused" }, tcp: { observed: "fail", detail: "refused" }, forge: { observed: "fail", detail: "refused" }, model: { observed: "succeed", detail: null } } };
}

describe("container worker program", () => {
 test("the generated in-container program parses", () => {
  const program = workerContainerProgram({
   sourceFile: "source.bundle", returnFile: "out.bundle", base: "main", recordedBase: "b".repeat(40), fetchedBaseTip: "a".repeat(40),
   author: { name: "ivy-agent", email: "ivy-agent@users.noreply.github.com" }, agentArgv: ["codex", "exec"],
   env: { PATH: "/usr/local/bin:/usr/bin:/bin", HOME: "/tmp" }, model: "gpt-5",
  });
  expect(() => new Bun.Transpiler({ loader: "ts" }).transformSync(program)).not.toThrow();
  expect(program).toContain("ranger_egress_bridge_ready");
  expect(program).toContain(JSON.stringify(WORKER_RESULT_MARKER));
  expect(program).toContain(JSON.stringify(`${"b".repeat(40)}..HEAD`));
  expect(program).toContain("refs/remotes/origin/main");
  expect(program).toContain(JSON.stringify("a".repeat(40)));
 });

 test("the program materializes the base ref only when the supervisor fetched a tip", () => {
  const build = (fetchedBaseTip: string | null) => workerContainerProgram({
   sourceFile: "source.bundle", returnFile: "out.bundle", base: "main", recordedBase: "b".repeat(40), fetchedBaseTip,
   author: { name: "ivy-agent", email: "ivy-agent@users.noreply.github.com" }, agentArgv: ["codex", "exec"],
   env: { PATH: "/usr/bin", HOME: "/tmp" }, model: "gpt-5",
  });
  expect(build("a".repeat(40))).toContain("update-ref");
  expect(build(null)).not.toContain("update-ref");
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
 });

 test("fails the pass when the container worker is OOM-killed or exits without a result", async () => {
  const f = rig();
  f.setMarker(null);
  const result = await f.run();
  expect(result.code).toBe(1);
  expect(result.stderr).toContain("container engine start");
  expect(f.calls.some(call => call[1] === "rm")).toBe(true);
 });

 test("refuses a container that adds a mount the worker pass never asked for", async () => {
  const f = rig();
  const original = f.launcher;
  const launcher: ExecutorLauncher = async (argv, options) => {
   const result = await original(argv, options);
   if (argv[1] === "create") f.setMounts([{ Type: "bind", Source: "/private/credentials", Destination: "/secret" }, { Type: "tmpfs", Destination: "/tmp" }]);
   return result;
  };
  const result = await createContainerWorkerTransport(f.selection, { config: config(), launcher, now: () => NOW }).run({
   prompt: "do it", sourceBundle: join(f.work, "source.bundle"), returnBundle: join(f.work, "out.bundle"), base: "main",
   recordedBase: "b".repeat(40), fetchedBaseTip: "a".repeat(40), author: { name: "ivy-agent", email: "ivy-agent@users.noreply.github.com" }, opts: {},
  });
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
