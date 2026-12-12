import { isDeepStrictEqual } from "node:util";
import { join } from "node:path";
import { advancePlacement, listPlacementObservations, type PlacementProgress, type PlacementOwner, type PlacementRecord } from "./placement.ts";
import { readSavedWorkerEvidence } from "./private-io.ts";
import { workerBundleDigest, workerRequestDigest } from "./worker-ledger.ts";
import { WorkerPassReceiptSchema, type WorkerPassReceipt } from "./worker-pass-receipt.ts";
import { WorkerRequestSchema } from "./worker-request.ts";

export interface PlacementEvidence {
 receipt: "unknown" | "validated" | "invalid";
 revision?: string;
 adopted?: boolean;
 verified?: boolean;
 failed?: true;
 disconnected?: boolean;
 cancelled?: boolean;
}

export function receiptProof(receipt: WorkerPassReceipt) {
 return {
  receipt: workerBundleDigest(Buffer.from(JSON.stringify(receipt))),
  revision: receipt.code === 0 && receipt.returnDigest !== null ? receipt.workerHead : null,
 };
}

export async function placementEvidence(root: string, record: PlacementRecord, progress?: PlacementProgress | null): Promise<PlacementEvidence> {
 if (progress === undefined) {
  const batch = await listPlacementObservations(root, [record]);
  progress = batch?.find(entry => isDeepStrictEqual(entry.record, record))?.progress ?? null;
 }
 if (record.status === "pending" && progress?.stage === "disconnected") return { receipt: "unknown", disconnected: true };
 if (record.status !== "receipt" || !progress || !record.jobId) return { receipt: "unknown" };
 const invalid = { receipt: "invalid" } as const;
 const path = join(root, record.jobId);
 try {
  const [header, reply] = await Promise.all([
   readSavedWorkerEvidence(path + ".request.json"), readSavedWorkerEvidence(path + ".receipt.json"),
  ]);
  const request = WorkerRequestSchema.safeParse(header);
  const receipt = WorkerPassReceiptSchema.safeParse(reply);
  if (!request.success || !receipt.success) return invalid;
  const job = request.data;
  const pass = receipt.data;
  const proof = receiptProof(pass);
  if (job.jobId !== record.jobId || job.generation !== record.generation || job.scopeId !== record.scopeId ||
   job.executorId !== record.executorId || job.repository !== record.repository || workerRequestDigest(job) !== record.requestDigest ||
   pass.jobId !== job.jobId || pass.generation !== job.generation || pass.executorId !== job.executorId ||
   pass.sourceDigest !== job.sourceDigest || pass.requestDigest !== record.requestDigest ||
   progress.receipt !== proof.receipt || progress.revision !== proof.revision) return invalid;
  return {
   receipt: "validated",
   ...(pass.code === 0 ? {} : { failed: true }),
   ...(proof.revision ? { revision: proof.revision } : {}),
   ...(progress.stage === "adopted" || progress.stage === "verified" ? { adopted: true } : {}),
   ...(progress.stage === "verified" ? { verified: true } : {}),
  };
 } catch (error) {
  if (error instanceof SyntaxError || (error instanceof Error && "code" in error && error.code === "ENOENT")) return invalid;
  throw error;
 }
}

export async function observePlacement<T>(stage: "adoption" | "verification" | "disconnection", write: () => Promise<T>) {
 try {
  return await write();
 } catch {
  console.warn(`Ranger could not record placement ${stage}.`);
 }
}

export function recordSupervisorVerification(root: string, owner: PlacementOwner, revision: string) {
 return observePlacement("verification", () => advancePlacement(root, owner, revision, "verified"));
}
