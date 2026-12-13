import { observePlacement, receiptProof } from "./placement-evidence.ts";
import { createHash, randomUUID } from "node:crypto";
import { lstat, unlink, writeFile } from "node:fs/promises";
import { dirname, join } from "node:path";
import { isDeepStrictEqual } from "node:util";
import { z } from "zod";
import { privateDirectory } from "./artifacts.ts";
import { privateOperatorPath } from "./baseline.ts";
import { RemoteTestJobSchema, Sha256Schema } from "./contract.ts";
import { PlacementIntentSchema, type PlacementIntent } from "./placement-intent.ts";
import { endpointDigest, memberFor, poolCandidates, readWorkerConfig, WorkerEndpointSchema, type WorkerEndpoint, type WorkerPool } from "./worker-pool.ts";
import { admitPlacement, advancePlacement, markDisconnected, matchesPlacementLookup, recordPlacementRefusal, releasePlacement, reservePlacement } from "./placement.ts";
import { readSavedWorkerEvidence, saveJob, savePooledRequest } from "./private-io.ts";
import { readBundleSnapshot, runStdio, stdioInput, sshInvocation, sshRunner, type SshRunner } from "./ssh-client.ts";
import { SSH_LIMITS } from "./ssh-protocol.ts";
import type { ContainerWorkerTransport } from "./worker-bundle.ts";
import { validateRecordedPass, workerBundleDigest, workerRequestDigest, WorkerNotLaunched, type RecordedPass } from "./worker-ledger.ts";
import { WorkerPassReceiptSchema } from "./worker-pass-receipt.ts";
import { WorkerRefusalSchema, WorkerRequestSchema, WorkerSshTargetSchema, type WorkerRequest, type WorkerSshTarget } from "./worker-request.ts";

export class WorkerSubmissionPending extends Error {}
export class WorkerSubmissionRefused extends WorkerNotLaunched {}

export interface WorkerSshContext {
 acceptsBlockedReport?: true;
 placement?: PlacementIntent;
 pool?: boolean;
 liveWork?: { attemptId: string; sessionId: string };
 repository: string;
 generation: number;
 scopeId: string;
 stateRoot: string;
 runner?: SshRunner;
 fence?: (action: string) => void;
 signal?: AbortSignal;
}

const encodedLimit = 4 * Math.ceil(SSH_LIMITS.bundleBytes / 3);
const responseBytes = encodedLimit + SSH_LIMITS.responseBytes;
const wire = z.union([
 z.object({ receipt: WorkerPassReceiptSchema, bundle: z.string().min(1).max(encodedLimit).nullable() }).strict(),
 z.object({ refused: z.literal(true), requestDigest: Sha256Schema, reason: WorkerRefusalSchema.optional() }).strict(),
]);

function canonicalBundle(text: string): Buffer {
 if (text.length % 4 !== 0 || !/^[a-zA-Z0-9+/]+={0,2}$/.test(text)) throw Error("Invalid worker bundle encoding");
 const bundle = Buffer.from(text, "base64");
 const tail = text.endsWith("==") ? 1 : text.endsWith("=") ? 2 : 0;
 if (tail && bundle.subarray(-tail).toString("base64") !== text.slice(-4)) throw Error("Noncanonical worker bundle padding");
 return bundle;
}

function decode(request: WorkerRequest, stdout: string) {
 if (Buffer.byteLength(stdout) > responseBytes) throw Error("Worker reply too large");
 const response = wire.parse(JSON.parse(stdout));
 if ("refused" in response) {
  if (response.requestDigest !== workerRequestDigest(request)) throw Error("Worker refusal does not match request");
  return response;
 }
 const bundle = response.bundle === null ? null : canonicalBundle(response.bundle);
 return validateRecordedPass(request, { receipt: response.receipt, bundle });
}

async function paths(context: Pick<WorkerSshContext, "stateRoot">, jobId: string) {
 const { stateRoot } = context;
 await privateDirectory(stateRoot);
 const id = RemoteTestJobSchema.innerType().shape.jobId.parse(jobId);
 return {
  request: await privateOperatorPath(join(stateRoot, id + ".request.json")),
  receipt: join(stateRoot, id + ".receipt.json"),
 };
}

type LookupTarget = WorkerEndpoint & { hostId?: string };

export async function readWorkerSshTarget(path: string, lookup?: { stateRoot: string; jobId: string }): Promise<LookupTarget> {
 const config = await readWorkerConfig(path);
 if (!("targets" in config)) return config;
 if (!lookup) throw Error("Worker pool lookup requires the original job");
 const files = await paths(lookup, lookup.jobId);
 const request = WorkerRequestSchema.parse(await readSavedWorkerEvidence(files.request));
 if (request.jobId !== lookup.jobId) throw Error("Worker lookup identity mismatch");
 const member = memberFor(config, request.executorId);
 return { ...member.endpoint, hostId: member.hostId };
}

async function verifyConnector({ connector, connectorSha256 }: Extract<WorkerEndpoint, { transport: "unix" }>) {
 try {
  const parents = [];
  for (let dir = dirname(connector); dir !== dirname(dir); dir = dirname(dir)) parents.push(dir);
  for (const dir of parents.reverse()) {
   const entry = await lstat(dir);
   const stickyRoot = entry.uid === 0 && (entry.mode & 0o1000) !== 0;
   if (!entry.isDirectory() || (entry.uid !== 0 && entry.uid !== process.geteuid?.()) ||
       ((entry.mode & 0o022) && !stickyRoot)) throw Error("Unsafe connector directory");
  }
  if (await privateOperatorPath(connector, true) !== connector) throw Error("Noncanonical connector");
  await privateDirectory(dirname(connector));
  const info = await lstat(connector);
  if (info.nlink !== 1 || (info.mode & 0o7777) !== 0o500 || info.size > 16 * 1024 * 1024) throw Error("Unsafe connector");
  const hash = createHash("sha256");
  for await (const chunk of Bun.file(connector).stream()) hash.update(chunk);
  if (hash.digest("hex") !== connectorSha256) throw Error("Connector pin mismatch");
 } catch (error) {
  throw new WorkerNotLaunched("Local worker connector verification failed", { cause: error }, "policy");
 }
}

async function exchange(target: WorkerEndpoint, context: WorkerSshContext, request: WorkerRequest,
 files: Awaited<ReturnType<typeof paths>>, source?: Buffer, onSpawn?: (pid: number) => void): Promise<RecordedPass> {
 const header = Buffer.from(JSON.stringify(request) + "\n");
 const signal = context.signal;
 const register = (pid: number) => {
  try {
   onSpawn?.(pid);
  } catch (error) {
   throw new WorkerNotLaunched("Worker registration failed before submission", { cause: error });
  }
 };
 const channel = "transport" in target ? "local connection" : "SSH";
 const send = async () => {
  if ("transport" in target) await verifyConnector(target);
  if (source) {
   try {
    context.fence?.("submit the remote worker pass");
   } catch (error) {
    throw new WorkerNotLaunched(`Worker generation check failed before ${channel}`, { cause: error });
   }
  }
  if (source && request.capacityValidUntil !== undefined && Date.now() >= request.capacityValidUntil) {
   throw new WorkerNotLaunched(`Worker capacity expired before ${channel}`);
  }
  const timeoutMs = source ? request.deadlineMs - Date.now() : target.timeoutSeconds * 1000;
  if (timeoutMs <= 0 || signal?.aborted) throw new WorkerNotLaunched(`Worker exchange aborted or expired before ${channel}`);
  if ("transport" in target) {
   const input = stdioInput(header, source);
   return runStdio(target.connector, { PATH: "/usr/bin:/bin" }, {
    args: ["connect", target.socketPath, String(target.receiverUid)], input, timeoutMs, signal, responseBytes, onSpawn: onSpawn && register,
   });
  }
  const invocation = sshInvocation(target, "worker-stdio", header, source, timeoutMs, signal);
  return (context.runner ?? sshRunner)({ ...invocation, responseBytes, onSpawn: onSpawn && register });
 };
 const reply = await send().catch(async (error: unknown) => {
  if (source && error instanceof WorkerNotLaunched) await releasePlacement(context.stateRoot, request, "not-sent");
  throw error;
 });
 if (reply.code !== 0 || signal?.aborted || (source && Date.now() >= request.deadlineMs)) throw Error("Worker exchange interrupted");
 const pass = decode(request, reply.stdout);
 if ("refused" in pass) {
  await releasePlacement(context.stateRoot, request, "refused", pass.reason);
  throw new WorkerSubmissionRefused("Worker executor refused this request before launch" + (pass.reason ? " (" + pass.reason + ")" : ""), undefined, pass.reason);
 }
 try {
  await saveJob(files.receipt, pass.receipt);
 } catch (error) {
  if ((error as NodeJS.ErrnoException).code !== "EEXIST") throw error;
  if (!isDeepStrictEqual(await readSavedWorkerEvidence(files.receipt), pass.receipt)) throw Error("Conflicting saved worker receipt", { cause: error });
 }
 await releasePlacement(context.stateRoot, request, "receipt", receiptProof(pass.receipt));
 return pass;
}

type WorkerLookup = WorkerSshContext | { fromSavedRequest: true; stateRoot: string; signal?: AbortSignal };

export async function lookupSshWorkerPass({ hostId, ...input }: LookupTarget, lookup: WorkerLookup, jobId: string): Promise<RecordedPass> {
 const target = WorkerEndpointSchema.parse(input);
 const files = await paths(lookup, jobId);
 const request = WorkerRequestSchema.parse(await readSavedWorkerEvidence(files.request));
 const context = "fromSavedRequest" in lookup
  ? { stateRoot: lookup.stateRoot, signal: lookup.signal, repository: target.repository, scopeId: request.scopeId, generation: request.generation }
  : lookup;
 if (("transport" in target && !request.requiresSharedSlot) ||
  request.jobId !== jobId || request.scopeId !== context.scopeId || request.generation !== context.generation ||
  request.repository !== context.repository || request.repository !== target.repository || request.executorId !== target.executorId) {
  throw Error("Worker lookup identity mismatch");
 }
 if (!await matchesPlacementLookup(context.stateRoot, request, hostId, endpointDigest(target))) throw Error("Worker lookup identity mismatch");
 return exchange(target, context, request, files);
}

export async function configuredWorkerTransport(configFile: string, context: WorkerSshContext) {
 const target = await readWorkerConfig(configFile);
 if (context.pool !== undefined && context.pool !== ("targets" in target)) {
  throw new WorkerSubmissionRefused("Worker pool setting does not match the configured backend");
 }
 if ("targets" in target) {
  if (!context.liveWork) throw new WorkerNotLaunched("Missing worker attempt identity");
  const placement = PlacementIntentSchema.optional().parse(context.placement);
  return transport(target, { ...context, placement }, configFile);
 }
 if (context.placement !== undefined) throw new WorkerSubmissionRefused("Placement requires an approved worker pool");
 if (target.repository !== context.repository) {
  context.fence?.("record a worker policy refusal");
  await recordPlacementRefusal(context.stateRoot, {
   repository: context.repository, scopeId: context.scopeId, generation: context.generation,
   mode: "default", requestId: randomUUID(),
   targets: [{ executorId: target.executorId, decision: "refused", reason: "policy" }],
  });
  throw new WorkerSubmissionRefused("Worker repository is not authorized");
 }
 if (!context.liveWork) throw new WorkerNotLaunched("Missing worker attempt identity");
 return createSshWorkerTransport(target, context);
}

export function createSshWorkerTransport(input: WorkerSshTarget, context: WorkerSshContext): ContainerWorkerTransport {
 const target = WorkerSshTargetSchema.parse(input);
 if (target.repository !== context.repository) throw Error("Worker repository is not authorized");
 if (context.pool || context.placement !== undefined) throw new WorkerSubmissionRefused("Placement requires an approved worker pool");
 return transport(target, context);
}

async function prepare(config: WorkerSshTarget | WorkerPool, context: WorkerSshContext,
 input: Omit<WorkerRequest, "executorId">, startedAt: number, configFile?: string) {
 const files = await paths(context, input.jobId);
 if ("targets" in config) {
  if (!context.liveWork || !configFile || !isDeepStrictEqual(config, await readWorkerConfig(configFile))) {
   throw new WorkerSubmissionRefused("Worker pool configuration changed");
  }
  const candidates = await poolCandidates(config, startedAt);
  context.fence?.("admit a worker placement");
  const admission = await admitPlacement(context.stateRoot, input, {
   ...context.liveWork, defaultTarget: config.defaultTarget, ...context.placement, candidates,
   saveRequest: request => { savePooledRequest(files.request, request); },
  });
  if (admission.kind === "refused") throw new WorkerSubmissionRefused("No eligible worker executor (" + admission.reasons.join(", ") + ")");
  if (admission.kind !== "reserved") throw new WorkerSubmissionPending("Worker attempt already assigned or in conflict");
  const { request } = admission;
  return { target: memberFor(config, request.executorId).endpoint, request, files };
 }
 const request = WorkerRequestSchema.parse({ ...input, executorId: config.executorId });
 await saveJob(files.request, request);
 if (!await reservePlacement(context.stateRoot, request, {
  mode: "default", attemptId: context.liveWork?.attemptId, sessionId: context.liveWork?.sessionId,
 })) {
  await unlink(files.request);
  throw new WorkerSubmissionPending("Worker scope has an unresolved submission or conflicting assignment");
 }
 return { target: config, request, files };
}

function transport(config: WorkerSshTarget | WorkerPool, context: WorkerSshContext, configFile?: string): ContainerWorkerTransport {
 const targetTimeoutMs = ("targets" in config ? Math.max(...config.targets.map(t => t.endpoint.timeoutSeconds)) : config.timeoutSeconds) * 1000;
 return {
  timeoutMs: targetTimeoutMs,
  async run({ sourceBundle, returnBundle, base, recordedBase, fetchedBaseTip, author, prompt, opts, startedAtMs, deadlineMs: passDeadline }) {
   if (context.signal?.aborted) throw Error("Worker submission aborted");
   const timeoutMs = Math.min(opts.timeoutMs ?? Infinity, targetTimeoutMs);
   if (!Number.isSafeInteger(timeoutMs) || timeoutMs <= 0) throw Error("Invalid worker timeout");
   const now = Date.now();
   const deadlineMs = Math.min(passDeadline ?? Infinity, now + timeoutMs);
   if (deadlineMs <= now) throw new WorkerNotLaunched("Worker deadline expired before SSH or local connection");
   const source = await readBundleSnapshot(sourceBundle);
   const { target, request, files } = await prepare(config, context, {
    ...(context.acceptsBlockedReport === true ? { acceptsBlockedReport: true } : {}),
    version: 1, jobId: randomUUID(), scopeId: context.scopeId, generation: context.generation,
    repository: context.repository, base, recordedBase, fetchedBaseTip, author,
    prompt, sourceBytes: source.length, sourceDigest: workerBundleDigest(source), deadlineMs,
   }, Math.min(startedAtMs ?? now, now), configFile);
   let pass: RecordedPass;
   try {
    pass = await exchange(target, context, request, files, source, opts.onSpawn);
   } catch (error) {
    if (error instanceof WorkerNotLaunched) throw error;
    await observePlacement("disconnection", () => markDisconnected(context.stateRoot, request));
    throw new WorkerSubmissionPending(`No verified worker result. Look up saved job ${request.jobId} before resubmission`, { cause: error });
   }
   if (pass.bundle) await writeFile(returnBundle, pass.bundle, { flag: "wx", mode: 0o600 });
   const { receipt } = pass;
   const { code, workerHead, measurements, egress } = receipt;
   const owner = context.liveWork && pass.bundle ? {
    ...context.liveWork, generation: request.generation, repository: request.repository, scopeId: request.scopeId,
   } : undefined;
   const recordAdoption = owner ? async (tip: string) => {
    await advancePlacement(context.stateRoot, owner, tip, { adoptedJob: request.jobId });
   } : undefined;
   const recordRejection = owner && workerHead ? async (digest: string) => {
    if (digest !== receipt.returnDigest) return;
    await advancePlacement(context.stateRoot, owner, workerHead, {
     rejectedJob: request.jobId, requestDigest: receipt.requestDigest, receipt: receiptProof(receipt).receipt,
    });
   } : undefined;
   return { code, deadlineMs: request.deadlineMs, recordAdoption, recordRejection, workerHead: workerHead ?? undefined, blockedReport: receipt.blockedReport, measurements, egress, stdout: "", stderr: code ? `Worker pass exited ${code}` : "" };
  },
 };
}
