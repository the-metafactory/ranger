import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { isAbsolute, join } from "node:path";
import { z } from "zod";
import { SubstratesSchema } from "../config.ts";
import { hookStopReason } from "../substrate.ts";
import { AppleReceiverSchema, type AppleReceiverDeps } from "./apple-receiver.ts";
import { NameSchema, RepositoryIdSchema } from "./contract.ts";
import { verifyLinuxAdmission } from "./collect-capacity.ts";
import { readPrivateJson } from "./private-io.ts";
import { readBundleSnapshot } from "./ssh-client.ts";
import { readSshHeader } from "./ssh-server.ts";
import { hasReturnBundle, type ContainerWorkerTransport } from "./worker-bundle.ts";
import { createContainerWorkerTransport } from "./worker-container.ts";
import { WorkerNotLaunched, lookupRecordedPass, runRecordedPass, workerBundleDigest, workerRequestDigest, type RecordedPass } from "./worker-ledger.ts";
import { WorkerRequestSchema, type WorkerRequest } from "./worker-request.ts";

const absolute = z.string().refine(isAbsolute);
const ReceiverSchema = z.object({
 executorId: NameSchema,
 repository: RepositoryIdSchema,
 stateRoot: absolute,
 configFile: absolute,
 apple: AppleReceiverSchema.optional(),
 linuxCapacity: z.object({ hostId: NameSchema, proofFile: absolute }).strict().optional(),
 substrates: SubstratesSchema.default({}),
}).strict().refine(r => !(r.apple && r.linuxCapacity));

async function execute(root: string, request: WorkerRequest, source: Buffer, transport: ContainerWorkerTransport): Promise<RecordedPass> {
 const dir = await mkdtemp(join(root, "pass-"));
 try {
  const sourceBundle = join(dir, "source.bundle");
  const returnBundle = join(dir, "out.bundle");
  await writeFile(sourceBundle, source, { mode: 0o600, flag: "wx" });
  const { prompt, base, recordedBase, fetchedBaseTip, author, executorId, generation, jobId, sourceDigest } = request;
  const timeoutMs = request.deadlineMs - Date.now();
  if (timeoutMs < 1000) throw new WorkerNotLaunched("Worker deadline too close");
  if (request.capacityValidUntil !== undefined && (Date.now() >= request.capacityValidUntil || (request.capacityObservedAt ?? Infinity) > Date.now())) {
   throw new WorkerNotLaunched("Worker capacity expired", undefined, "expired");
  }
  const result = await transport.run({ prompt, base, recordedBase, fetchedBaseTip, author, sourceBundle, returnBundle, opts: { timeoutMs } });
  if (result.notLaunched && result.code !== 0 && !result.cleanupFailed) throw new WorkerNotLaunched("Worker preflight refused", undefined, result.refusal ?? "policy");
  if (request.requiresSharedSlot && !result.cleanupConfirmed) throw Error("Worker cleanup unconfirmed");
  if (!result.egress || result.cleanupFailed) throw Error("Worker completion unconfirmed");
  const unsupportedBlock = result.blockedReport !== undefined && request.acceptsBlockedReport !== true;
  const code = unsupportedBlock || hookStopReason(result.stdout) || Date.now() >= request.deadlineMs ? 1 : result.code;
  const workerHead = code === 0 ? result.workerHead ?? null : null;
  if (workerHead === recordedBase && await hasReturnBundle(returnBundle)) throw Error("Unexpected bundle from unchanged worker");
  const bundle = workerHead && workerHead !== recordedBase ? await readBundleSnapshot(returnBundle) : null;
  return { bundle, receipt: {
   version: 1, jobId, generation, executorId, sourceDigest, requestDigest: workerRequestDigest(request),
   code, workerHead, ...(code === 0 && result.blockedReport !== undefined ? { blockedReport: result.blockedReport } : {}), returnDigest: bundle ? workerBundleDigest(bundle) : null,
   ...(request.requiresSharedSlot && { cleanupConfirmed: true, cleanupAt: Date.now() }),
   egress: result.egress,
   measurements: result.measurements ?? { startMs: null, cloneMs: null, dependencyMs: null, workerMs: null, returnMs: null, peakMemoryBytes: null },
  } };
 } finally {
  await rm(dir, { recursive: true, force: true });
 }
}

export type ReceiverMode = "standard" | "worker-only" | "unix";

export async function serveWorker(input: AsyncIterable<Uint8Array>, config: unknown, transport?: ContainerWorkerTransport, deps?: AppleReceiverDeps, mode: ReceiverMode = "standard") {
 const { executorId, repository, stateRoot, configFile, substrates, apple, linuxCapacity } = ReceiverSchema.parse(config);
 const expected = apple && "workerOnly" in apple ? apple.transport ?? "worker-only" : "standard";
 if (mode !== expected) throw Error("Apple receiver mode mismatch");
 const { iterator, header, rest } = await readSshHeader(input);
 const request = WorkerRequestSchema.parse(JSON.parse(new TextDecoder("utf-8", { fatal: true }).decode(header)));
 if (request.executorId !== executorId || request.repository !== repository) throw Error("Worker target mismatch");
 let bytes: Buffer | undefined;
 let count = 0;
 const append = (chunk: Uint8Array) => {
  if (!chunk.length) return;
  if (count + chunk.length > request.sourceBytes) throw Error("Excess worker input");
  bytes ??= Buffer.alloc(request.sourceBytes);
  bytes.set(chunk, count);
  count += chunk.length;
 };
 append(rest);
 for (;;) {
  const next = await iterator.next();
  if (next.done) break;
  append(next.value);
 }
 try {
  let pass: RecordedPass | null;
  const source = bytes;
  if (!source) pass = await lookupRecordedPass(stateRoot, request);
  else {
   if (count !== request.sourceBytes || workerBundleDigest(source) !== request.sourceDigest) throw Error("Invalid worker source");
   const runner = transport ?? createContainerWorkerTransport({ kind: "container", configFile, stateRoot }, {
    config: { substrates }, deadlineMs: request.deadlineMs, capacityValidUntil: request.capacityValidUntil,
    ...(!apple && request.requiresSharedSlot && { verifyLinuxCapacity: async (capacityDirectory: string) => {
     const { capacityObservedAt: observedAt, capacityValidUntil: validUntil } = request;
     if (!linuxCapacity || !request.capacityProofDigest || observedAt === undefined || validUntil === undefined) throw Error("Linux capacity proof required");
     await verifyLinuxAdmission(linuxCapacity.proofFile, {
      hostId: linuxCapacity.hostId, executorId, repository, capacityDirectory, observedAt, validUntil, proofDigest: request.capacityProofDigest,
     });
    } }),
    ...(apple && { appleReceiver: { policy: apple, executorId, deps } }),
   });
   pass = await runRecordedPass(stateRoot, request, async () => {
    if (linuxCapacity && !request.requiresSharedSlot) throw new WorkerNotLaunched("Linux pool placement required", undefined, "policy");
    if (apple && request.capacityProofDigest) throw new WorkerNotLaunched("Unexpected Linux proof", undefined, "policy");
    return execute(stateRoot, request, source, runner);
   });
  }
  if (!pass) throw Error("Worker result unavailable");
  return { receipt: pass.receipt, bundle: pass.bundle?.toString("base64") ?? null };
 } catch (error) {
  if (error instanceof WorkerNotLaunched) return {
   refused: true, requestDigest: workerRequestDigest(request),
   ...(request.requiresSharedSlot && { reason: error.reason ?? "unavailable" }),
  };
  throw error;
 }
}

export async function workerStdio(configFile: string, mode: ReceiverMode = "standard") {
 const reader = Bun.stdin.stream().getReader();
 let expired = false;
 const timer = setTimeout(() => {
  expired = true;
  void reader.cancel().catch((error: unknown) => { if (error) process.exitCode = 1; });
 }, 60_000);
 async function* input() {
  for (;;) {
   const next = await reader.read();
   if (expired) throw Error("Worker input timed out");
   if (next.done) break;
   yield next.value;
  }
  clearTimeout(timer);
 }
 try {
  const reply = await serveWorker(input(), await readPrivateJson(configFile), undefined, undefined, mode);
  await Bun.write(Bun.stdout, JSON.stringify(reply) + "\n");
 } finally {
  clearTimeout(timer);
  reader.releaseLock();
 }
}
