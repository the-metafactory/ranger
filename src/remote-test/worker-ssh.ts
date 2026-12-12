import { observePlacement, receiptProof } from "./placement-evidence.ts";
import { randomUUID } from "node:crypto";
import { unlink, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { isDeepStrictEqual } from "node:util";
import { z } from "zod";
import { privateDirectory } from "./artifacts.ts";
import { privateOperatorPath } from "./baseline.ts";
import { RemoteTestJobSchema, Sha256Schema } from "./contract.ts";
import { advancePlacement, markDisconnected, matchesPlacementLookup, recordPlacementRefusal, releasePlacement, reservePlacement } from "./placement.ts";
import { readSavedWorkerEvidence, saveJob } from "./private-io.ts";
import { readBundleSnapshot, sshInvocation, sshRunner, type SshRunner } from "./ssh-client.ts";
import { SSH_LIMITS } from "./ssh-protocol.ts";
import type { ContainerWorkerTransport } from "./worker-bundle.ts";
import { validateRecordedPass, workerBundleDigest, workerRequestDigest, WorkerNotLaunched, type RecordedPass } from "./worker-ledger.ts";
import { WorkerPassReceiptSchema } from "./worker-pass-receipt.ts";
import { WorkerRequestSchema, WorkerSshTargetSchema, type WorkerRequest, type WorkerSshTarget } from "./worker-request.ts";

export class WorkerSubmissionPending extends Error {}
export class WorkerSubmissionRefused extends WorkerNotLaunched {}

export interface WorkerSshContext {
 acceptsBlockedReport?: true;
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
 z.object({ refused: z.literal(true), requestDigest: Sha256Schema }).strict(),
]);

function canonicalBundle(text: string): Buffer {
 if (text.length % 4 !== 0 || !/^[a-zA-Z0-9+/]+={0,2}$/.test(text)) throw Error("Invalid worker bundle encoding");
 const bundle = Buffer.from(text, "base64");
 const tail = text.endsWith("==") ? 1 : text.endsWith("=") ? 2 : 0;
 if (tail && bundle.subarray(-tail).toString("base64") !== text.slice(-4)) throw Error("Noncanonical worker bundle padding");
 return bundle;
}

function decode(request: WorkerRequest, stdout: string): RecordedPass | "refused" {
 if (Buffer.byteLength(stdout) > responseBytes) throw Error("Worker reply too large");
 const response = wire.parse(JSON.parse(stdout));
 if ("refused" in response) {
  if (response.requestDigest !== workerRequestDigest(request)) throw Error("Worker refusal does not match request");
  return "refused";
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

export async function readWorkerSshTarget(path: string): Promise<WorkerSshTarget> {
 return WorkerSshTargetSchema.parse(await readSavedWorkerEvidence(path));
}

async function exchange(target: WorkerSshTarget, context: WorkerSshContext, request: WorkerRequest,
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
 const send = async () => {
  if (source) {
   try {
    context.fence?.("submit the remote worker pass");
   } catch (error) {
    throw new WorkerNotLaunched("Worker generation check failed before SSH", { cause: error });
   }
  }
  const timeoutMs = source ? request.deadlineMs - Date.now() : target.timeoutSeconds * 1000;
  if (timeoutMs <= 0 || signal?.aborted) throw new WorkerNotLaunched("Worker exchange aborted or expired before SSH");
  const invocation = sshInvocation(target, "worker-stdio", header, source, timeoutMs, signal);
  return (context.runner ?? sshRunner)({ ...invocation, responseBytes, onSpawn: onSpawn && register });
 };
 const reply = await send().catch(async (error: unknown) => {
  if (source && error instanceof WorkerNotLaunched) await releasePlacement(context.stateRoot, request, "not-sent");
  throw error;
 });
 if (reply.code !== 0 || signal?.aborted || (source && Date.now() >= request.deadlineMs)) throw Error("Worker SSH exchange interrupted");
 const pass = decode(request, reply.stdout);
 if (pass === "refused") {
  await releasePlacement(context.stateRoot, request, "refused");
  throw new WorkerSubmissionRefused("Worker executor refused this request before launch");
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

export async function lookupSshWorkerPass(input: WorkerSshTarget, lookup: WorkerLookup, jobId: string): Promise<RecordedPass> {
 const target = WorkerSshTargetSchema.parse(input);
 const files = await paths(lookup, jobId);
 const request = WorkerRequestSchema.parse(await readSavedWorkerEvidence(files.request));
 const context = "fromSavedRequest" in lookup
  ? { stateRoot: lookup.stateRoot, signal: lookup.signal, repository: target.repository, scopeId: request.scopeId, generation: request.generation }
  : lookup;
 if (request.jobId !== jobId || request.scopeId !== context.scopeId || request.generation !== context.generation ||
  request.repository !== context.repository || request.repository !== target.repository || request.executorId !== target.executorId) {
  throw Error("Worker lookup identity mismatch");
 }
 if (!await matchesPlacementLookup(context.stateRoot, request)) throw Error("Worker lookup identity mismatch");
 return exchange(target, context, request, files);
}

export async function configuredWorkerTransport(configFile: string, context: WorkerSshContext) {
 const target = await readWorkerSshTarget(configFile);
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
 const targetTimeoutMs = target.timeoutSeconds * 1000;
 return {
  timeoutMs: targetTimeoutMs,
  async run({ sourceBundle, returnBundle, base, recordedBase, fetchedBaseTip, author, prompt, opts, deadlineMs: passDeadline }) {
   if (context.signal?.aborted) throw Error("Worker submission aborted");
   const timeoutMs = Math.min(opts.timeoutMs ?? Infinity, targetTimeoutMs);
   if (!Number.isSafeInteger(timeoutMs) || timeoutMs <= 0) throw Error("Invalid worker timeout");
   const now = Date.now();
   const deadlineMs = Math.min(passDeadline ?? Infinity, now + timeoutMs);
   if (deadlineMs <= now) throw new WorkerNotLaunched("Worker deadline expired before SSH");
   const source = await readBundleSnapshot(sourceBundle);
   const request = WorkerRequestSchema.parse({
    ...(context.acceptsBlockedReport === true ? { acceptsBlockedReport: true } : {}),
    version: 1, jobId: randomUUID(), scopeId: context.scopeId, generation: context.generation,
    executorId: target.executorId, repository: target.repository, base, recordedBase, fetchedBaseTip, author,
    prompt, sourceBytes: source.length, sourceDigest: workerBundleDigest(source), deadlineMs,
   });
   const files = await paths(context, request.jobId);
   await saveJob(files.request, request);
   if (!await reservePlacement(context.stateRoot, request, {
    mode: "default", attemptId: context.liveWork?.attemptId, sessionId: context.liveWork?.sessionId,
   })) {
    await unlink(files.request);
    throw new WorkerSubmissionPending("Worker scope has an unresolved submission or conflicting assignment");
   }
   let pass: RecordedPass;
   try {
    pass = await exchange(target, context, request, files, source, opts.onSpawn);
   } catch (error) {
    if (error instanceof WorkerNotLaunched) throw error;
    await observePlacement("disconnection", () => markDisconnected(context.stateRoot, request));
    throw new WorkerSubmissionPending(`No verified worker result. Look up saved job ${request.jobId} before resubmission`, { cause: error });
   }
   if (pass.bundle) await writeFile(returnBundle, pass.bundle, { flag: "wx", mode: 0o600 });
   const { code, workerHead, measurements, egress } = pass.receipt;
   const owner = context.liveWork;
   const recordAdoption = owner && pass.bundle ? async (tip: string) => {
    await advancePlacement(context.stateRoot, { ...owner, generation: request.generation, repository: request.repository, scopeId: request.scopeId },
     tip, { adoptedJob: request.jobId });
   } : undefined;
   return { code, deadlineMs, recordAdoption, workerHead: workerHead ?? undefined, blockedReport: pass.receipt.blockedReport, measurements, egress, stdout: "", stderr: code ? `Worker pass exited ${code}` : "" };
  },
 };
}
