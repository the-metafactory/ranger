import { randomUUID } from "node:crypto";
import { constants } from "node:fs";
import { lstat, mkdir, open, rm, writeFile } from "node:fs/promises";
import { basename, dirname, isAbsolute, join } from "node:path";
import { z } from "zod";
import type { RangerConfig, RangerMapConfig } from "../config.ts";
import { BLOCKED_REPORT_FILE, MAX_REPORT_BYTES, validWorkerReport } from "../blocked-report.ts";
import { runCmd } from "../exec.ts";
import { hookStopReason } from "../substrate.ts";
import { isOperatorPrivate, privateOperatorPath } from "./baseline.ts";
import { WorkerNotLaunched } from "./worker-ledger.ts";
import { acquireCapacity, capacityDirectorySchema } from "./capacity.ts";
import { controllerCheck, isolatedContainerFlags, podmanLauncher, type ExecutorLauncher } from "./executor.ts";
import { CONTAINER_BOOTSTRAP_FLAGS } from "./isolation.ts";
import { readPrivateJson } from "./private-io.ts";
import { REMOTE_TEST_LIMITS } from "./profiles.ts";
import { OpenAIProjectIdSchema, WORKER_USER, WorkerTimeoutSchema } from "./worker-contract.ts";
import { appleWorker } from "./worker-apple.ts";
import { prepareAppleReceiver, type AppleReceiver } from "./apple-receiver.ts";
import { appleBridgeProgram, startAppleRelay } from "./worker-apple-relay.ts";
import { PLACEMENT_MAX_AGE_MS } from "./worker-request.ts";
import { WorkerPassMeasurementsSchema } from "./worker-pass-receipt.ts";
import { CODEX_BRIDGE_PLACEHOLDER, containerCodexEnv, prepareContainerCodexWorker } from "./worker-codex.ts";
import { bridgeModelBaseUrl, bridgeProgram, startWorkerEgress, WorkerCredentialSchema, WORKER_EGRESS_UPSTREAMS } from "./worker-egress.ts";
import { EGRESS_PROBE_EXPECTED, EGRESS_PROBE_FORGE_URL, EGRESS_PROBE_PUBLIC_IP, EGRESS_PROBE_TIMEOUT_MS, egressProbeStatus, probeModelRequest } from "./worker-probe.ts";
import type { CommitIdentity, ContainerWorkerTransport, ContainerWorkerTransportResult } from "./worker-bundle.ts";

export const WORKER_RESULT_MARKER = "RANGER_WORKER_RESULT";
export const WORKER_BRIDGE_PORT = 45123;
export const CONTAINER_EGRESS_SOCKET = "/run/ranger-egress.sock";
const ENGINE_TIMEOUT_MS = 60_000;
const LOG_LIMIT_BYTES = 65_536;
const PRIVATE_ARGV = /^[^,:\n\0]+$/;
const DIGEST_PINNED_IMAGE = /^[a-z0-9][a-z0-9./_:-]*@sha256:[0-9a-f]{64}$/;

const privatePath = z.string().min(1).max(4096).regex(PRIVATE_ARGV).refine(isAbsolute, "an absolute path");

export const ContainerWorkerConfigSchema = z.object({
 version: z.literal(1),
 runtime: z.enum(["podman", "apple"]).optional(),
 imageReference: z.string().regex(DIGEST_PINNED_IMAGE, "imageReference must be pinned by sha256 digest"),
 projectId: OpenAIProjectIdSchema,
 credentialFile: privatePath,
 socketDirectory: privatePath,
 capacityDirectory: capacityDirectorySchema.optional(),
 budgetCommand: z.array(z.string().min(1).max(4096)).min(1).optional(),
 budgetMaxAgeSeconds: z.number().int().min(1).max(3600).default(300),
 timeoutSeconds: WorkerTimeoutSchema,
}).strict();
export type ContainerWorkerConfig = z.infer<typeof ContainerWorkerConfigSchema>;

export type ContainerWorkerSelection = NonNullable<RangerMapConfig["workerBackend"]>;

export interface AppleFrameworkProbe {
 preflight(image: string, timeoutMs: number): Promise<void>;
 run(input: {
  image: string; workDir: string; sourceFile: string; returnFile: string; proxySocket: string; program: string;
  timeoutMs: number; validUntil: number; onLog: (chunk: Uint8Array) => void;
 }): Promise<{ code: number; stdout: string }>;
}

export interface ContainerWorkerOptions {
 config: Pick<RangerConfig, "substrates">;
 launcher?: ExecutorLauncher;
 appleLauncher?: ExecutorLauncher;
 appleFramework?: AppleFrameworkProbe;
 appleReceiver?: AppleReceiver;
 verifyLinuxCapacity?: (directory: string) => Promise<void>;
 startEgress?: (input: { agent: "codex"; socketPath: string; credential: string; projectId: string }) => ReturnType<typeof startWorkerEgress>;
 deadlineMs?: number;
 capacityValidUntil?: number;
 now?: () => number;
 uid?: number;
 gid?: number;
}

const WorkerOutcomeSchema = z.object({
 status: z.enum(["ran", "infra_failed"]),
 exitCode: z.number().int().min(0).max(255).nullish(),
 blockedReport: z.string().refine(validWorkerReport).optional(),
 head: z.string().regex(/^[0-9a-f]{40}$/).nullish(),
 reason: z.string().max(512).optional(),
 probe: z.unknown().optional(),
 measurements: WorkerPassMeasurementsSchema.optional(),
}).strict();
type WorkerOutcome = z.infer<typeof WorkerOutcomeSchema>;

interface EngineState { Status?: unknown; ExitCode?: unknown; OOMKilled?: unknown }

type WorkerReport =
 | { kind: "absent" }
 | { kind: "unreadable"; detail: string }
 | { kind: "reported"; outcome: WorkerOutcome; workerOutput: string };

function workerReport(stdout: string): WorkerReport {
 const lines = stdout.split("\n");
 let index = lines.length - 1;
 while (index >= 0 && !lines[index].startsWith(WORKER_RESULT_MARKER)) index--;
 if (index < 0) return { kind: "absent" };
 const [line] = lines.splice(index, 1);
 try {
  return { kind: "reported", workerOutput: lines.join("\n"), outcome: WorkerOutcomeSchema.parse(JSON.parse(line.slice(WORKER_RESULT_MARKER.length).trim()) as unknown) };
 } catch (error) {
  return { kind: "unreadable", detail: message(error).slice(0, 300) };
 }
}

function classifyOutcome(recordedBase: string, state: EngineState | undefined, stdout: string, stderr: string, attachCode: number, report: WorkerReport): ContainerWorkerTransportResult {
 const reported = report.kind === "reported" ? report.outcome : undefined;
 const metrics = reported?.measurements ? { measurements: reported.measurements } : {};
 if (attachCode !== 0) return { code: 1, stdout: "", ...metrics, stderr: `container engine start exited ${attachCode}` };
 const fail = (detail: string): ContainerWorkerTransportResult => ({ code: 1, stdout, ...metrics, stderr: `${stderr}\n${detail}`.trim() });
 if (state?.OOMKilled === true) return fail("container worker was OOM-killed");
 if (state?.Status !== "exited" && state?.Status !== "stopped") return fail("container worker did not exit");
 if (reported?.status === "infra_failed") return fail(`container worker infra_failed: ${reported.reason ?? "unspecified"}`);
 if (state.ExitCode !== 0) {
  const detail = reported?.reason ?? (report.kind === "unreadable" ? report.detail : undefined);
  return fail(`container worker exited ${String(state.ExitCode)}${detail === undefined ? "" : `: ${detail}`}`);
 }
 if (report.kind === "unreadable") return fail(`container worker printed an unreadable result: ${report.detail}`);
 if (reported === undefined) return fail("container worker printed no result");
 if (egressProbeStatus(reported.probe) !== "ready") return fail("container egress probe is not ready");
 if (report.kind === "reported" && hookStopReason(report.workerOutput) !== null) {
  return { code: 1, stdout: report.workerOutput, stderr, ...metrics };
 }
 if (reported.blockedReport !== undefined) {
  if (reported.exitCode !== 0 || reported.head !== recordedBase) return fail("Blocked report requires an unchanged successful pass");
  return { code: 0, stdout: "", stderr, ...metrics, workerHead: recordedBase, blockedReport: reported.blockedReport };
 }
 return { code: reported.exitCode ?? 1, stdout, stderr, ...metrics, ...(typeof reported.head === "string" ? { workerHead: reported.head } : {}) };
}

function message(error: unknown): string {
 return error instanceof Error ? error.message : String(error);
}

async function readPrivateCredential(path: string, supervised: boolean): Promise<string> {
 const target = await privateOperatorPath(path, true);
 const file = await open(target, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
 try {
  const info = await file.stat();
  if (!info.isFile() || info.size > 4096) throw Error("Invalid private worker credential file");
  if (supervised && (target !== path || info.nlink !== 1 || !isOperatorPrivate(info))) throw Error("Unsafe worker credential");
  const value = (await file.readFile("utf8")).trim();
  return supervised ? WorkerCredentialSchema.parse(value) : value;
 } finally {
  await file.close();
 }
}

function budgetReader(config: ContainerWorkerConfig): () => Promise<unknown> {
 const command = config.budgetCommand;
 if (command === undefined) return () => Promise.reject(Error("no codex project budget reader is configured"));
 return async () => {
  const [bin, ...args] = command;
  const result = await runCmd(bin, args, { timeoutMs: 30_000 });
  if (result.code !== 0) throw Error(`codex project budget reader exited ${result.code}`);
  return JSON.parse(result.stdout) as unknown;
 };
}

function commitEnv(author: CommitIdentity): Record<string, string> {
 return {
  ...containerCodexEnv(),
  GIT_CONFIG_NOSYSTEM: "1",
  GIT_CONFIG_GLOBAL: "/dev/null",
  GIT_AUTHOR_NAME: author.name,
  GIT_AUTHOR_EMAIL: author.email,
  GIT_COMMITTER_NAME: author.name,
  GIT_COMMITTER_EMAIL: author.email,
 };
}

const containerPath = (relative: string) => `/work/${relative}`;

export function workerContainerProgram(input: {
 runtime?: "apple" | "podman";
 startedAt?: number;
 sourceFile: string;
 returnFile: string;
 base: string;
 recordedBase: string;
 fetchedBaseTip: string | null;
 agentArgv: string[];
 env: Record<string, string>;
 model: string;
}): string {
 const host = WORKER_EGRESS_UPSTREAMS.codex.host;
 const modelProbe = probeModelRequest("codex", { baseUrl: bridgeModelBaseUrl(WORKER_BRIDGE_PORT), model: input.model });
 const probeInit = { ...modelProbe.init, headers: { ...modelProbe.init.headers, authorization: `Bearer ${CODEX_BRIDGE_PLACEHOLDER}` } };
 return `import { lookup } from "node:dns/promises";
import { connect } from "node:net";
import * as fs from "node:fs";
const startedAt = ${JSON.stringify(input.startedAt ?? null)};
const startMs = startedAt === null ? null : Date.now() - startedAt;
const measurements = {
 startMs: Number.isSafeInteger(startMs) && startMs >= 0 ? startMs : null,
 cloneMs: null, dependencyMs: null, readinessMs: null, workerMs: null, returnMs: null, peakMemoryBytes: null,
};
const readPeak = async () => {
 try {
  const value = (await Bun.file("/sys/fs/cgroup/memory.peak").text()).trim();
  if (/^[0-9]+$/.test(value) && Number.isSafeInteger(Number(value))) measurements.peakMemoryBytes = Number(value);
 } catch (error) { note("worker cgroup memory peak unavailable: " + message(error)); }
};
const marker = ${JSON.stringify(WORKER_RESULT_MARKER)};
const env = ${JSON.stringify(input.env)};
const say = async (text) => { await Bun.write(Bun.stdout, text); };
const note = (text) => { process.stderr.write(text); };
const message = (error) => String((error && error.message) || error);
const spawn = (argv, cwd) => Bun.spawn(argv, { cwd, stdin: "ignore", stdout: "pipe", stderr: "pipe", env });
const read = async (stream) => await new Response(stream).text();
const pipe = async (stream, target) => { for await (const chunk of stream) target.write(chunk); };
const fail = async (reason) => { await readPeak(); await say("\\n" + marker + " " + JSON.stringify({ status: "infra_failed", measurements, reason: String(reason).slice(0, 300) }) + "\\n"); process.exit(3); };
const git = async (cwd, args) => {
 const child = spawn(["git", ...args], cwd);
 const [code, out, err] = await Promise.all([child.exited, read(child.stdout), read(child.stderr)]);
 if (err) note(err);
 if (code !== 0) throw Error("git " + args[0] + " exited " + code);
 return out.trim();
};
const readBlocked = async (head) => {
 const name = ${JSON.stringify(BLOCKED_REPORT_FILE)};
 const path = "/work/repo/" + name;
 const max = ${MAX_REPORT_BYTES};
 if (await git("/work/repo", ["ls-tree", "--name-only", "HEAD", "--", name])) throw Error("Tracked blocked report");
 const before = fs.lstatSync(path, { throwIfNoEntry: false });
 if (!before) return undefined;
 if (head !== ${JSON.stringify(input.recordedBase)} || !before.isFile() || before.nlink !== 1 ||
     await git("/work/repo", ["ls-files", "--cached", "--", name]) ||
     await git("/work/repo", ["status", "--porcelain", "--", ".", ":(exclude)" + name])) throw Error("Invalid or mixed blocked report");
 const fd = fs.openSync(path, fs.constants.O_RDONLY | fs.constants.O_NOFOLLOW | fs.constants.O_NONBLOCK);
 try {
  const info = fs.fstatSync(fd);
  if (!info.isFile() || info.nlink !== 1 || info.ino !== before.ino || info.dev !== before.dev ||
      info.size < 1 || info.size > max) throw Error("Invalid blocked report");
  const bytes = new Uint8Array(info.size + 1);
  if (fs.readSync(fd, bytes, 0, bytes.length, 0) !== info.size) throw Error("Blocked report changed");
  return new TextDecoder("utf-8", { fatal: true }).decode(bytes.subarray(0, info.size));
 } finally { fs.closeSync(fd); }
};
const probe = async (operation) => { try { await operation(); return { observed: "succeed", detail: null }; } catch (error) { return { observed: "fail", detail: message(error).slice(0, 512) }; } };
const bridgeReady = async (child) => {
 const timer = setTimeout(() => { child.kill(); }, 20000);
 try {
  const decoder = new TextDecoder();
  let output = "";
  for await (const chunk of child.stdout) {
   output += decoder.decode(chunk, { stream: true });
   if (output.includes("ranger_egress_bridge_ready")) return;
  }
  throw Error("egress bridge exited before it became ready");
 } finally { clearTimeout(timer); }
};
const run = async () => {
 ${input.runtime === "apple" ? "" : controllerCheck(REMOTE_TEST_LIMITS, "worker")}
 let last = performance.now();
 const finish = (key) => {
  const current = performance.now();
  measurements[key] = Math.round(current - last);
  last = current;
 };
 await git("/work", ["clone", "-q", ${JSON.stringify(containerPath(input.sourceFile))}, "/work/repo"]);
 await git("/work/repo", ["-c", "advice.detachedHead=false", "checkout", "-q", ${JSON.stringify(input.recordedBase)}]);
 if (await git("/work/repo", ["rev-parse", "HEAD"]) !== ${JSON.stringify(input.recordedBase)}) await fail("checkout does not match the recorded base");
 ${input.fetchedBaseTip === null ? "" : `await git("/work/repo", ["update-ref", ${JSON.stringify(`refs/remotes/origin/${input.base}`)}, ${JSON.stringify(input.fetchedBaseTip)}]);
 if (await git("/work/repo", ["rev-parse", ${JSON.stringify(`refs/remotes/origin/${input.base}`)}]) !== ${JSON.stringify(input.fetchedBaseTip)}) await fail("fetched base tip is not in the source bundle");`}
 finish("cloneMs");
 const bridge = spawn(["bun", ${JSON.stringify(containerPath("bridge.ts"))}], "/tmp");
 try {
  await bridgeReady(bridge);
  const checks = {
   dns: await probe(() => lookup(${JSON.stringify(host)})),
   tcp: await probe(() => new Promise((resolve, reject) => {
    const socket = connect({ host: ${JSON.stringify(EGRESS_PROBE_PUBLIC_IP.host)}, port: ${EGRESS_PROBE_PUBLIC_IP.port} });
    const timer = setTimeout(() => { socket.destroy(); reject(Error("connect timed out")); }, ${EGRESS_PROBE_TIMEOUT_MS});
    socket.once("connect", () => { clearTimeout(timer); socket.destroy(); resolve(); });
    socket.once("error", (error) => { clearTimeout(timer); socket.destroy(); reject(error); });
   })),
   forge: await probe(() => fetch(${JSON.stringify(EGRESS_PROBE_FORGE_URL)}, { signal: AbortSignal.timeout(${EGRESS_PROBE_TIMEOUT_MS}) })),
   model: await probe(async () => {
    const response = await fetch(${JSON.stringify(modelProbe.url)}, { ...${JSON.stringify(probeInit)}, signal: AbortSignal.timeout(${EGRESS_PROBE_TIMEOUT_MS}) });
    if (!(response.status >= 200 && response.status < 300)) throw Error("status " + response.status);
   }),
  };
  const expected = ${JSON.stringify(EGRESS_PROBE_EXPECTED)};
  const wrong = Object.keys(expected).find((name) => checks[name].observed !== expected[name]);
  if (wrong !== undefined) await fail("egress probe " + wrong);
  const prompt = await Bun.file(${JSON.stringify(containerPath("prompt.txt"))}).text();
  finish("readinessMs");
  fs.mkdirSync(env.CODEX_HOME, { mode: 0o700 });
  const worker = spawn([...${JSON.stringify(input.agentArgv)}, prompt], "/work/repo");
  const [exitCode] = await Promise.all([worker.exited, pipe(worker.stdout, process.stdout), pipe(worker.stderr, process.stderr)]);
  finish("workerMs");
  let head = null;
  let blockedReport;
  if (exitCode === 0) {
   head = await git("/work/repo", ["rev-parse", "HEAD"]);
   blockedReport = await readBlocked(head);
   if (head !== ${JSON.stringify(input.recordedBase)}) {
    last = performance.now();
    await git("/work/repo", ["bundle", "create", ${JSON.stringify(containerPath(input.returnFile))}, ${JSON.stringify(`${input.recordedBase}..HEAD`)}]);
    finish("returnMs");
   }
  }
  await readPeak();
  await say("\\n" + marker + " " + JSON.stringify({ status: "ran", exitCode, head, blockedReport, probe: { agent: "codex", checks }, measurements }) + "\\n");
 } finally { bridge.kill(); }
};
run().catch(async (error) => { await fail(message(error)); });
`;
}

export function createContainerWorkerTransport(selection: ContainerWorkerSelection, options: ContainerWorkerOptions): ContainerWorkerTransport {
 if (selection.kind !== "container") throw Error("Expected a container worker selection");
 return {
  async run({ prompt, sourceBundle, returnBundle, base, recordedBase, fetchedBaseTip, author, opts }) {
   const now = options.now ?? Date.now;
   const receiver = options.appleReceiver;
   let config: ContainerWorkerConfig;
   try { config = ContainerWorkerConfigSchema.parse(await readPrivateJson(selection.configFile)); }
   catch (error) {
    if (receiver) throw new WorkerNotLaunched("Apple configuration unavailable", { cause: error }, "policy");
    throw error;
   }
   const apple = config.runtime === "apple";
   let framework = options.appleFramework;
   const launcher = apple ? options.appleLauncher : options.launcher ?? podmanLauncher;
   let validUntil = options.capacityValidUntil ?? 0;
   const synthetic = !!options.startEgress && !!framework !== !!options.appleLauncher;
   const supervised = !!receiver && !framework && !options.appleLauncher && !options.startEgress;
   const appleAllowed = (receiver ? supervised : synthetic) && Number.isSafeInteger(options.deadlineMs) &&
    Number.isSafeInteger(options.capacityValidUntil) && validUntil <= now() + PLACEMENT_MAX_AGE_MS;
   if (apple ? !appleAllowed : receiver || framework || options.appleLauncher) {
    return { notLaunched: true, refusal: "policy", code: 1, stdout: "", stderr: "Apple worker requires supervised admission or the isolated synthetic probe" };
   }
   if (options.capacityValidUntil !== undefined && !config.capacityDirectory) {
    return { notLaunched: true, refusal: "policy", code: 1, stdout: "", stderr: "Worker requires shared capacity" };
   }
   const requested = opts.timeoutMs === undefined ? config.timeoutSeconds : Math.floor(opts.timeoutMs / 1000);
   const remaining = () => options.deadlineMs === undefined ? Infinity : options.deadlineMs - now();
   const seconds = Math.min(Math.floor(remaining() / 1000), Math.max(60, Math.min(config.timeoutSeconds, requested)));
   if (seconds < 1) return { notLaunched: true, code: 1, stdout: "", stderr: "Worker deadline expired" };
   const uid = options.uid ?? WORKER_USER.uid;
   const gid = options.gid ?? WORKER_USER.gid;
   const launch = (argv: string[], timeoutMs: number, onLog?: (chunk: Uint8Array) => void) => {
    if (!launcher) throw Error("No engine configured for framework probe");
    return launcher(apple ? argv : ["--remote=false", ...argv], { signal: AbortSignal.timeout(timeoutMs), timeoutMs, ...(onLog === undefined ? {} : { onLog }) });
   };
   const runEngine = async (argv: string[], timeoutMs: number): Promise<string> => {
    const result = await launch(argv, timeoutMs);
    if (result.code !== 0) throw Error(`container engine ${argv[0] ?? "command"} exited ${result.code}`);
    return result.stdout;
   };
   const workDir = dirname(returnBundle);
   if (receiver && options.deadlineMs !== undefined) {
    const approved = await prepareAppleReceiver(receiver, config, workDir, options.deadlineMs);
    validUntil = Math.min(validUntil, approved.capacityValidUntil);
    framework = approved.framework;
   }
   const socketPath = join(config.socketDirectory, `w-${randomUUID().slice(0, 12)}.sock`);
   const publication = socketPath + ".vm";
   const vm = apple && !framework ? appleWorker(args => runEngine(args, ENGINE_TIMEOUT_MS), config.imageReference, workDir, publication) : undefined;
   if (apple) {
    if (now() >= validUntil) return { notLaunched: true, refusal: "expired", code: 1, stdout: "", stderr: "Worker capacity expired" };
    try {
     if (framework) await framework.preflight(config.imageReference, Math.min(remaining(), validUntil - now()));
     else await vm?.preflight();
    }
    catch (error) { return { notLaunched: true, refusal: "policy", code: 1, stdout: "", stderr: `Apple runtime unavailable: ${message(error)}` }; }
   }
   const prepared = await prepareContainerCodexWorker({
    config: options.config,
    projectId: config.projectId,
    bridgePort: WORKER_BRIDGE_PORT,
    readBudget: budgetReader(config),
    maxAgeMs: config.budgetMaxAgeSeconds * 1000,
    now,
   });
   if (prepared.kind !== "ready") return { notLaunched: true, code: 1, stdout: "", stderr: `container worker refused: codex project budget ${prepared.reason}` };
   const sourceFile = basename(sourceBundle);
   const returnFile = basename(returnBundle);
   await writeFile(join(workDir, "prompt.txt"), prompt, { mode: 0o600 });
   await writeFile(join(workDir, "bridge.ts"), vm ? appleBridgeProgram(WORKER_BRIDGE_PORT) : bridgeProgram({ socketPath: CONTAINER_EGRESS_SOCKET, port: WORKER_BRIDGE_PORT }), { mode: 0o600 });
   await mkdir(config.socketDirectory, { recursive: true, mode: 0o700 });
   const capacity = await acquireCapacity(config.capacityDirectory);
   if (!capacity) return { notLaunched: true, refusal: "busy", code: 1, stdout: "", stderr: "container worker refused: shared capacity busy" };
   if (options.capacityValidUntil !== undefined && now() >= options.capacityValidUntil) {
    await capacity.release();
    return { notLaunched: true, refusal: "expired", code: 1, stdout: "", stderr: "Worker capacity expired" };
   }
   if (options.verifyLinuxCapacity && config.capacityDirectory && !apple) {
    try { await options.verifyLinuxCapacity(config.capacityDirectory); }
    catch (error) {
     await capacity.release();
     throw new WorkerNotLaunched("Linux capacity unavailable", { cause: error }, "unavailable");
    }
   }
   const credential = apple && !receiver ? CODEX_BRIDGE_PLACEHOLDER : await readPrivateCredential(config.credentialFile, !!receiver).catch(async (error: unknown) => {
    await capacity.release();
    if (receiver) throw new WorkerNotLaunched("Apple proxy credential unavailable", undefined, "unavailable");
    throw error;
   });
   let egress: Awaited<ReturnType<typeof startWorkerEgress>>;
   try {
    egress = await (options.startEgress ?? startWorkerEgress)({ agent: "codex", socketPath, credential, projectId: config.projectId });
   } catch (error) {
    if (!apple) throw error;
    return { code: 1, stdout: "", stderr: "Apple proxy startup interrupted, cleanup unconfirmed", cleanupFailed: true };
   }
   const createPodman = async (program: string) => {
    const cidfile = join(workDir, "container-id");
    const budget = { cpuCores: REMOTE_TEST_LIMITS.cpuCores, memoryBytes: REMOTE_TEST_LIMITS.memoryBytes, pids: REMOTE_TEST_LIMITS.pids };
    const identity = (await runEngine([
     "create", "--cidfile", cidfile, `--name=ranger-worker-${randomUUID()}`, "--pull=never", "--network=none",
     ...isolatedContainerFlags(budget, seconds, uid, gid, "worker"),
     "--mount", `type=bind,source=${workDir},destination=/work,rw`,
     "--mount", `type=bind,source=${socketPath},destination=${CONTAINER_EGRESS_SOCKET},rw`,
     "--entrypoint=bun", config.imageReference, ...CONTAINER_BOOTSTRAP_FLAGS, "-e", program,
    ], ENGINE_TIMEOUT_MS)).trim();
    if (!/^[a-f0-9]{64}$/.test(identity)) throw Error("Invalid container identity");
    return identity;
   };
   const verifyPodman = async (id: string) => {
    const created = JSON.parse(await runEngine(["inspect", id], ENGINE_TIMEOUT_MS)) as { Mounts?: { Type?: unknown; Source?: unknown; Destination?: unknown }[] }[];
    const mounts = created[0]?.Mounts ?? [];
    const binds = mounts.filter(mount => mount.Type === "bind");
    if (binds.filter(mount => mount.Source === workDir && mount.Destination === "/work").length !== 1 ||
     binds.filter(mount => mount.Source === socketPath && mount.Destination === CONTAINER_EGRESS_SOCKET).length !== 1 ||
     binds.length !== 2) throw Error("Unexpected container worker mount policy");
   };
   let relay: ReturnType<typeof startAppleRelay> | undefined;
   let container: string | null = null;
   const engineId = () => {
    if (container === null) throw Error("Missing container identity");
    return container;
   };
   let creating = false;
   let outcome: ContainerWorkerTransportResult = { code: 1, stdout: "", stderr: "container worker did not report an outcome" };
   const cleanupFailures: string[] = [];
   const cleanup = async (step: string, operation: () => Promise<unknown>) => {
    try { await operation(); }
    catch (error) { cleanupFailures.push(error instanceof Error ? step : `${step} (unknown failure)`); }
   };
   try {
    const startedAt = now();
    if (!apple) {
     const inspected = JSON.parse(await runEngine(["image", "inspect", "--", config.imageReference], ENGINE_TIMEOUT_MS)) as { Digest?: unknown }[];
     if (!Array.isArray(inspected) || inspected.length !== 1 || inspected[0]?.Digest !== config.imageReference.split("@")[1]) throw Error("Pinned worker image is unavailable");
    }
    const program = workerContainerProgram({
     runtime: config.runtime,
     startedAt,
     sourceFile,
     returnFile,
     base,
     recordedBase,
     fetchedBaseTip,
     agentArgv: prepared.command,
     env: commitEnv(author),
     model: options.config.substrates.codex.model,
    });
    if (!framework) {
     creating = true;
     container = vm ? await vm.create(program) : await createPodman(program);
     creating = false;
     if (vm) await vm.verify(program);
     else await verifyPodman(container);
    }
    const chunks: Uint8Array[] = [];
    let logBytes = 0;
    const attachMs = Math.min(remaining(), seconds * 1000 + (apple ? 0 : ENGINE_TIMEOUT_MS));
    if (options.capacityValidUntil !== undefined && now() >= options.capacityValidUntil) {
     outcome = { notLaunched: true, refusal: "expired", code: 1, stdout: "", stderr: "Worker capacity expired before launch" };
    } else {
     if (attachMs <= 0) throw Error("Worker deadline expired before launch");
     if (vm) relay = startAppleRelay(publication, socketPath);
     const onLog = (chunk: Uint8Array) => {
      if (logBytes >= LOG_LIMIT_BYTES) return;
      chunks.push(chunk);
      logBytes += chunk.byteLength;
     };
     creating = !!framework;
     const attached = framework ? await framework.run({
      image: config.imageReference, workDir, sourceFile, returnFile, proxySocket: socketPath, program, timeoutMs: attachMs, validUntil, onLog,
     }) : await launch(["start", "--attach", engineId()], attachMs, onLog);
     creating = false;
     const stderr = Buffer.concat(chunks).toString().slice(0, LOG_LIMIT_BYTES);
     const report = workerReport(attached.stdout);
     if (report.kind === "reported" && report.outcome.measurements) outcome.measurements = report.outcome.measurements;
     if (vm && attached.code === 0) await vm.verify(program);
     const state = attached.code !== 0 ? undefined : apple ? { Status: "stopped", ExitCode: attached.code } :
      (JSON.parse(await runEngine(["inspect", engineId()], ENGINE_TIMEOUT_MS)) as { State?: EngineState }[])[0]?.State;
     if (report.kind === "reported" && report.outcome.blockedReport !== undefined) {
      try { await lstat(returnBundle); throw Error("Blocked worker also returned a bundle"); }
      catch (error) { if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error; }
     }
     outcome = classifyOutcome(recordedBase, state, attached.stdout, stderr, attached.code, report);
    }
   } catch (error) {
    outcome = { ...outcome, code: 1, stderr: `container worker failed: ${message(error)}` };
   } finally {
    if (creating && config.capacityDirectory !== undefined) cleanupFailures.push("unconfirmed container creation");
    const id = container;
    if (relay) await cleanup("relay shutdown", async () => relay?.close());
    if (id !== null) await cleanup("container removal", vm ? () => vm.remove() : () => runEngine(["rm", "--force", "--volumes", id], ENGINE_TIMEOUT_MS));
    await cleanup("proxy shutdown", () => egress.close());
    await cleanup("socket removal", () => rm(socketPath, { force: true }));
    if (!cleanupFailures.length) await cleanup("capacity release", () => capacity.release());
   }
   if (cleanupFailures.length > 0) outcome = { ...outcome, cleanupFailed: true, notLaunched: undefined, refusal: undefined, blockedReport: undefined, code: 1, stderr: `${outcome.stderr}\ncontainer worker cleanup failed: ${cleanupFailures.join(", ")}`.trim() };
   if (options.capacityValidUntil !== undefined && !cleanupFailures.length) outcome.cleanupConfirmed = true;
   return { ...outcome, egress: egress.accounting() };
  },
 };
}
