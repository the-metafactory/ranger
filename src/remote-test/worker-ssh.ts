import { randomUUID } from "node:crypto";
import { lstat, unlink, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { z } from "zod";
import { privateDirectory, syncDirectory } from "./artifacts.ts";
import { isOperatorPrivate, privateOperatorPath } from "./baseline.ts";
import { RemoteTestJobSchema, Sha256Schema } from "./contract.ts";
import { readPrivateJson, saveJob } from "./private-io.ts";
import { readBundleSnapshot, sshInvocation, sshRunner, type SshRunner } from "./ssh-client.ts";
import { SSH_LIMITS } from "./ssh-protocol.ts";
import type { ContainerWorkerTransport } from "./worker-bundle.ts";
import { validateRecordedPass, workerBundleDigest, type RecordedPass } from "./worker-ledger.ts";
import { WorkerPassReceiptSchema } from "./worker-pass-receipt.ts";
import { WorkerRequestSchema, WorkerSshTargetSchema, type WorkerRequest, type WorkerSshTarget } from "./worker-request.ts";

export interface WorkerSshContext {
 repository: string;
 generation: number;
 scopeId: string;
 stateRoot: string;
 runner?: SshRunner;
 signal?: AbortSignal;
}

const encodedLimit = 4 * Math.ceil(SSH_LIMITS.bundleBytes / 3);
const responseBytes = encodedLimit + SSH_LIMITS.responseBytes;
const wire = z.object({ receipt: WorkerPassReceiptSchema, bundle: z.string().min(1).max(encodedLimit).nullable() }).strict();

function decode(request: WorkerRequest, stdout: string): RecordedPass {
 if (Buffer.byteLength(stdout) > responseBytes) throw Error("Worker reply too large");
 const response = wire.parse(JSON.parse(stdout));
 const bundle = response.bundle === null ? null : Buffer.from(response.bundle, "base64");
 if (bundle && bundle.toString("base64") !== response.bundle) throw Error("Invalid worker bundle encoding");
 return validateRecordedPass(request, { receipt: response.receipt, bundle });
}

async function paths(context: WorkerSshContext, jobId: string) {
 const { stateRoot } = context;
 await privateDirectory(stateRoot);
 const id = RemoteTestJobSchema.innerType().shape.jobId.parse(jobId);
 return {
  request: await privateOperatorPath(join(stateRoot, id + ".request.json")),
  receipt: join(stateRoot, id + ".receipt.json"),
  pending: join(stateRoot, Sha256Schema.parse(context.scopeId) + ".pending.json"),
 };
}

async function saved(path: string): Promise<unknown> {
 const info = await lstat(path);
 if (!info.isFile() || !isOperatorPrivate(info) || info.nlink !== 1) throw Error("Unsafe saved worker evidence");
 return readPrivateJson(path);
}

async function exchange(target: WorkerSshTarget, context: WorkerSshContext, request: WorkerRequest,
 files: Awaited<ReturnType<typeof paths>>, source?: Buffer, onSpawn?: (pid: number) => void): Promise<RecordedPass> {
 const header = Buffer.from(JSON.stringify(request) + "\n");
 const timeoutMs = source ? request.deadlineMs - Date.now() : target.timeoutSeconds * 1000;
 if (timeoutMs <= 0 || context.signal?.aborted) throw Error("Worker exchange aborted or expired");
 const invocation = sshInvocation(target, "worker-stdio", header, source, timeoutMs, context.signal);
 const reply = await (context.runner ?? sshRunner)({ ...invocation, responseBytes, onSpawn });
 if (reply.code !== 0 || context.signal?.aborted || (source && Date.now() >= request.deadlineMs)) throw Error("Worker SSH exchange interrupted");
 const pass = decode(request, reply.stdout);
 try {
  await saveJob(files.receipt, pass.receipt);
 } catch (error) {
  if ((error as NodeJS.ErrnoException).code !== "EEXIST") throw error;
  if (JSON.stringify(await saved(files.receipt)) !== JSON.stringify(pass.receipt)) throw Error("Conflicting saved worker receipt", { cause: error });
  return pass;
 }
 if (await saved(files.pending) !== request.jobId) throw Error("Conflicting pending worker pass");
 await unlink(files.pending);
 await syncDirectory(context.stateRoot);
 return pass;
}

export async function lookupSshWorkerPass(input: WorkerSshTarget, context: WorkerSshContext, jobId: string): Promise<RecordedPass> {
 const target = WorkerSshTargetSchema.parse(input);
 const files = await paths(context, jobId);
 const request = WorkerRequestSchema.parse(await saved(files.request));
 if (request.jobId !== jobId || request.scopeId !== context.scopeId || request.generation !== context.generation ||
  request.repository !== context.repository || request.repository !== target.repository || request.executorId !== target.executorId) {
  throw Error("Worker lookup identity mismatch");
 }
 return exchange(target, context, request, files);
}

export function createSshWorkerTransport(input: WorkerSshTarget, context: WorkerSshContext): ContainerWorkerTransport {
 const target = WorkerSshTargetSchema.parse(input);
 if (target.repository !== context.repository) throw Error("Worker repository is not authorized");
 return {
  async run({ sourceBundle, returnBundle, base, recordedBase, fetchedBaseTip, author, prompt, opts }) {
   if (context.signal?.aborted) throw Error("Worker submission aborted");
   const timeoutMs = Math.min(opts.timeoutMs ?? Infinity, target.timeoutSeconds * 1000);
   if (!Number.isSafeInteger(timeoutMs) || timeoutMs <= 0) throw Error("Invalid worker timeout");
   const source = await readBundleSnapshot(sourceBundle);
   const request = WorkerRequestSchema.parse({
    version: 1, jobId: randomUUID(), scopeId: context.scopeId, generation: context.generation,
    executorId: target.executorId, repository: target.repository, base, recordedBase, fetchedBaseTip, author,
    prompt, sourceBytes: source.length, sourceDigest: workerBundleDigest(source), deadlineMs: Date.now() + timeoutMs,
   });
   const files = await paths(context, request.jobId);
   await saveJob(files.request, request);
   try {
    await saveJob(files.pending, request.jobId);
   } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== "EEXIST") throw error;
    await unlink(files.request);
    throw Error("Worker scope already has an unresolved submission", { cause: error });
   }
   let pass: RecordedPass;
   try {
    pass = await exchange(target, context, request, files, source, opts.onSpawn);
   } catch (error) {
    throw Error(`No verified worker result. Look up saved job ${request.jobId} before resubmission`, { cause: error });
   }
   if (pass.bundle) await writeFile(returnBundle, pass.bundle, { flag: "wx", mode: 0o600 });
   const { code, workerHead, measurements, egress } = pass.receipt;
   return { code, workerHead: workerHead ?? undefined, measurements, egress, stdout: "", stderr: code ? `Worker pass exited ${code}` : "" };
  },
 };
}
