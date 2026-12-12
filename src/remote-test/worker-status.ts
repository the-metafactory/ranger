import { lookupSshWorkerPass, readWorkerSshTarget, WorkerSubmissionRefused } from "./worker-ssh.ts";

export async function workerStatus(options: { config: string; stateRoot: string; job: string }, signal?: AbortSignal) {
 const target = await readWorkerSshTarget(options.config, { stateRoot: options.stateRoot, jobId: options.job });
 const result = await lookupSshWorkerPass(target, {
  stateRoot: options.stateRoot, fromSavedRequest: true, signal,
 }, options.job).catch((error: unknown) => {
  if (error instanceof WorkerSubmissionRefused) return { refused: true, reason: error.reason } as const;
  throw error;
 });
 if ("refused" in result) return result;
 const { receipt } = result;
 const { version, jobId, generation, sourceDigest, requestDigest, returnDigest, code, workerHead, measurements } = receipt;
 const { requests, bytes, refused } = receipt.egress;
 return {
  ...(receipt.blockedReport === undefined ? {} : { blocked: true }),
  version, jobId, generation, sourceDigest, requestDigest, returnDigest, code, workerHead, measurements,
  egress: { requests, bytes, refused },
 };
}
