import { Database } from "bun:sqlite";
import { createHash } from "node:crypto";
import { constants } from "node:fs";
import { open } from "node:fs/promises";
import { join } from "node:path";
import { privateDirectory, syncDirectory } from "./artifacts.ts";
import { isOperatorPrivate, privateOperatorPath } from "./baseline.ts";
import { sha256Reference } from "./contract.ts";
import { SSH_LIMITS } from "./ssh-protocol.ts";
import { validateWorkerPassReceipt, type WorkerPassReceipt } from "./worker-pass-receipt.ts";
import { WorkerRefusalSchema, WorkerRequestSchema, type WorkerRequest, type WorkerRefusal } from "./worker-request.ts";

export class WorkerNotLaunched extends Error {
 constructor(message: string, options?: ErrorOptions, readonly reason?: WorkerRefusal) { super(message, options); }
}

export interface RecordedPass { receipt: WorkerPassReceipt; bundle: Buffer | null }
export const workerRequestDigest = (request: WorkerRequest) =>
 sha256Reference(createHash("sha256").update(JSON.stringify(WorkerRequestSchema.parse(request))));
export const workerBundleDigest = (bundle: Uint8Array) => sha256Reference(createHash("sha256").update(bundle));

export function workerScopeId(repository: string, root: number, nodeId: string): string {
 return workerBundleDigest(Buffer.from(JSON.stringify([repository, root, nodeId])));
}

export function validWorkerCleanup(request: WorkerRequest, receipt: Pick<WorkerPassReceipt, "cleanupAt" | "cleanupConfirmed">): boolean {
 if (!request.requiresSharedSlot) return receipt.cleanupConfirmed === undefined && receipt.cleanupAt === undefined;
 const { cleanupAt } = receipt;
 return receipt.cleanupConfirmed === true && cleanupAt !== undefined && Number.isSafeInteger(cleanupAt) &&
  request.capacityObservedAt !== undefined && cleanupAt >= request.capacityObservedAt && cleanupAt <= Date.now();
}

export function validateRecordedPass(request: WorkerRequest, result: { receipt: unknown; bundle: Buffer | null }): RecordedPass {
 const { jobId, generation, executorId, sourceDigest } = request;
 const { bundle } = result;
 if (bundle !== null && (!Buffer.isBuffer(bundle) || !bundle.length || bundle.length > SSH_LIMITS.bundleBytes)) throw Error("Invalid worker return bundle");
 const receipt = validateWorkerPassReceipt(result.receipt, {
  jobId, generation, executorId, sourceDigest, requestDigest: workerRequestDigest(request),
  returnDigest: bundle === null ? null : workerBundleDigest(bundle),
 });
 if (!validWorkerCleanup(request, receipt)) throw Error("Worker cleanup evidence mismatch");
 if (receipt.blockedReport !== undefined && request.acceptsBlockedReport !== true) throw Error("Worker request did not accept blocked reports");
 if ((receipt.code === 0 && receipt.workerHead !== request.recordedBase) !== (bundle !== null)) throw Error("Worker return bundle does not match outcome");
 return { receipt, bundle };
}

export async function openWorkerDatabase(root: string, fileName: "worker-passes.sqlite" | "worker-submissions.sqlite" = "worker-passes.sqlite"): Promise<Database> {
 await privateDirectory(root);
 const path = await privateOperatorPath(join(root, fileName));
 const file = await open(path, constants.O_RDWR | constants.O_CREAT | constants.O_NOFOLLOW | constants.O_NONBLOCK, 0o600);
 try {
  const info = await file.stat();
  if (!info.isFile() || !isOperatorPrivate(info) || info.nlink !== 1) throw Error("Unsafe worker ledger");
  await file.sync();
 } finally { await file.close(); }
 await syncDirectory(root);
 const db = new Database(path, { strict: true });
 try {
  db.run("PRAGMA busy_timeout=5000; PRAGMA journal_mode=DELETE; PRAGMA synchronous=FULL;");
  return db;
 } catch (error) { db.close(); throw error; }
}

function initialize(db: Database, executor: string) {
 const { user_version: version } = db.query("PRAGMA user_version").get() as { user_version: number };
 if (version === 0) {
  if (db.query("SELECT name FROM sqlite_master WHERE name NOT LIKE 'sqlite_%'").get()) throw Error("Unversioned worker ledger");
  db.run(`CREATE TABLE owner (executor TEXT PRIMARY KEY) STRICT;
   CREATE TABLE passes (
    job TEXT PRIMARY KEY, digest TEXT NOT NULL, scope TEXT NOT NULL, generation INTEGER NOT NULL,
    state TEXT NOT NULL CHECK (state IN ('active','uncertain','terminal','expired','refused')),
    receipt TEXT, bundle BLOB, CHECK ((state='terminal') = (receipt IS NOT NULL))
   ) STRICT;
   CREATE UNIQUE INDEX occupied ON passes ((1)) WHERE state IN ('active','uncertain');
   CREATE INDEX generations ON passes(scope,generation);
   PRAGMA user_version=1;`);
  db.query("INSERT INTO owner VALUES (?)").run(executor);
 } else if (version !== 1) throw Error("Unsupported worker ledger version");
 const owner = db.query("SELECT executor FROM owner").get() as { executor: string } | null;
 if (owner?.executor !== executor) throw Error("Worker ledger executor conflict");
 db.run("CREATE TABLE IF NOT EXISTS pass_refusals (job TEXT PRIMARY KEY, reason TEXT NOT NULL) STRICT;");
}

function rememberRefusal(db: Database, request: WorkerRequest, reason?: WorkerRefusal) {
 if (request.requiresSharedSlot && reason) db.query("INSERT INTO pass_refusals(job,reason) VALUES (?,?)").run(request.jobId, WorkerRefusalSchema.parse(reason));
}

interface Row { digest: string; state: string; receipt: string | null; bundle: Uint8Array | null }

function admit(db: Database, request: WorkerRequest, launch: boolean): RecordedPass | null {
 const outcome = db.transaction(() => {
  initialize(db, request.executorId);
  const digest = workerRequestDigest(request);
  const scope = JSON.stringify([request.repository, request.scopeId]);
  const row = db.query("SELECT digest,state,receipt,bundle FROM passes WHERE job=?").get(request.jobId) as Row | null;
  if (row && row.digest !== digest) throw Error("Worker job identity conflict");
  if (row?.state === "refused") {
   const saved = db.query<{ reason: string }, [string]>("SELECT reason FROM pass_refusals WHERE job=?").get(request.jobId);
   throw new WorkerNotLaunched("Worker pass previously refused", undefined, WorkerRefusalSchema.optional().parse(saved?.reason));
  }
  const stale = db.query("SELECT 1 FROM passes WHERE scope=? AND generation>? AND state!='refused' LIMIT 1").get(scope, request.generation);
  if (row && stale) throw Error("Worker generation is stale");
  if (row) {
   if (row.state === "active" && !launch) return null;
   if (row.state !== "terminal" || row.receipt === null) throw Error(`Worker pass is ${row.state}`);
   return validateRecordedPass(request, { receipt: JSON.parse(row.receipt) as unknown, bundle: row.bundle === null ? null : Buffer.from(row.bundle) });
  }
  if (!launch) return null;
  const expired = request.deadlineMs - Date.now() < 1000;
  const busy = db.query("SELECT 1 FROM passes WHERE state IN ('active','uncertain') LIMIT 1").get();
  const refusal: { message: string; code: WorkerRefusal } | null =
   stale ? { message: "Worker generation is stale", code: "policy" } :
   expired ? { message: "Worker request expired", code: "expired" } :
   busy ? { message: "Worker executor is busy", code: "busy" } : null;
  db.query("INSERT INTO passes(job,digest,scope,generation,state) VALUES(?,?,?,?,?)")
   .run(request.jobId, digest, scope, request.generation, refusal ? "refused" : "active");
  if (!refusal) return null;
  rememberRefusal(db, request, refusal.code);
  return new WorkerNotLaunched(refusal.message, undefined, refusal.code);
 }).immediate();
 if (outcome instanceof WorkerNotLaunched) throw outcome;
 return outcome;
}

export async function lookupRecordedPass(root: string, request: WorkerRequest): Promise<RecordedPass | null> {
 const job = WorkerRequestSchema.parse(request);
 const db = await openWorkerDatabase(root);
 try { return admit(db, job, false); } finally { db.close(); }
}

export async function runRecordedPass(root: string, request: WorkerRequest, execute: () => Promise<RecordedPass>): Promise<RecordedPass> {
 const job = WorkerRequestSchema.parse(request);
 const db = await openWorkerDatabase(root);
 try {
  const previous = admit(db, job, true);
  if (previous) return previous;
  let result: RecordedPass;
  try { result = validateRecordedPass(job, await execute()); }
  catch (error) {
   const refused = error instanceof WorkerNotLaunched;
   db.transaction(() => {
    const update = db.query("UPDATE passes SET state=? WHERE job=? AND state='active' AND digest=?")
     .run(refused ? "refused" : "uncertain", job.jobId, workerRequestDigest(job));
    if (update.changes !== 1) throw Error("Lost worker admission", { cause: error });
    if (refused) rememberRefusal(db, job, error.reason);
   }).immediate();
   if (refused) throw error;
   throw Error("Worker execution uncertain", { cause: error });
  }
  if (result.receipt.code === 0 && Date.now() >= job.deadlineMs) {
   db.query("UPDATE passes SET state='expired' WHERE job=? AND state='active'").run(job.jobId);
   throw Error("Worker result expired");
  }
  const update = db.query("UPDATE passes SET state='terminal',receipt=?,bundle=? WHERE job=? AND state='active' AND digest=?")
   .run(JSON.stringify(result.receipt), result.bundle, job.jobId, workerRequestDigest(job));
  if (update.changes !== 1) throw Error("Lost worker admission");
  return result;
 } finally { db.close(); }
}
